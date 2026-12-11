import { parseAbi } from 'viem';

/**
 * Events emitted by Zelto's contracts, by contract. Hand-written to keep the indexer free of build artefacts;
 * scripts/check-abis.ts compares them with the Foundry artefacts in CI (contracts job), so they cannot drift.
 */
const ACCESS_CONTROL = [
  'event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)',
  'event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)',
  'event RoleAdminChanged(bytes32 indexed role, bytes32 indexed previousAdminRole, bytes32 indexed newAdminRole)',
] as const;

const ESCROW_CONFIG =
  '(uint128 minReload, uint128 perReload, uint128 perAccountDay, uint128 globalDay, uint64 timeout, uint16 feeBps, uint16 costBps, uint128 costFlat)';
const TIERS = '(uint128 tier1, uint128 tier2, uint128 tier3)';

export const ZELTO_EVENTS = {
  reloadEscrow: parseAbi([
    'event ReloadOpened(uint256 indexed id, address indexed account, bytes32 indexed cardRef, uint256 amount, uint256 cost, uint256 fee, uint64 deadline)',
    'event ReloadFilled(uint256 indexed id, bytes32 providerRefHash)',
    'event ReloadRefunded(uint256 indexed id)',
    `event ConfigProposed(${ESCROW_CONFIG} config, uint64 eta)`,
    `event ConfigUpdated(${ESCROW_CONFIG} config)`,
    'event ConfigCancelled()',
    'event Paused(address account)',
    'event Unpaused(address account)',
    ...ACCESS_CONTROL,
  ]),
  feeSplitter: parseAbi([
    'event Distributed(uint256 total, uint256 toCashback, uint256 toTreasury, uint256 toStaking, uint256 toBurn)',
  ]),
  cashbackDistributor: parseAbi([
    'event EpochPosted(uint256 indexed epoch, bytes32 root, uint256 total, uint64 claimableAt)',
    'event EpochVetoed(uint256 indexed epoch)',
    'event Claimed(uint256 indexed epoch, address indexed account, uint256 amount)',
    'event EpochExpired(uint256 indexed epoch, uint256 released)',
    ...ACCESS_CONTROL,
  ]),
  numberRegistry: parseAbi(['event Registered(address indexed account, uint32 indexed number)']),
  zeltStaking: parseAbi([
    'event ZeltSet(address zelt)',
    'event Staked(address indexed account, uint256 added, uint256 amount, uint64 lockedUntil)',
    'event Withdrawn(address indexed account, uint256 amount)',
    `event TiersProposed(${TIERS} tiers, uint64 eta)`,
    `event TiersUpdated(${TIERS} tiers)`,
    'event TiersCancelled()',
    'event PerkFundsForwarded(uint256 amount)',
    ...ACCESS_CONTROL,
  ]),
  burnRouter: parseAbi([
    'event ZeltSet(address zelt)',
    'event AdapterSet(address adapter)',
    'event BoughtAndBurned(uint256 usdcIn, uint256 zeltBurned, bool viaBurnFunction)',
    ...ACCESS_CONTROL,
  ]),
} as const;

export type ZeltoContract = keyof typeof ZELTO_EVENTS;

/**
 * USDC's Transfer, for the deposits projection (M9a screening). USDC is not a Zelto contract: it stays out of
 * ZELTO_EVENTS, which scripts/check-abis.ts compares with Zelto's own artifacts.
 */
export const USDC_EVENTS = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);
/** Everything the indexer decodes: Zelto's contracts plus USDC Transfer. */
export const INDEXED_EVENTS = { ...ZELTO_EVENTS, usdc: USDC_EVENTS } as const;
export type IndexedContract = keyof typeof INDEXED_EVENTS;

/** Foundry artefact name for each indexed contract (used by scripts/check-abis.ts). */
export const ARTIFACT_NAMES: Record<ZeltoContract, string> = {
  reloadEscrow: 'ReloadEscrow',
  feeSplitter: 'FeeSplitter',
  cashbackDistributor: 'CashbackDistributor',
  numberRegistry: 'NumberRegistry',
  zeltStaking: 'ZELTStaking',
  burnRouter: 'BurnRouter',
};
