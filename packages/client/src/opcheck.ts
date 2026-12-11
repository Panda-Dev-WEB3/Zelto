/**
 * The browser's check of a UserOperation built by the API, before the passkey signs it.
 *
 * The hash is recomputed here (the server's is never trusted), the Kernel call data is decoded, and every call must
 * be one of the shapes this summary allows, to contracts whose addresses were compiled into the app (not sent by
 * the server), with the amounts shown on screen. Anything else is refused before the passkey prompt.
 * Limit: the card reference comes from the API's card record; the check pins it to that record, not to the
 * supplier.
 */
import {
  type Address,
  decodeAbiParameters,
  decodeFunctionData,
  getAddress,
  type Hex,
  isAddressEqual,
  parseAbi,
  size,
  slice,
  toFunctionSelector,
  zeroAddress,
} from 'viem';
import { getUserOperationHash, type UserOperation } from 'viem/account-abstraction';

export const ENTRYPOINT_V07: Address = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';

export type ClaimLine = { epoch: string; amount: string };
/** Auto-reload rules in USDC base units (decimal strings) and the expiry in unix seconds. */
export type RulesLine = {
  floor: string;
  target: string;
  maxPerReload: string;
  dailyCap: string;
  expiry: number;
};
type Common = {
  claims: ClaimLine[];
  /** The op also registers the account's Zelto number. */
  register?: boolean;
};
export type OpSummary = Common &
  (
    | { kind: 'reload'; amount: string; cost: string; fee: string; total: string }
    | { kind: 'refund'; orderId: string }
    | { kind: 'claim' }
    | { kind: 'revoke'; permissionId: Hex }
    | { kind: 'faucet'; amount: string }
    | { kind: 'autoreload'; permissionId: Hex; replaces: Hex | null; rules: RulesLine }
    | { kind: 'pay'; number: string; to: Address; amount: string }
    | { kind: 'passkeyAdd'; pubX: Hex; pubY: Hex }
    | { kind: 'passkeyRemove' }
  );

export type OpContext = {
  chainId: number;
  account: Address;
  contracts: {
    usdc: Address;
    reloadEscrow: Address;
    cashbackDistributor: Address;
    numberRegistry?: Address;
    autoReloadPolicy?: Address;
    sessionKeySigner?: Address;
    webAuthnValidator2?: Address;
  };
  /** The account's card reference (from card.get), required for reloads and auto-reload. */
  cardRef?: Hex;
  /** The faucet (MockUSDC mint) is allowed on testnets only. */
  testnet: boolean;
  /** For payments: the account the number resolves to, read from the chain by the browser (not the API). */
  payee?: Address;
  /** For adding a passkey: the public key the browser just created. */
  newPasskey?: { pubX: Hex; pubY: Hex };
};

export class OpCheckError extends Error {}

const kernelAbi = parseAbi([
  'function execute(bytes32 mode, bytes executionCalldata)',
  'function uninstallValidation(bytes21 vId, bytes deinitData, bytes hookDeinitData)',
  'function installValidations(bytes21[] vIds, (uint32 nonce, address hook)[] configs, bytes[] validationData, bytes[] hookData)',
  'function grantAccess(bytes21 vId, bytes4 selector, bool allow)',
  'function installModule(uint256 moduleType, address module, bytes initData)',
]);
const usdcAbi = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function mint(address to, uint256 amount)',
  'function transfer(address to, uint256 amount) returns (bool)',
]);
const registryAbi = parseAbi(['function register(uint256 salt) returns (uint32)']);
const EXECUTE_SELECTOR = toFunctionSelector('execute(bytes32,bytes)');
/** Permission flags: the policy checks every op; the signer can never produce ERC-1271 signatures. */
const POLICY_FLAGS: Hex = '0x0000';
const SIGNER_FLAGS: Hex = '0x0002';
const permissionVId = (permissionId: Hex) => `0x02${permissionId.slice(2).toLowerCase()}${'00'.repeat(16)}`;
const policyInitParams = [
  { type: 'address' },
  { type: 'bytes32' },
  { type: 'uint128' },
  { type: 'uint128' },
  { type: 'uint128' },
  { type: 'uint128' },
  { type: 'uint48' },
] as const;
const passkeyDataParams = [
  {
    type: 'tuple',
    components: [
      { name: 'x', type: 'uint256' },
      { name: 'y', type: 'uint256' },
    ],
  },
  { type: 'bytes32' },
] as const;
const vIdOf = (h: Hex) => h.toLowerCase();
const escrowAbi = parseAbi([
  'function open(bytes32 cardRef, uint256 amount, uint256 maxTotal, bytes32 orderRef) returns (uint256)',
  'function refund(uint256 id)',
]);
const distributorAbi = parseAbi([
  'function claim(uint256 epoch, address account, uint256 amount, bytes32[] proof)',
]);

export type DecodedCall = { to: Address; value: bigint; data: Hex };

/** Kernel v3 `execute` call data -> calls (single 0x00 and batch 0x01 call types; delegatecall refused). */
export function decodeKernelCalls(callData: Hex): DecodedCall[] {
  const { functionName, args } = decodeFunctionData({ abi: kernelAbi, data: callData });
  if (functionName !== 'execute') throw new OpCheckError(`unexpected account call ${functionName}`);
  const [mode, exec] = args;
  const callType = slice(mode, 0, 1);
  if (callType === '0x00') {
    if (size(exec) < 52) throw new OpCheckError('short single call');
    return [
      {
        to: getAddress(slice(exec, 0, 20)),
        value: BigInt(slice(exec, 20, 52)),
        data: size(exec) > 52 ? slice(exec, 52) : '0x',
      },
    ];
  }
  if (callType === '0x01') {
    const [calls] = decodeAbiParameters(
      [
        {
          type: 'tuple[]',
          components: [
            { name: 'target', type: 'address' },
            { name: 'value', type: 'uint256' },
            { name: 'callData', type: 'bytes' },
          ],
        },
      ],
      exec,
    );
    return calls.map((c) => ({ to: getAddress(c.target), value: c.value, data: c.callData }));
  }
  throw new OpCheckError(`call type ${callType} is not allowed`);
}

const fail = (m: string): never => {
  throw new OpCheckError(m);
};

/** Checks `op` against `summary` and returns the userOpHash to sign. Throws OpCheckError on any mismatch. */
export function checkOp(op: UserOperation<'0.7'>, summary: OpSummary, ctx: OpContext): Hex {
  if (!isAddressEqual(op.sender, ctx.account)) fail('the operation is not for your account');
  if (op.paymaster) fail('unexpected paymaster');
  const calls = decodeKernelCalls(op.callData);
  for (const c of calls) if (c.value !== 0n) fail('the operation sends native value');

  const { usdc, reloadEscrow, cashbackDistributor } = ctx.contracts;
  const to = (c: DecodedCall | undefined, a: Address) => {
    if (!c || !isAddressEqual(c.to, a)) fail(`unexpected call target ${c?.to ?? '(none)'}`);
    return c as DecodedCall;
  };
  let i = 0;
  const next = () => calls[i++];

  switch (summary.kind) {
    case 'reload': {
      // [approve(escrow, total), open(...)], or [open(...)] alone when the allowance is already enough (e.g. the
      // auto-reload one). Either way the order carries the total shown as its maximum, which the escrow enforces.
      if (!ctx.cardRef) fail('no card reference to check against');
      if (BigInt(summary.amount) + BigInt(summary.cost) + BigInt(summary.fee) !== BigInt(summary.total))
        fail('the total does not add up');
      const first = calls[i];
      if (first && isAddressEqual(first.to, usdc)) {
        const a = decodeFunctionData({ abi: usdcAbi, data: to(next(), usdc).data });
        if (a.functionName !== 'approve') fail('expected a USDC approval');
        const [spender, approved] = a.args as [Address, bigint];
        if (!isAddressEqual(spender, reloadEscrow)) fail('approval is not to the reload escrow');
        if (approved !== BigInt(summary.total)) fail('approval differs from the total shown');
      }
      const o = decodeFunctionData({ abi: escrowAbi, data: to(next(), reloadEscrow).data });
      if (o.functionName !== 'open') fail('expected a reload order');
      const [cardRef, amount, maxTotal] = o.args as [Hex, bigint, bigint, Hex];
      if (cardRef.toLowerCase() !== ctx.cardRef?.toLowerCase()) fail('the reload is not for your card');
      if (amount !== BigInt(summary.amount)) fail('reload amount differs from the amount shown');
      if (maxTotal !== BigInt(summary.total)) fail('the reload maximum differs from the total shown');
      break;
    }
    case 'refund': {
      const r = decodeFunctionData({ abi: escrowAbi, data: to(next(), reloadEscrow).data });
      if (r.functionName !== 'refund' || (r.args as [bigint])[0] !== BigInt(summary.orderId))
        fail('expected a refund of the order shown');
      break;
    }
    case 'revoke': {
      const r = decodeFunctionData({ abi: kernelAbi, data: to(next(), ctx.account).data });
      if (r.functionName !== 'uninstallValidation') fail('expected the auto-reload permission to be removed');
      const vId = (r.args as unknown as [Hex])[0].toLowerCase();
      if (vId !== permissionVId(summary.permissionId))
        fail('the permission removed is not the auto-reload permission');
      break;
    }
    case 'autoreload': {
      const { autoReloadPolicy, sessionKeySigner } = ctx.contracts;
      if (!autoReloadPolicy || !sessionKeySigner) fail('auto-reload is not deployed on this network');
      if (!ctx.cardRef) fail('no card reference to check against');
      if (!/^0x[0-9a-fA-F]{8}$/.test(summary.permissionId)) fail('malformed permission id');
      const vId = permissionVId(summary.permissionId);
      if (summary.replaces) {
        const u = decodeFunctionData({ abi: kernelAbi, data: to(next(), ctx.account).data });
        if (u.functionName !== 'uninstallValidation')
          fail('expected the old auto-reload permission to be removed');
        if (vIdOf((u.args as unknown as [Hex])[0]) !== permissionVId(summary.replaces))
          fail('the permission removed is not the old auto-reload permission');
      }
      const inst = decodeFunctionData({ abi: kernelAbi, data: to(next(), ctx.account).data });
      if (inst.functionName !== 'installValidations') fail('expected the auto-reload permission install');
      const [vIds, configs, data, hookData] = inst.args as unknown as [
        readonly Hex[],
        readonly { nonce: number; hook: Address }[],
        readonly Hex[],
        readonly Hex[],
      ];
      if (vIds.length !== 1 || configs.length !== 1 || data.length !== 1 || hookData.length !== 1)
        fail('expected exactly one permission');
      if (vIdOf(vIds[0] as Hex) !== vId) fail('unexpected permission id');
      if (!isAddressEqual(configs[0]?.hook as Address, zeroAddress)) fail('the permission has a hook');
      if (hookData[0] !== '0x') fail('the permission has hook data');
      const [parts] = decodeAbiParameters([{ type: 'bytes[]' }], data[0] as Hex);
      if (parts.length !== 2) fail('expected one policy and one signer');
      const [policy, signer] = parts as readonly [Hex, Hex];
      if (
        size(policy) < 22 ||
        slice(policy, 0, 2) !== POLICY_FLAGS ||
        !isAddressEqual(slice(policy, 2, 22), autoReloadPolicy as Address)
      )
        fail('the policy is not the Zelto auto-reload policy');
      const [escrow, cardRef, floor, target, maxPer, cap, expiry] = decodeAbiParameters(
        policyInitParams,
        slice(policy, 22),
      );
      const r = summary.rules;
      if (!isAddressEqual(escrow, reloadEscrow)) fail('auto-reload is not to the reload escrow');
      if (cardRef.toLowerCase() !== ctx.cardRef?.toLowerCase()) fail('auto-reload is not for your card');
      if (
        floor !== BigInt(r.floor) ||
        target !== BigInt(r.target) ||
        maxPer !== BigInt(r.maxPerReload) ||
        cap !== BigInt(r.dailyCap) ||
        expiry !== r.expiry
      )
        fail('the auto-reload rules differ from the ones shown');
      if (
        size(signer) !== 42 ||
        slice(signer, 0, 2) !== SIGNER_FLAGS ||
        !isAddressEqual(slice(signer, 2, 22), sessionKeySigner as Address)
      )
        fail('the signer is not the Zelto session key signer');
      const g = decodeFunctionData({ abi: kernelAbi, data: to(next(), ctx.account).data });
      if (g.functionName !== 'grantAccess') fail('expected access for the permission');
      const [gId, sel, allow] = g.args as unknown as [Hex, Hex, boolean];
      if (vIdOf(gId) !== vId || sel.toLowerCase() !== EXECUTE_SELECTOR || !allow)
        fail('unexpected access for the permission');
      const a = decodeFunctionData({ abi: usdcAbi, data: to(next(), usdc).data });
      if (a.functionName !== 'approve' || !isAddressEqual((a.args as [Address, bigint])[0], reloadEscrow))
        fail('the USDC approval is not to the reload escrow');
      break;
    }
    case 'pay': {
      if (!ctx.payee) fail('the number was not resolved on chain');
      const payee = ctx.payee as Address;
      if (!isAddressEqual(summary.to, payee)) fail('the number belongs to another account');
      if (isAddressEqual(payee, ctx.account)) fail('you cannot pay yourself');
      const tr = decodeFunctionData({ abi: usdcAbi, data: to(next(), usdc).data });
      if (tr.functionName !== 'transfer') fail('expected a USDC transfer');
      const [dest, amount] = tr.args as [Address, bigint];
      if (!isAddressEqual(dest, payee)) fail('the payment goes to another account');
      if (amount <= 0n || amount !== BigInt(summary.amount))
        fail('the payment amount differs from the one shown');
      break;
    }
    case 'passkeyAdd': {
      const v2 = ctx.contracts.webAuthnValidator2;
      if (!v2) fail('a second passkey is not available on this network');
      if (!ctx.newPasskey) fail('no new passkey to check against');
      const m = decodeFunctionData({ abi: kernelAbi, data: to(next(), ctx.account).data });
      if (m.functionName !== 'installModule') fail('expected a passkey install');
      const [type, module, init] = m.args as unknown as [bigint, Address, Hex];
      if (type !== 1n || !isAddressEqual(module, v2 as Address))
        fail('the passkey is not installed on the Zelto validator');
      if (size(init) < 20 || !isAddressEqual(slice(init, 0, 20), zeroAddress))
        fail('the passkey install has a hook');
      const [vData, hData, selData] = decodeAbiParameters(
        [{ type: 'bytes' }, { type: 'bytes' }, { type: 'bytes' }],
        slice(init, 20),
      );
      if (hData !== '0x' || selData.toLowerCase() !== EXECUTE_SELECTOR)
        fail('unexpected passkey install options');
      const [key] = decodeAbiParameters(passkeyDataParams, vData);
      const want = ctx.newPasskey as { pubX: Hex; pubY: Hex };
      if (
        key.x !== BigInt(want.pubX) ||
        key.y !== BigInt(want.pubY) ||
        key.x !== BigInt(summary.pubX) ||
        key.y !== BigInt(summary.pubY)
      )
        fail('the passkey installed is not the one you just created');
      break;
    }
    case 'passkeyRemove': {
      const v2 = ctx.contracts.webAuthnValidator2;
      if (!v2) fail('a second passkey is not available on this network');
      const u = decodeFunctionData({ abi: kernelAbi, data: to(next(), ctx.account).data });
      if (
        u.functionName !== 'uninstallValidation' ||
        vIdOf((u.args as unknown as [Hex])[0]) !== `0x01${(v2 as Address).slice(2).toLowerCase()}`
      )
        fail('expected the second passkey to be removed');
      break;
    }
    case 'faucet': {
      if (!ctx.testnet) fail('test USDC exists on testnets only');
      const m = decodeFunctionData({ abi: usdcAbi, data: to(next(), usdc).data });
      const [dest, amount] = m.args as [Address, bigint];
      if (
        m.functionName !== 'mint' ||
        !isAddressEqual(dest, ctx.account) ||
        amount !== BigInt(summary.amount)
      )
        fail('expected test USDC minted to your account');
      break;
    }
    case 'claim':
      break;
  }
  if (summary.register) {
    const registry = ctx.contracts.numberRegistry;
    if (!registry) fail('Zelto numbers are not deployed on this network');
    const r = decodeFunctionData({ abi: registryAbi, data: to(next(), registry as Address).data });
    if (r.functionName !== 'register') fail('expected your Zelto number registration');
  }
  for (const line of summary.claims) {
    const c = decodeFunctionData({ abi: distributorAbi, data: to(next(), cashbackDistributor).data });
    const [epoch, account, amount] = c.args as [bigint, Address, bigint, Hex[]];
    if (
      epoch !== BigInt(line.epoch) ||
      !isAddressEqual(account, ctx.account) ||
      amount !== BigInt(line.amount)
    )
      fail('a cashback claim differs from the one shown');
  }
  if (summary.kind === 'claim' && summary.claims.length === 0) fail('nothing to claim');
  if (i !== calls.length) fail('the operation contains calls that are not shown');

  return getUserOperationHash({
    userOperation: op,
    entryPointAddress: ENTRYPOINT_V07,
    entryPointVersion: '0.7',
    chainId: ctx.chainId,
  });
}

/** Wire form (decimal strings) -> UserOperation. */
export function opFromWire(j: Record<string, string>): UserOperation<'0.7'> {
  const big = new Set([
    'nonce',
    'callGasLimit',
    'verificationGasLimit',
    'preVerificationGas',
    'maxFeePerGas',
    'maxPriorityFeePerGas',
    'paymasterVerificationGasLimit',
    'paymasterPostOpGasLimit',
  ]);
  return Object.fromEntries(Object.entries(j).map(([k, v]) => [k, big.has(k) ? BigInt(v) : v])) as never;
}
