/**
 * Auto-reload (backend spec §3.3): a Kernel v3.3 *permission* on the user's account = AutoReloadPolicy (only
 * ReloadEscrow.open for the user's own card, per-reload max, daily cap, expiry) + SessionKeySigner (the keeper's
 * session key). Installed and revoked by the passkey; used by the keeper.
 *
 * Kernel wire formats (zerodevapp/kernel v3.3):
 * - permission validation id = 0x02 ++ permissionId (4 bytes) ++ 16 zero bytes
 * - install data = abi.encode(bytes[]): one entry per policy, then the signer; each = flag (2) ++ module (20) ++ init
 *   (the signer's flag is the permission's: SKIP_SIGNATURE = 0x0002 makes ERC-1271 use impossible)
 * - UserOp nonce key = mode (1) ++ type (1) ++ permissionId padded to 20 ++ 2-byte key
 * - UserOp signature = per-policy slot [index (1) ++ uint64 length ++ data] ... then 0xff ++ signer signature
 */
import {
  type Address,
  type Chain,
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  type Hex,
  type LocalAccount,
  maxUint256,
  numberToHex,
  type PublicClient,
  pad,
  parseAbi,
  type Transport,
  zeroAddress,
} from 'viem';
import { entryPoint07Abi, getUserOperationHash, type UserOperation } from 'viem/account-abstraction';
import { ENTRYPOINT } from './account';
import { type Call, GAS } from './bundler';
import { KERNEL_EXECUTE_SELECTOR, kernelAdminAbi } from './kernelAdmin';

const SKIP_SIGNATURE: Hex = '0x0002';
const NO_FLAGS: Hex = '0x0000';

export const kernelPermissionAbi = parseAbi([
  'function installValidations(bytes21[] vIds, (uint32 nonce, address hook)[] configs, bytes[] validationData, bytes[] hookData)',
  'function grantAccess(bytes21 vId, bytes4 selector, bool allow)',
  'function execute(bytes32 execMode, bytes executionCalldata)',
  'function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)',
]);
export const autoReloadPolicyAbi = parseAbi([
  'function remaining(bytes32 id, address account, uint256 day) view returns (uint256)',
  'function rules(bytes32 id, address account) view returns ((address escrow, uint48 expiry, uint48 day, bytes32 cardRef, uint128 floor, uint128 target, uint128 maxPerReload, uint128 dailyCap, uint128 spent))',
]);
const escrowOpenAbi = parseAbi([
  'function open(bytes32 cardRef, uint256 amount, uint256 maxTotal, bytes32 orderRef) returns (uint256)',
]);
const erc20ApproveAbi = parseAbi(['function approve(address spender, uint256 amount) returns (bool)']);

export type AutoReloadRules = {
  escrow: Address;
  cardRef: Hex;
  /** USDC base units (6 decimals). */
  floor: bigint;
  target: bigint;
  maxPerReload: bigint;
  dailyCap: bigint;
  /** Unix seconds; at most 90 days ahead. */
  expiry: number;
};

/** Kernel validation id of a permission (bytes21), lowercase. */
export const permissionVId = (permissionId: Hex): Hex =>
  concatHex(['0x02', permissionId, pad('0x', { size: 16 })]).toLowerCase() as Hex;

/** The id Kernel hands the policy and signer: bytes32(permissionId), left-aligned. */
export const permissionId32 = (permissionId: Hex): Hex => pad(permissionId, { size: 32, dir: 'right' });

/** UTC day number, as the policy counts it (validity window = that day). */
export const utcDay = (unixSeconds: number) => BigInt(Math.floor(unixSeconds / 86_400));

/**
 * Calls (to run as one passkey-signed UserOp) that install auto-reload: the permission, access to `execute`, and a
 * USDC allowance for the escrow (safe: the escrow only pulls inside an `open` the account itself makes, never more
 * than that open's maxTotal, which the policy bounds by maxPerReload and dailyCap).
 */
export async function installAutoReloadCalls(
  client: PublicClient<Transport, Chain>,
  p: {
    account: Address;
    deployed: boolean;
    permissionId: Hex;
    policy: Address;
    signer: Address;
    sessionKey: Address;
    usdc: Address;
    rules: AutoReloadRules;
  },
): Promise<Call[]> {
  const vId = permissionVId(p.permissionId);
  // Kernel: the config nonce must equal currentNonce, bumped first if this id's stored nonce equals it.
  let nonce = 1;
  if (p.deployed) {
    const [current, cfg] = await Promise.all([
      client.readContract({ address: p.account, abi: kernelAdminAbi, functionName: 'currentNonce' }),
      client.readContract({
        address: p.account,
        abi: kernelAdminAbi,
        functionName: 'validationConfig',
        args: [vId],
      }),
    ]);
    nonce = cfg.nonce === current ? current + 1 : current;
  }
  const r = p.rules;
  const policyInit = encodeAbiParameters(
    [
      { type: 'address' },
      { type: 'bytes32' },
      { type: 'uint128' },
      { type: 'uint128' },
      { type: 'uint128' },
      { type: 'uint128' },
      { type: 'uint48' },
    ],
    [r.escrow, r.cardRef, r.floor, r.target, r.maxPerReload, r.dailyCap, r.expiry],
  );
  const permissionData = encodeAbiParameters(
    [{ type: 'bytes[]' }],
    [[concatHex([NO_FLAGS, p.policy, policyInit]), concatHex([SKIP_SIGNATURE, p.signer, p.sessionKey])]],
  );
  return [
    {
      to: p.account,
      data: encodeFunctionData({
        abi: kernelPermissionAbi,
        functionName: 'installValidations',
        args: [[vId], [{ nonce, hook: zeroAddress }], [permissionData], ['0x']],
      }),
    },
    {
      to: p.account,
      data: encodeFunctionData({
        abi: kernelPermissionAbi,
        functionName: 'grantAccess',
        args: [vId, KERNEL_EXECUTE_SELECTOR, true],
      }),
    },
    {
      to: p.usdc,
      data: encodeFunctionData({
        abi: erc20ApproveAbi,
        functionName: 'approve',
        args: [r.escrow, maxUint256],
      }),
    },
  ];
}

/** Calls (passkey-signed) that revoke auto-reload: uninstall the permission (policy and signer state cleared). */
export function revokeAutoReloadCalls(account: Address, permissionId: Hex): Call[] {
  return [
    {
      to: account,
      data: encodeFunctionData({
        abi: kernelAdminAbi,
        functionName: 'uninstallValidation',
        args: [permissionVId(permissionId), encodeAbiParameters([{ type: 'bytes[]' }], [['0x', '0x']]), '0x'],
      }),
    },
  ];
}

/** Kernel `execute` call data for one call (mode 0: single call, revert on failure). */
export const executeSingle = (target: Address, value: bigint, data: Hex): Hex =>
  encodeFunctionData({
    abi: kernelPermissionAbi,
    functionName: 'execute',
    args: [pad('0x', { size: 32 }), encodePacked(['address', 'uint256', 'bytes'], [target, value, data])],
  });

/**
 * `ReloadEscrow.open` call data. `maxTotal` is the most the escrow may pull (amount + cost + fee, normally the quoted
 * total); the policy counts it against maxPerReload and dailyCap.
 */
export const openCalldata = (cardRef: Hex, amount: bigint, maxTotal: bigint, orderRef: Hex): Hex =>
  encodeFunctionData({
    abi: escrowOpenAbi,
    functionName: 'open',
    args: [cardRef, amount, maxTotal, orderRef],
  });

/**
 * A UserOp for `account` signed by the session key under the auto-reload permission, with arbitrary call data
 * (the keeper uses `open`; tests use this to prove everything else is refused). `day` is the declared UTC day.
 */
export async function buildSessionUserOp(
  client: PublicClient<Transport, Chain>,
  p: { account: Address; permissionId: Hex; sessionKey: LocalAccount; callData: Hex; day: bigint },
): Promise<UserOperation<'0.7'>> {
  const key = BigInt(concatHex(['0x00', '0x02', pad(p.permissionId, { size: 20, dir: 'right' }), '0x0000']));
  const [nonce, fees] = await Promise.all([
    client.readContract({
      address: ENTRYPOINT.address,
      abi: entryPoint07Abi,
      functionName: 'getNonce',
      args: [p.account, key],
    }),
    client.estimateFeesPerGas(),
  ]);
  const op: UserOperation<'0.7'> = {
    sender: p.account,
    nonce,
    callData: p.callData,
    callGasLimit: GAS.call,
    verificationGasLimit: GAS.verification,
    preVerificationGas: GAS.preVerification,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    signature: '0x',
  };
  const hash = getUserOperationHash({
    userOperation: op,
    entryPointAddress: ENTRYPOINT.address,
    entryPointVersion: '0.7',
    chainId: client.chain.id,
  });
  const sessionSig = await p.sessionKey.signMessage({ message: { raw: hash } });
  op.signature = concatHex([
    '0x00', // policy #0 (AutoReloadPolicy) signature slot
    numberToHex(32, { size: 8 }),
    numberToHex(p.day, { size: 32 }),
    '0xff', // signer
    sessionSig,
  ]);
  return op;
}
