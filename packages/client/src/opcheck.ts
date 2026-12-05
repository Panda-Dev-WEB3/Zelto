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
} from 'viem';
import { getUserOperationHash, type UserOperation } from 'viem/account-abstraction';

export const ENTRYPOINT_V07: Address = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';

export type ClaimLine = { epoch: string; amount: string };
export type OpSummary =
  | { kind: 'reload'; amount: string; cost: string; fee: string; total: string; claims: ClaimLine[] }
  | { kind: 'refund'; orderId: string; claims: ClaimLine[] }
  | { kind: 'claim'; claims: ClaimLine[] }
  | { kind: 'revoke'; permissionId: Hex; claims: ClaimLine[] }
  | { kind: 'faucet'; amount: string; claims: ClaimLine[] };

export type OpContext = {
  chainId: number;
  account: Address;
  contracts: { usdc: Address; reloadEscrow: Address; cashbackDistributor: Address };
  /** The account's card reference (from card.get), required for reloads. */
  cardRef?: Hex;
  /** The faucet (MockUSDC mint) is allowed on testnets only. */
  testnet: boolean;
};

export class OpCheckError extends Error {}

const kernelAbi = parseAbi([
  'function execute(bytes32 mode, bytes executionCalldata)',
  'function uninstallValidation(bytes21 vId, bytes deinitData, bytes hookDeinitData)',
]);
const usdcAbi = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function mint(address to, uint256 amount)',
]);
const escrowAbi = parseAbi([
  'function open(bytes32 cardRef, uint256 amount, bytes32 orderRef) returns (uint256)',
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
      if (!ctx.cardRef) fail('no card reference to check against');
      const a = decodeFunctionData({ abi: usdcAbi, data: to(next(), usdc).data });
      if (a.functionName !== 'approve') fail('expected a USDC approval');
      const [spender, approved] = a.args as [Address, bigint];
      if (!isAddressEqual(spender, reloadEscrow)) fail('approval is not to the reload escrow');
      if (approved !== BigInt(summary.total)) fail('approval differs from the total shown');
      if (BigInt(summary.amount) + BigInt(summary.cost) + BigInt(summary.fee) !== BigInt(summary.total))
        fail('the total does not add up');
      const o = decodeFunctionData({ abi: escrowAbi, data: to(next(), reloadEscrow).data });
      if (o.functionName !== 'open') fail('expected a reload order');
      const [cardRef, amount] = o.args as [Hex, bigint, Hex];
      if (cardRef.toLowerCase() !== ctx.cardRef?.toLowerCase()) fail('the reload is not for your card');
      if (amount !== BigInt(summary.amount)) fail('reload amount differs from the amount shown');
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
      if (vId !== `0x02${summary.permissionId.slice(2).toLowerCase()}${'00'.repeat(16)}`)
        fail('the permission removed is not the auto-reload permission');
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
