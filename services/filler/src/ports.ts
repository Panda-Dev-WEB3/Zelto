/**
 * What the filler needs from the outside world, as small interfaces: the escrow on chain and the payer of supplier
 * invoices. Production wires viem + a TRON hot wallet; tests and the sandbox wire fakes / the izipay mock.
 */
import type { Invoice, IzipayClient } from '@zelto/cards';
import { ProviderError } from '@zelto/cards';
import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  parseAbi,
  type Transport,
  type WalletClient,
} from 'viem';

/** Pays a supplier invoice. Errors are ProviderErrors: `not_sent` means certainly unpaid, anything else is unknown. */
export interface InvoicePayer {
  readonly name: string;
  pay(invoice: Invoice): Promise<{ ref: string }>;
}

/** Sandbox payer: confirms the invoice at the izipay mock (stands in for the TRON USDT transfer). */
export const sandboxPayer = (izipay: IzipayClient): InvoicePayer => ({
  name: 'sandbox',
  pay: async (invoice) => {
    const r = await izipay.sandboxConfirm(invoice.paymentId);
    if (r.status !== 'paid') throw new ProviderError('unknown', `sandbox payment ${r.status}`);
    return { ref: `sandbox:${invoice.paymentId}` };
  },
});

export interface EscrowWriter {
  /** Sends fill(id, providerRefHash) and waits for it to be mined. Returns the transaction hash. */
  fill(orderId: bigint, providerRefHash: Hex): Promise<Hex>;
  /** Sends refund(id) (anyone may) and waits. Returns the transaction hash. */
  refund(orderId: bigint): Promise<Hex>;
}

const escrowAbi = parseAbi([
  'function fill(uint256 id, bytes32 providerRefHash)',
  'function refund(uint256 id)',
]);

export function viemEscrow(
  publicClient: PublicClient<Transport, Chain>,
  wallet: WalletClient<Transport, Chain, Account>,
  escrow: Address,
): EscrowWriter {
  const send = async (functionName: 'fill' | 'refund', args: readonly unknown[]) => {
    const { request } = await publicClient.simulateContract({
      account: wallet.account,
      address: escrow,
      abi: escrowAbi,
      functionName,
      args: args as never,
    });
    const hash = await wallet.writeContract(request);
    const receipt = await publicClient.waitForTransactionReceipt({ hash, pollingInterval: 100 });
    if (receipt.status !== 'success') throw new Error(`${functionName} reverted: ${hash}`);
    return hash;
  };
  return {
    fill: (orderId, providerRefHash) => send('fill', [orderId, providerRefHash]),
    refund: (orderId) => send('refund', [orderId]),
  };
}
