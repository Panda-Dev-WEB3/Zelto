import { type Address, encodeAbiParameters, type Hex, keccak256 } from 'viem';

export * from './izipay';
export * from './pricing';
export * from './webhooks';

/** On-chain card reference (backend spec §3.2): keccak256(cardId, account, salt). The card id never goes on chain. */
export const cardRefOf = (providerCardId: string, account: Address, salt: Hex): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: 'string' }, { type: 'address' }, { type: 'bytes32' }],
      [providerCardId, account, salt],
    ),
  );
