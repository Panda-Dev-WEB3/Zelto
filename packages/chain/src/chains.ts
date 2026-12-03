import { type Chain, defineChain } from 'viem';

/** Elysium mainnet: Kinetiq's L2 for Hyperliquid. Production chain. Gas is paid in HYPE. */
export const ELYSIUM_CHAIN_ID = 99901;

/**
 * Robinhood Chain testnet: Zelto's testnet. Elysium's own testnet (99801) is too unreliable to build on,
 * so every testnet milestone runs here. Gas is paid in ETH.
 */
export const ROBINHOOD_TESTNET_CHAIN_ID = 46630;

export const ROBINHOOD_TESTNET_RPC = 'https://rpc.testnet.chain.robinhood.com';

export const elysium = defineChain({
  id: ELYSIUM_CHAIN_ID,
  name: 'Elysium',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  // No public RPC is pinned here yet: production RPCs come from ELYSIUM_RPC_URL.
  rpcUrls: { default: { http: [] } },
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
});

export const robinhoodTestnet = defineChain({
  id: ROBINHOOD_TESTNET_CHAIN_ID,
  name: 'Robinhood Chain Testnet',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [ROBINHOOD_TESTNET_RPC] } },
  blockExplorers: {
    default: {
      name: 'Robinhood Chain Testnet Explorer',
      url: 'https://explorer.testnet.chain.robinhood.com',
    },
  },
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
  testnet: true,
});

/** The same chain definition pointed at another RPC (an anvil fork keeps the forked chain id). */
export const withRpc = (chain: Chain, rpcUrl: string): Chain =>
  defineChain({ ...chain, rpcUrls: { default: { http: [rpcUrl] } } });

export const chainById = (id: number): Chain => {
  if (id === ELYSIUM_CHAIN_ID) return elysium;
  if (id === ROBINHOOD_TESTNET_CHAIN_ID) return robinhoodTestnet;
  throw new Error(`Unsupported chain id ${id}`);
};
