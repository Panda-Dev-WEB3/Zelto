import { describe, expect, test } from 'bun:test';
import { createPasskeyAccount, newSoftPasskey, toSoftWebAuthnKey } from '@zelto/account';
import { robinhoodTestnet } from '@zelto/chain';
import {
  type Address,
  concatHex,
  createPublicClient,
  custom,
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
  'function open(bytes32,uint256,bytes32)',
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
    callData: await (await account).encodeCalls(calls),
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
const reloadCalls = (o: { spender?: Address; total?: bigint; card?: Hex; amount?: bigint } = {}) => [
  call(C.usdc, 'approve', [o.spender ?? C.reloadEscrow, o.total ?? 22_690_000n]),
  call(C.reloadEscrow, 'open', [o.card ?? CARD, o.amount ?? 20_000_000n, keccak256('0x01')]),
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

  test('every tampering is refused', async () => {
    await refused(reloadCalls({ spender: ME }));
    await refused(reloadCalls({ total: 22_690_001n }));
    await refused(reloadCalls({ card: keccak256(toHex('other card')) }));
    await refused(reloadCalls({ amount: 21_000_000n }));
    await refused([...reloadCalls(), call(C.usdc, 'transfer', [ME, 1n])]); // a hidden extra call
    await refused([reloadCalls()[1] as never]);
    await refused(reloadCalls(), { ...reload, total: '22690001' }); // total that does not add up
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
