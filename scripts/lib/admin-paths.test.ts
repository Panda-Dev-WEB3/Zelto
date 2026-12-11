import { expect, test } from 'bun:test';
import { type Abi, parseAbi } from 'viem';
import {
  type AdminPaths,
  type Artifact,
  artifactName,
  type ContractReview,
  checkAdminPaths,
  stateChanging,
} from './admin-paths';

const escrowAbi = parseAbi([
  'function fill(uint256 id, bytes32 ref)',
  'function proposeConfig((uint128 a, uint64 b) c)',
  'function config() view returns (uint256)',
  'function leaf(uint256) pure returns (bytes32)',
]);
const artifacts: Artifact[] = [
  { name: 'Escrow', source: 'src/Escrow.sol', abi: escrowAbi, deployable: true },
  { name: 'IEscrow', source: 'src/interfaces/IEscrow.sol', abi: escrowAbi, deployable: false },
  {
    name: 'MockUSDC',
    source: 'src/test-tokens/MockUSDC.sol',
    abi: parseAbi(['function mint(address,uint256)']),
    deployable: true,
  },
];
const review = {
  access: 'FILLER_ROLE',
  moves: 'to the immutable settlement',
  reason: 'only before the deadline',
};
const good: AdminPaths = {
  contracts: {
    Escrow: {
      deployment: 'reloadEscrow',
      functions: {
        'fill(uint256,bytes32)': review,
        'proposeConfig((uint128,uint64))': {
          access: 'DEFAULT_ADMIN_ROLE',
          moves: 'nothing',
          reason: '48 h delay',
        },
      },
    },
    MockUSDC: {
      deployment: 'usdc',
      testnetOnly: true,
      functions: {
        'mint(address,uint256)': { access: 'anyone', moves: 'nothing of users', reason: 'test token' },
      },
    },
  },
  external: { webAuthnValidator2: 'ZeroDev validator copy' },
};
const deployment = {
  chainId: 1,
  startBlock: 1,
  operator: '0x',
  reloadEscrow: '0x',
  usdc: '0x',
  webAuthnValidator2: '0x',
};

test('state-changing signatures: canonical, no view/pure', () => {
  expect(stateChanging(escrowAbi)).toEqual(['fill(uint256,bytes32)', 'proposeConfig((uint128,uint64))']);
});

test('a complete review passes', () => {
  expect(checkAdminPaths(good, artifacts, deployment)).toEqual([]);
});

test('missing, stale, unreviewed, undeclared and untagged entries fail', () => {
  const bad: AdminPaths = structuredClone(good);
  delete bad.contracts.Escrow?.functions['fill(uint256,bytes32)'];
  (bad.contracts.Escrow as { functions: Record<string, unknown> }).functions['refund(uint256)'] = review;
  (bad.contracts.MockUSDC as { testnetOnly?: boolean }).testnetOnly = false;
  bad.contracts.Gone = { deployment: null, functions: {} };
  bad.external = {};
  const problems = checkAdminPaths(bad, artifacts, { ...deployment, burnRouter: '0x' });
  expect(problems).toEqual(
    expect.arrayContaining([
      'Escrow.fill(uint256,bytes32) is not reviewed in contracts/admin-paths.json',
      'Escrow.refund(uint256) is listed but not in the ABI (removed or renamed?)',
      'MockUSDC: a test token must be marked testnetOnly',
      'Gone is listed but has no deployable artifact in contracts/src',
      'deployment key burnRouter is not covered by contracts/admin-paths.json',
      'deployment key webAuthnValidator2 is not covered by contracts/admin-paths.json',
    ]),
  );
  const blank = structuredClone(good);
  (blank.contracts.Escrow as { functions: Record<string, { reason: string }> }).functions[
    'fill(uint256,bytes32)'
  ] = {
    ...review,
    reason: ' ',
  };
  expect(checkAdminPaths(blank, artifacts, deployment)).toEqual([
    'Escrow.fill(uint256,bytes32): access, moves and reason are all required',
  ]);
});

test('a deployable contract in src that is not listed fails', () => {
  const missing = structuredClone(good);
  delete missing.contracts.MockUSDC;
  expect(checkAdminPaths(missing, artifacts, deployment)).toEqual([
    'MockUSDC (src/test-tokens/MockUSDC.sol) is not in contracts/admin-paths.json',
    'deployment key usdc is not covered by contracts/admin-paths.json',
  ]);
});

test('receive and fallback need a review record', () => {
  const abi: Abi = [
    ...escrowAbi,
    { type: 'receive', stateMutability: 'payable' },
    { type: 'fallback', stateMutability: 'payable' },
  ];
  expect(stateChanging(abi)).toEqual([
    'fallback()',
    'fill(uint256,bytes32)',
    'proposeConfig((uint128,uint64))',
    'receive()',
  ]);
  const withFallback: Artifact[] = [{ name: 'Escrow', source: 'src/Escrow.sol', abi, deployable: true }];
  const paths: AdminPaths = { contracts: { Escrow: good.contracts.Escrow as ContractReview }, external: {} };
  expect(checkAdminPaths(paths, withFallback, { chainId: 1, reloadEscrow: '0x' })).toEqual([
    'Escrow.fallback() is not reviewed in contracts/admin-paths.json',
    'Escrow.receive() is not reviewed in contracts/admin-paths.json',
  ]);
});

test('two deployable contracts with the same name fail', () => {
  const twin: Artifact[] = [
    ...artifacts,
    { name: 'Escrow', source: 'src/other/Escrow.sol', abi: escrowAbi, deployable: true },
  ];
  expect(checkAdminPaths(good, twin, deployment)).toEqual([
    'Escrow is defined in both src/Escrow.sol and src/other/Escrow.sol: contract names must be unique to be reviewed',
  ]);
});

test('versioned artifact file names fail clearly', () => {
  expect(artifactName('Escrow.json')).toEqual({ name: 'Escrow' });
  expect(artifactName('Escrow.0.8.28.json')).toEqual({
    error:
      'Escrow.0.8.28.json: versioned artifact name (compiled with several solc versions); pin one version',
  });
});
