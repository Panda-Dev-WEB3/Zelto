import {
  type Account,
  type Address,
  type Chain,
  concatHex,
  getContractAddress,
  type Hex,
  keccak256,
  type PublicClient,
  stringToHex,
  type Transport,
  type WalletClient,
} from 'viem';
import { INFRA } from './addresses';

/** Salt for a named Zelto deployment, e.g. `zeltoSalt('MockUSDC.v1')`. */
export const zeltoSalt = (name: string): Hex => keccak256(stringToHex(`zelto.${name}`));

export const create2Address = (salt: Hex, initCode: Hex): Address =>
  getContractAddress({ opcode: 'CREATE2', from: INFRA.CREATE2_DEPLOYER, salt, bytecode: initCode });

/**
 * Deploys `initCode` through the Arachnid CREATE2 proxy, so the address is the same on every chain.
 * Idempotent: returns the existing address if code is already there.
 */
export async function deployCreate2(
  publicClient: PublicClient<Transport, Chain>,
  wallet: WalletClient<Transport, Chain, Account>,
  salt: Hex,
  initCode: Hex,
): Promise<{ address: Address; deployed: boolean; txHash?: Hex }> {
  const address = create2Address(salt, initCode);
  const code = await publicClient.getCode({ address });
  if (code && code !== '0x') return { address, deployed: false };
  const txHash = await wallet.sendTransaction({
    to: INFRA.CREATE2_DEPLOYER,
    data: concatHex([salt, initCode]),
  });
  const r = await publicClient.waitForTransactionReceipt({ hash: txHash });
  const after = await publicClient.getCode({ address });
  if (r.status !== 'success' || !after || after === '0x') throw new Error(`CREATE2 deploy failed: ${txHash}`);
  return { address, deployed: true, txHash };
}
