import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  parseEventLogs,
  type Transport,
  type WalletClient,
} from 'viem';
import {
  entryPoint07Abi,
  getUserOperationHash,
  toPackedUserOperation,
  type UserOperation,
} from 'viem/account-abstraction';
import { ENTRYPOINT } from './account';

export type Call = { to: Address; value?: bigint; data?: Hex };

export type UserOpResult = {
  userOpHash: Hex;
  txHash: Hex;
  success: boolean;
  actualGasCost: bigint;
  revertReason?: Hex;
};

/** Where signed UserOperations go. SelfBundler for testnet and CI; Pimlico/Alchemy adapters slot in later. */
export interface Bundler {
  readonly name: string;
  send(op: UserOperation<'0.7'>): Promise<UserOpResult>;
}

/** The parts of a viem SmartAccount the bundler flow uses (ZeroDev's Kernel account implements them). */
export type SmartAccountLike = {
  address: Address;
  isDeployed(): Promise<boolean>;
  getNonce(): Promise<bigint>;
  getFactoryArgs(): Promise<{ factory?: Address | undefined; factoryData?: Hex | undefined }>;
  encodeCalls(calls: readonly Call[]): Promise<Hex>;
  signUserOperation(op: UserOperation<'0.7'> & { chainId?: number }): Promise<Hex>;
};

/** Fixed, generous limits. Unused gas is refunded; precise estimation arrives with the hosted bundler. */
export const GAS = {
  verificationDeploy: 1_500_000n,
  verification: 600_000n,
  call: 300_000n,
  preVerification: 80_000n,
} as const;

/** Per-op overrides, e.g. a higher call gas limit for a batch of account-admin calls. */
export type SendOptions = { callGasLimit?: bigint };

/** Builds and signs a v0.7 UserOperation for `calls`. Deploys the account in the same op if needed. */
export async function buildUserOp(
  publicClient: PublicClient<Transport, Chain>,
  account: SmartAccountLike,
  calls: readonly Call[],
  opts: SendOptions = {},
): Promise<UserOperation<'0.7'>> {
  const deployed = await account.isDeployed();
  const [nonce, callData, fees] = await Promise.all([
    account.getNonce(),
    account.encodeCalls(calls),
    publicClient.estimateFeesPerGas(),
  ]);
  const factoryArgs = deployed ? {} : await account.getFactoryArgs();
  const op: UserOperation<'0.7'> = {
    sender: account.address,
    nonce,
    ...(factoryArgs.factory ? { factory: factoryArgs.factory, factoryData: factoryArgs.factoryData } : {}),
    callData,
    callGasLimit: opts.callGasLimit ?? GAS.call,
    verificationGasLimit: deployed ? GAS.verification : GAS.verificationDeploy,
    preVerificationGas: GAS.preVerification,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    signature: '0x',
  };
  op.signature = await account.signUserOperation({ ...op, chainId: publicClient.chain.id });
  return op;
}

/**
 * Submits UserOperations straight to EntryPoint.handleOps from a funded relayer EOA. Gas is sponsored by
 * topping up the sender's EntryPoint deposit from the relayer first, so the user never needs ETH/HYPE.
 * Testnet and CI only; production uses a hosted bundler and paymaster (Pimlico primary, Alchemy fallback).
 */
export class SelfBundler implements Bundler {
  readonly name = 'self';

  constructor(
    private readonly publicClient: PublicClient<Transport, Chain>,
    private readonly relayer: WalletClient<Transport, Chain, Account>,
  ) {}

  /** Prefund the op could need: (verification + call + preVerification) * maxFeePerGas. */
  static requiredPrefund(op: UserOperation<'0.7'>): bigint {
    return (op.verificationGasLimit + op.callGasLimit + op.preVerificationGas) * op.maxFeePerGas;
  }

  async sponsor(op: UserOperation<'0.7'>): Promise<void> {
    const need = SelfBundler.requiredPrefund(op);
    const have = await this.publicClient.readContract({
      address: ENTRYPOINT.address,
      abi: entryPoint07Abi,
      functionName: 'balanceOf',
      args: [op.sender],
    });
    if (have >= need) return;
    const hash = await this.relayer.writeContract({
      address: ENTRYPOINT.address,
      abi: entryPoint07Abi,
      functionName: 'depositTo',
      args: [op.sender],
      value: need - have,
    });
    const r = await this.publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`depositTo reverted: ${hash}`);
  }

  async send(op: UserOperation<'0.7'>): Promise<UserOpResult> {
    await this.sponsor(op);
    const userOpHash = getUserOperationHash({
      userOperation: op,
      entryPointAddress: ENTRYPOINT.address,
      entryPointVersion: '0.7',
      chainId: this.publicClient.chain.id,
    });
    // simulateContract surfaces EntryPoint FailedOp reasons before anything is broadcast.
    const { request } = await this.publicClient.simulateContract({
      account: this.relayer.account,
      address: ENTRYPOINT.address,
      abi: entryPoint07Abi,
      functionName: 'handleOps',
      args: [[toPackedUserOperation(op)], this.relayer.account.address],
    });
    const txHash = await this.relayer.writeContract(request);
    const receipt = await this.publicClient.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== 'success') throw new Error(`handleOps reverted: ${txHash}`);

    const events = parseEventLogs({ abi: entryPoint07Abi, logs: receipt.logs });
    const ev = events.find((e) => e.eventName === 'UserOperationEvent' && e.args.userOpHash === userOpHash);
    if (ev?.eventName !== 'UserOperationEvent') throw new Error(`No UserOperationEvent in ${txHash}`);
    const revert = events.find(
      (e) => e.eventName === 'UserOperationRevertReason' && e.args.userOpHash === userOpHash,
    );
    return {
      userOpHash,
      txHash,
      success: ev.args.success,
      actualGasCost: ev.args.actualGasCost,
      ...(revert && revert.eventName === 'UserOperationRevertReason'
        ? { revertReason: revert.args.revertReason }
        : {}),
    };
  }
}

/** Build, sign and submit `calls` from `account`. Throws if the inner call reverted. */
export async function sendCalls(
  publicClient: PublicClient<Transport, Chain>,
  bundler: Bundler,
  account: SmartAccountLike,
  calls: readonly Call[],
  opts: SendOptions = {},
): Promise<UserOpResult> {
  const op = await buildUserOp(publicClient, account, calls, opts);
  const res = await bundler.send(op);
  if (!res.success)
    throw new Error(`UserOperation reverted (${res.userOpHash}): ${res.revertReason ?? 'no reason'}`);
  return res;
}
