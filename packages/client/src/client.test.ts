import { describe, expect, test } from 'bun:test';
import {
  createPasskeyAccount,
  executeSingle,
  installAutoReloadCalls,
  installValidatorCall,
  kernelAdminAbi,
  kernelPermissionAbi,
  newSoftPasskey,
  revokeAutoReloadCalls,
  toSoftWebAuthnKey,
  validatorId,
} from '@zelto/account';
import { INFRA, robinhoodTestnet } from '@zelto/chain';
import {
  type Address,
  concatHex,
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  type Hex,
  keccak256,
  pad,
  parseAbi,
  toHex,
} from 'viem';
import { getUserOperationHash, type UserOperation } from 'viem/account-abstraction';
import { b64url, fromB64url } from './b64';
import { formatNumber, isValidNumber, luhnCheckDigit } from './numbers';
import { checkOp, ENTRYPOINT_V07, OpCheckError, type OpContext, type OpSummary } from './opcheck';
import { p256FromSpki } from './passkey';
import { devicePublicKey, newDeviceKey, openFromServer, sealForDevice } from './secrets';

const ME = '0x1111111111111111111111111111111111111111' as Address;
const C = {
  usdc: '0x146057d39A96c25fAEc6476c9057e2846b03bE84',
  reloadEscrow: '0x0D16E13B328852b571A73cD37663C21287F49135',
  cashbackDistributor: '0x57a2A7abe5259031474353C0c36514364B6cF28b',
} as const;
const CARD = keccak256(toHex('card'));
const ctx: OpContext = { chainId: 46630, account: ME, contracts: C, cardRef: CARD, testnet: true };
const abi = parseAbi([
  'function approve(address,uint256)',
  'function open(bytes32,uint256,uint256,bytes32)',
  'function refund(uint256)',
  'function mint(address,uint256)',
  'function claim(uint256,address,uint256,bytes32[])',
  'function transfer(address,uint256)',
]);
const call = (to: Address, fn: string, args: unknown[]) => ({
  to,
  data: encodeFunctionData({ abi, functionName: fn as never, args: args as never }),
});

const client = createPublicClient({
  chain: robinhoodTestnet,
  transport: custom({
    request: async ({ method }: { method: string }) => {
      if (method === 'eth_chainId') return '0xb626';
      throw new Error(method);
    },
  }),
});
const account = createPasskeyAccount(
  client,
  toSoftWebAuthnKey(newSoftPasskey(), () => true),
  0n,
  ME,
);
async function opFor(calls: { to: Address; data: Hex; value?: bigint }[]): Promise<UserOperation<'0.7'>> {
  return {
    sender: ME,
    nonce: 7n,
    // As buildUnsignedUserOp: a lone self-call is wrapped in `execute`.
    callData:
      calls.length === 1 && calls[0]?.to === ME
        ? executeSingle(ME, 0n, calls[0].data)
        : await (await account).encodeCalls(calls),
    callGasLimit: 1n,
    verificationGasLimit: 1n,
    preVerificationGas: 1n,
    maxFeePerGas: 1n,
    maxPriorityFeePerGas: 1n,
    signature: '0x',
  };
}
const reload: OpSummary = {
  kind: 'reload',
  amount: '20000000',
  cost: '2390000',
  fee: '300000',
  total: '22690000',
  claims: [],
};
type ReloadTweaks = { spender?: Address; total?: bigint; card?: Hex; amount?: bigint; maxTotal?: bigint };
const openCall = (o: ReloadTweaks = {}) =>
  call(C.reloadEscrow, 'open', [
    o.card ?? CARD,
    o.amount ?? 20_000_000n,
    o.maxTotal ?? 22_690_000n,
    keccak256('0x01'),
  ]);
const reloadCalls = (o: ReloadTweaks = {}) => [
  call(C.usdc, 'approve', [o.spender ?? C.reloadEscrow, o.total ?? 22_690_000n]),
  openCall(o),
];
const refused = async (calls: Parameters<typeof opFor>[0], s: OpSummary = reload, c: OpContext = ctx) =>
  expect(opFor(calls).then((op) => checkOp(op, s, c))).rejects.toThrow(OpCheckError);

describe('op check (before the passkey signs)', () => {
  test('a genuine reload passes and the hash is recomputed locally', async () => {
    const op = await opFor(reloadCalls());
    expect(checkOp(op, reload, ctx)).toBe(
      getUserOperationHash({
        userOperation: op,
        entryPointAddress: ENTRYPOINT_V07,
        entryPointVersion: '0.7',
        chainId: 46630,
      }),
    );
  });

  test('a reload without the approval passes (the allowance is already there, e.g. auto-reload)', async () => {
    expect(typeof checkOp(await opFor([openCall()]), reload, ctx)).toBe('string');
  });

  test('the order must carry the total shown as its maximum, with or without the approval', async () => {
    await refused(reloadCalls({ maxTotal: 22_690_001n })); // more than shown: a later fee rise would be taken
    await refused(reloadCalls({ maxTotal: 22_689_999n })); // less than shown
    await refused([openCall({ maxTotal: 22_690_001n })]);
    await refused([openCall({ maxTotal: 2n ** 256n - 1n })]);
    await refused([openCall({ card: keccak256(toHex('other card')) })]);
    await refused([openCall({ amount: 21_000_000n })]);
  });

  test('every tampering is refused', async () => {
    await refused(reloadCalls({ spender: ME }));
    await refused(reloadCalls({ total: 22_690_001n }));
    await refused(reloadCalls({ card: keccak256(toHex('other card')) }));
    await refused(reloadCalls({ amount: 21_000_000n }));
    await refused([...reloadCalls(), call(C.usdc, 'transfer', [ME, 1n])]); // a hidden extra call
    await refused([openCall(), call(C.usdc, 'transfer', [ME, 1n])]);
    await refused([openCall(), reloadCalls()[0] as never]); // the approval after the order
    await refused(reloadCalls(), { ...reload, total: '22690001' }); // total that does not add up
    await refused([openCall()], { ...reload, total: '22690001' });
    await refused(reloadCalls().map((c, i) => (i === 1 ? { ...c, value: 1n } : c)));
    await refused(reloadCalls(), reload, { ...ctx, account: '0x2222222222222222222222222222222222222222' });
    const op = await opFor(reloadCalls());
    const delegate = concatHex([
      '0x e9ae5c53'.replace(' ', '') as Hex,
      encodeAbiParameters(
        [{ type: 'bytes32' }, { type: 'bytes' }],
        [pad('0xff', { size: 32, dir: 'right' }), '0x'],
      ),
    ]);
    expect(() => checkOp({ ...op, callData: delegate }, reload, ctx)).toThrow();
  });

  test('refund, claims and the testnet-only faucet', async () => {
    const claims = [{ epoch: '3', amount: '1300000' }];
    const claimCall = call(C.cashbackDistributor, 'claim', [3n, ME, 1_300_000n, [keccak256('0x02')]]);
    const ok = async (calls: Parameters<typeof opFor>[0], s: OpSummary, c = ctx) =>
      expect(typeof checkOp(await opFor(calls), s, c)).toBe('string');
    await ok([call(C.reloadEscrow, 'refund', [9n]), claimCall], { kind: 'refund', orderId: '9', claims });
    await refused([call(C.reloadEscrow, 'refund', [8n])], { kind: 'refund', orderId: '9', claims: [] });
    await refused([call(C.cashbackDistributor, 'claim', [3n, C.usdc, 1_300_000n, []])], {
      kind: 'claim',
      claims,
    });
    await ok([call(C.usdc, 'mint', [ME, 100_000_000n])], { kind: 'faucet', amount: '100000000', claims: [] });
    await refused(
      [call(C.usdc, 'mint', [ME, 100_000_000n])],
      { kind: 'faucet', amount: '100000000', claims: [] },
      { ...ctx, testnet: false },
    );
    await refused([claimCall], { kind: 'claim', claims: [] }); // a claim not shown
  });
});

describe('card secrets and keys', () => {
  test('sealed to the device key, opened only with it', async () => {
    const device = await newDeviceKey();
    const sealed = await sealForDevice(await devicePublicKey(device), '{"number":"4111111111111111"}');
    expect(await openFromServer(device, sealed)).toBe('{"number":"4111111111111111"}');
    await expect(openFromServer(await newDeviceKey(), sealed)).rejects.toThrow();
    const ct = fromB64url(sealed.ct);
    ct[0] = (ct[0] as number) ^ 1;
    await expect(openFromServer(device, { ...sealed, ct: b64url(ct) })).rejects.toThrow();
  });

  test('P-256 key from SPKI', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
    const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const { pubX, pubY } = p256FromSpki(spki);
    expect(pubX.slice(2)).toBe(Buffer.from(raw.slice(1, 33)).toString('hex'));
    expect(pubY.slice(2)).toBe(Buffer.from(raw.slice(33)).toString('hex'));
  });
});

describe('M8b op kinds', () => {
  const P = {
    ...C,
    numberRegistry: '0x8aE75AcE8724C0C270759aB49f47071078f91711',
    autoReloadPolicy: '0xe45dd431b0E2d231AF02561b13a257893837d562',
    sessionKeySigner: '0xd096e7dc9dC6547Efed9a2a8ac357698E5a45024',
    webAuthnValidator2: '0x66c6DDc8e1ad22c9Ad771BBB4AccE8c05e110873',
  } as const;
  const c8: OpContext = { ...ctx, contracts: P };
  const ok = async (calls: Parameters<typeof opFor>[0], s: OpSummary, c = c8) =>
    expect(typeof checkOp(await opFor(calls), s, c)).toBe('string');
  const no = (calls: Parameters<typeof opFor>[0], s: OpSummary, c = c8) => refused(calls, s, c);

  const rules = {
    floor: '50000000',
    target: '150000000',
    maxPerReload: '150000000',
    dailyCap: '300000000',
    expiry: 1_800_000_000,
  };
  const SESSION = '0x3333333333333333333333333333333333333333' as Address;
  const install = (o: { policy?: Address; signer?: Address; card?: Hex; floor?: bigint; pid?: Hex } = {}) =>
    installAutoReloadCalls(client, {
      account: ME,
      deployed: false,
      permissionId: o.pid ?? '0xa1b2c3d4',
      policy: o.policy ?? P.autoReloadPolicy,
      signer: o.signer ?? P.sessionKeySigner,
      sessionKey: SESSION,
      usdc: P.usdc,
      rules: {
        escrow: P.reloadEscrow,
        cardRef: o.card ?? CARD,
        floor: o.floor ?? 50_000_000n,
        target: 150_000_000n,
        maxPerReload: 150_000_000n,
        dailyCap: 300_000_000n,
        expiry: rules.expiry,
      },
    }) as Promise<{ to: Address; data: Hex }[]>;
  const ar: OpSummary = { kind: 'autoreload', permissionId: '0xa1b2c3d4', replaces: null, rules, claims: [] };

  test('auto-reload: genuine install and replace pass; other policy, signer, card, rules or a hook are refused', async () => {
    await ok(await install(), ar);
    const old = revokeAutoReloadCalls(ME, '0x0badcafe') as { to: Address; data: Hex }[];
    await ok([...old, ...(await install())], { ...ar, replaces: '0x0badcafe' });
    await no([...old, ...(await install())], ar); // removal not shown
    await no(await install(), { ...ar, replaces: '0x0badcafe' }); // shown but missing
    await no(await install({ policy: ME }), ar);
    await no(await install({ signer: ME }), ar);
    await no(await install({ card: keccak256(toHex('other card')) }), ar);
    await no(await install({ floor: 1n }), ar);
    await no(await install({ pid: '0xdeadbeef' }), ar);
    await no(await install(), { ...ar, rules: { ...rules, expiry: rules.expiry + 1 } });
    const calls = await install();
    const decoded = decodeFunctionData({ abi: kernelPermissionAbi, data: calls[0]?.data as Hex });
    const [ids, cfg, data, hd] = decoded.args as unknown as [
      Hex[],
      { nonce: number; hook: Address }[],
      Hex[],
      Hex[],
    ];
    const withHook = {
      to: ME,
      data: encodeFunctionData({
        abi: kernelPermissionAbi,
        functionName: 'installValidations',
        args: [ids, [{ nonce: cfg[0]?.nonce ?? 1, hook: ME }], data, hd],
      }),
    };
    await no([withHook, ...calls.slice(1)], ar);
    await no([...calls.slice(0, 2), call(P.usdc, 'approve', [ME, 1n])], ar); // approval to someone else
    await no(calls, ar, { ...c8, contracts: C }); // not deployed on this network
  });

  test('pay: only to the account the chain resolved, for the amount shown', async () => {
    const B = '0x4444444444444444444444444444444444444444' as Address;
    const pay: OpSummary = { kind: 'pay', number: '12345674', to: B, amount: '5000000', claims: [] };
    await ok([call(P.usdc, 'transfer', [B, 5_000_000n])], pay, { ...c8, payee: B });
    await no([call(P.usdc, 'transfer', [B, 5_000_000n])], pay); // not resolved by the browser
    await no([call(P.usdc, 'transfer', [B, 5_000_000n])], pay, { ...c8, payee: SESSION }); // API's payee differs
    await no([call(P.usdc, 'transfer', [SESSION, 5_000_000n])], pay, { ...c8, payee: B });
    await no([call(P.usdc, 'transfer', [B, 5_000_001n])], pay, { ...c8, payee: B });
    await no([call(P.usdc, 'approve', [B, 5_000_000n])], pay, { ...c8, payee: B });
    await no([call(P.usdc, 'transfer', [ME, 5_000_000n])], { ...pay, to: ME }, { ...c8, payee: ME });
  });

  test('number registration rides along only when shown, and only to the registry', async () => {
    const reg = (to: Address) => ({
      to,
      data: encodeFunctionData({ abi: parseAbi(['function register(uint256)']), args: [7n] }),
    });
    const faucet: OpSummary = { kind: 'faucet', amount: '100000000', claims: [] };
    const mint = call(P.usdc, 'mint', [ME, 100_000_000n]);
    await ok([mint, reg(P.numberRegistry)], { ...faucet, register: true });
    await no([mint, reg(P.numberRegistry)], faucet);
    await no([mint, reg(ME)], { ...faucet, register: true });
    await no([mint], { ...faucet, register: true });
  });

  test('second passkey: installs only the key just created, on the validator copy; removes only that copy', async () => {
    const key = { pubX: pad('0x0a', { size: 32 }), pubY: pad('0x0b', { size: 32 }) };
    const data = (x: Hex, y: Hex) =>
      encodeAbiParameters(
        [
          {
            type: 'tuple',
            components: [
              { name: 'x', type: 'uint256' },
              { name: 'y', type: 'uint256' },
            ],
          },
          { type: 'bytes32' },
        ],
        [{ x: BigInt(x), y: BigInt(y) }, keccak256('0x01')],
      );
    const add: OpSummary = { kind: 'passkeyAdd', ...key, claims: [] };
    const c = { ...c8, newPasskey: key };
    const inst = (v: Address, x: Hex, y: Hex) =>
      installValidatorCall(ME, v, data(x, y)) as { to: Address; data: Hex };
    await ok([inst(P.webAuthnValidator2, key.pubX, key.pubY)], add, c);
    await no([inst(P.webAuthnValidator2, key.pubX, key.pubX)], add, c);
    await no([inst(P.autoReloadPolicy, key.pubX, key.pubY)], add, c);
    await no([inst(P.webAuthnValidator2, key.pubX, key.pubY)], add, c8); // no key created in this browser
    const remove = (v: Address) => ({
      to: ME,
      data: encodeFunctionData({
        abi: kernelAdminAbi,
        functionName: 'uninstallValidation',
        args: [validatorId(v), '0x', '0x'],
      }),
    });
    await ok([remove(P.webAuthnValidator2)], { kind: 'passkeyRemove', claims: [] });
    await no([remove(INFRA.WEBAUTHN_VALIDATOR_V003)], { kind: 'passkeyRemove', claims: [] });
  });

  test('Zelto numbers: Luhn as the registry computes it, formatting', () => {
    const n = `1234567${luhnCheckDigit(1234567)}`;
    expect(isValidNumber(n)).toBe(true);
    expect(isValidNumber(formatNumber(n))).toBe(true);
    for (let d = 0; d < 10; d++) if (`${d}` !== n[7]) expect(isValidNumber(`1234567${d}`)).toBe(false);
    expect(isValidNumber('02345678')).toBe(false);
    expect(isValidNumber('1234567')).toBe(false);
    expect(formatNumber('12345678')).toBe('1234 5678');
  });
});
