# M1b Google/Apple Second Signer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Zelto passkey account gains a second, fully equal ECDSA key (the future MetaMask Embedded Wallets key). That key can send USDC on its own and can replace a lost passkey.

**Architecture:** The passkey stays Kernel's root validator. The second key is ZeroDev's ECDSA validator, installed through one passkey-signed UserOp that calls the account's own `installModule`, which also grants the `execute` selector. Recovery is one ECDSA-signed UserOp that batches four self-calls:
1. Make ECDSA the root.
2. Uninstall the old passkey.
3. Install the new passkey with `installModule`.
4. Make the new passkey the root again.

The batch has to go through `installModule` because calling `changeRootValidator` on a previously used validator id reverts with `InvalidNonce`: `ValidationManager._installValidation` bumps `currentNonce` when the stored nonce equals it. In tests, a local random key stands in for the MetaMask key. The MetaMask SDK comes in M8.

**Tech Stack:** Bun, TypeScript, viem 2.58.8, @zerodev/sdk 5.5.12, @zerodev/ecdsa-validator 5.4.9 (new), @zerodev/passkey-validator 5.6.1, anvil (local code clone of 46630).

## Global Constraints

- Kernel v3.3 on EntryPoint v0.7. Passkey validator `0x7ab16Ff354AcB328452F1D445b3Ddee9a91e9e69` stays root.
- ECDSA validator `0x845ADb2C711129d4f3966735eD98a9F09fC4cE57` (ZeroDev, Kernel ≥ 0.3.1).
- Fully equal: no guard hook (hook `address(0)`, stored by Kernel as `address(1)`).
- Zelto never holds a key and never runs a login verifier for the signer.
- Dependency versions pinned exactly, no `^`. bunfig `minimumReleaseAge` = 3 days stays.
- The repo is public: test keys live only in git-ignored `private/`, and the `.env` relayer key is never printed.
- Do not reformat `docs/spec/*.md`. Markdown stays excluded from Biome.
- Copy rules from the spec's "never say" list still apply. Don't imply a MetaMask partnership.

## File map

| File | Responsibility |
|---|---|
| `packages/chain/src/addresses.ts` | add `ECDSA_VALIDATOR` to `INFRA` + `INFRA_STATUS` |
| `packages/account/src/kernelAdmin.ts` (new) | pure encoders: validation ids, `installModule` call, root-replacement batch, Kernel admin ABI |
| `packages/account/src/kernelAdmin.test.ts` (new) | unit tests for those encoders |
| `packages/account/src/account.ts` | `createPasskeyAccount(..., address?)`, `toZeltoPasskeyValidator`, `toZeltoEcdsaValidator`, `createEcdsaSignerAccount` |
| `packages/account/src/bundler.ts` | optional `callGasLimit` override in `buildUserOp` / `sendCalls` |
| `scripts/lib/e2e-env.ts` (new) | shared local clone / testnet setup, relayer, infra checks, MockUSDC, balance helpers |
| `scripts/m1-e2e.ts` | slimmed to use `e2e-env` (behaviour unchanged) |
| `scripts/m1b-e2e.ts` (new) | M1b end to end |
| `package.json`, `.github/workflows/ci.yml`, `README.md` | scripts, CI step, docs |

---

### Task 1: Kernel admin encoders + ECDSA infra entry

**Files:**
- Modify: `packages/chain/src/addresses.ts`
- Create: `packages/account/src/kernelAdmin.ts`, `packages/account/src/kernelAdmin.test.ts`
- Modify: `packages/account/src/index.ts`

**Interfaces:**
- Produces: `INFRA.ECDSA_VALIDATOR`
- Produces constants: `KERNEL_EXECUTE_SELECTOR: Hex`, `MODULE_TYPE_VALIDATOR = 1n`, `kernelAdminAbi`
- Produces: `validatorId(validator: Address): Hex` (21 bytes)
- Produces: `installValidatorCall(account: Address, validator: Address, validatorData: Hex): Call`
- Produces: `replaceRootValidatorCalls(account: Address, p: { root: Address; interim: Address; newRootData: Hex }): Call[]`

- [ ] **Step 1: add the infra entry.** In `INFRA`, after `P256_VERIFIER_FALLBACK`:

```ts
  /** ZeroDev ECDSA validator for Kernel >= 0.3.1: the Google/Apple (MetaMask Embedded Wallets) second signer. */
  ECDSA_VALIDATOR: '0x845ADb2C711129d4f3966735eD98a9F09fC4cE57',
```
Then add `ECDSA_VALIDATOR: true` under the 46630 `INFRA_STATUS` entry, and set `checked: '2026-12-04'`.

- [ ] **Step 2: write the failing tests** `packages/account/src/kernelAdmin.test.ts`:

```ts
import { describe, expect, test } from 'bun:test';
import { decodeAbiParameters, decodeFunctionData, parseAbiParameters, size, slice, zeroAddress } from 'viem';
import {
  installValidatorCall,
  KERNEL_EXECUTE_SELECTOR,
  kernelAdminAbi,
  replaceRootValidatorCalls,
  validatorId,
} from './kernelAdmin';

const ACCOUNT = '0x1111111111111111111111111111111111111111';
const PASSKEY = '0x7ab16Ff354AcB328452F1D445b3Ddee9a91e9e69';
const ECDSA = '0x845ADb2C711129d4f3966735eD98a9F09fC4cE57';

describe('kernelAdmin', () => {
  test('execute selector is Kernel v3 execute(bytes32,bytes)', () => {
    expect(KERNEL_EXECUTE_SELECTOR).toBe('0xe9ae5c53');
  });

  test('validatorId is 0x01 followed by the validator address (21 bytes)', () => {
    const id = validatorId(ECDSA);
    expect(size(id)).toBe(21);
    expect(slice(id, 0, 1)).toBe('0x01');
    expect(slice(id, 1).toLowerCase()).toBe(ECDSA.toLowerCase());
  });

  test('installValidatorCall: self-call to installModule(1, validator, hook0 ++ abi(data, 0x, execute))', () => {
    const call = installValidatorCall(ACCOUNT, ECDSA, '0xabcdef');
    expect(call.to).toBe(ACCOUNT);
    const { functionName, args } = decodeFunctionData({ abi: kernelAdminAbi, data: call.data! });
    expect(functionName).toBe('installModule');
    const [moduleType, module, initData] = args as readonly [bigint, string, `0x${string}`];
    expect(moduleType).toBe(1n);
    expect(module).toBe(ECDSA);
    expect(slice(initData, 0, 20)).toBe(zeroAddress);
    const [validatorData, hookData, selectorData] = decodeAbiParameters(
      parseAbiParameters('bytes, bytes, bytes'),
      slice(initData, 20),
    );
    expect(validatorData).toBe('0xabcdef');
    expect(hookData).toBe('0x');
    expect(selectorData).toBe(KERNEL_EXECUTE_SELECTOR);
  });

  test('replaceRootValidatorCalls: interim root, uninstall, reinstall, restore root, in that order', () => {
    const calls = replaceRootValidatorCalls(ACCOUNT, { root: PASSKEY, interim: ECDSA, newRootData: '0x1234' });
    expect(calls.every((c) => c.to === ACCOUNT)).toBe(true);
    const decoded = calls.map((c) => decodeFunctionData({ abi: kernelAdminAbi, data: c.data! }));
    expect(decoded.map((d) => d.functionName)).toEqual([
      'changeRootValidator',
      'uninstallValidation',
      'installModule',
      'changeRootValidator',
    ]);
    expect(decoded[0]!.args![0]).toBe(validatorId(ECDSA));
    expect(decoded[1]!.args![0]).toBe(validatorId(PASSKEY));
    expect(decoded[2]!.args![1]).toBe(PASSKEY);
    expect(decoded[3]!.args![0]).toBe(validatorId(PASSKEY));
  });
});
```

- [ ] **Step 3: run** `bun test packages/account/src/kernelAdmin.test.ts`. Expected: FAIL, cannot find module `./kernelAdmin`.

- [ ] **Step 4: implement** `packages/account/src/kernelAdmin.ts`:

```ts
import {
  type Address,
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  type Hex,
  parseAbi,
  parseAbiParameters,
  toFunctionSelector,
  zeroAddress,
} from 'viem';
import type { Call } from './bundler';

/** Kernel v3 `execute(bytes32 mode, bytes executionCalldata)`: the selector a non-root validator must be granted. */
export const KERNEL_EXECUTE_SELECTOR = toFunctionSelector('execute(bytes32,bytes)');
export const MODULE_TYPE_VALIDATOR = 1n;
const VALIDATION_TYPE_VALIDATOR: Hex = '0x01';

/** The Kernel v3.3 functions Zelto uses to manage validators (ValidationId = bytes21, IHook = address). */
export const kernelAdminAbi = parseAbi([
  'function installModule(uint256 moduleType, address module, bytes initData)',
  'function uninstallValidation(bytes21 vId, bytes deinitData, bytes hookDeinitData)',
  'function changeRootValidator(bytes21 rootValidator, address hook, bytes validatorData, bytes hookData)',
  'function rootValidator() view returns (bytes21)',
  'function currentNonce() view returns (uint32)',
  'function validationConfig(bytes21 vId) view returns ((uint32 nonce, address hook))',
  'function isAllowedSelector(bytes21 vId, bytes4 selector) view returns (bool)',
]);

/** Kernel ValidationId for a plain validator module: type byte 0x01 followed by the module address. */
export const validatorId = (validator: Address): Hex => concatHex([VALIDATION_TYPE_VALIDATOR, validator]);

/**
 * Self-call that installs `validator` with no hook and grants it `execute`, so it can sign any UserOp.
 * installModule picks the right Kernel nonce itself (installValidations would need it passed in).
 */
export function installValidatorCall(account: Address, validator: Address, validatorData: Hex): Call {
  const initData = concatHex([
    zeroAddress, // hook: none (Kernel stores address(1))
    encodeAbiParameters(parseAbiParameters('bytes validatorData, bytes hookData, bytes selectorData'), [
      validatorData,
      '0x',
      KERNEL_EXECUTE_SELECTOR,
    ]),
  ]);
  return {
    to: account,
    data: encodeFunctionData({
      abi: kernelAdminAbi,
      functionName: 'installModule',
      args: [MODULE_TYPE_VALIDATOR, validator, initData],
    }),
  };
}

/**
 * Replaces the root validator's key (e.g. a lost passkey) in one batch signed by another installed validator.
 * The root cannot be uninstalled, so `interim` (already installed) becomes root first. The old root is
 * uninstalled, then reinstalled with `newRootData` through installModule. Going through changeRootValidator's
 * own install path would revert with InvalidNonce on a previously used validator id. Finally the root moves back.
 */
export function replaceRootValidatorCalls(
  account: Address,
  p: { root: Address; interim: Address; newRootData: Hex },
): Call[] {
  const changeRoot = (v: Address): Call => ({
    to: account,
    data: encodeFunctionData({
      abi: kernelAdminAbi,
      functionName: 'changeRootValidator',
      args: [validatorId(v), zeroAddress, '0x', '0x'],
    }),
  });
  return [
    changeRoot(p.interim),
    {
      to: account,
      data: encodeFunctionData({
        abi: kernelAdminAbi,
        functionName: 'uninstallValidation',
        args: [validatorId(p.root), '0x', '0x'],
      }),
    },
    installValidatorCall(account, p.root, p.newRootData),
    changeRoot(p.root),
  ];
}
```
Add `export * from './kernelAdmin';` to `packages/account/src/index.ts`.

- [ ] **Step 5: run** `bun test packages` and `bun run typecheck`. Expected: all pass (the 9 existing tests plus 4 new ones).

- [ ] **Step 6: commit** `git add packages && git commit -m "M1b: Kernel admin encoders and ECDSA validator infra entry"`

---

### Task 2: ECDSA signer account, address override and gas override

**Files:**
- Modify: `packages/account/package.json` (add `"@zerodev/ecdsa-validator": "5.4.9"`), `packages/account/src/account.ts`, `packages/account/src/bundler.ts`

**Interfaces:**
- Produces: `toZeltoPasskeyValidator(client, webAuthnKey)`, with `.address` and `.getEnableData()`
- Produces: `createPasskeyAccount(client, webAuthnKey, index = 0n, address?: Address)`
- Produces: `toZeltoEcdsaValidator(client, signer: LocalAccount)`, with `.address` and `.getEnableData()`
- Produces: `createEcdsaSignerAccount(client, signer: LocalAccount, address: Address)`
- Produces: `buildUserOp(publicClient, account, calls, opts?: { callGasLimit?: bigint })`
- Produces: `sendCalls(publicClient, bundler, account, calls, opts?: { callGasLimit?: bigint })`

- [ ] **Step 1: install** `bun add @zerodev/ecdsa-validator@5.4.9 --exact --cwd packages/account`. Check that `package.json` has no `^`, and that `bun.lock` changed.

- [ ] **Step 2: check the SDK signature.** Open `node_modules/.bun/@zerodev+ecdsa-validator@5.4.9*/node_modules/@zerodev/ecdsa-validator/_types/toECDSAValidatorPlugin.d.ts`. Confirm that `signerToEcdsaValidator(client, { signer, entryPoint, kernelVersion, validatorAddress? })` exists. If the option name differs, use the one in the `.d.ts`.

- [ ] **Step 3: implement in** `account.ts`:

```ts
import { signerToEcdsaValidator } from '@zerodev/ecdsa-validator';
import type { Address, Chain, LocalAccount, PublicClient, Transport } from 'viem';

const KERNEL_ADDRESSES = {
  factoryAddress: INFRA.KERNEL_V3_3_FACTORY,
  metaFactoryAddress: INFRA.KERNEL_META_FACTORY,
  accountImplementationAddress: INFRA.KERNEL_V3_3_IMPL,
} as const;

export const toZeltoPasskeyValidator = (client: PublicClient<Transport, Chain>, webAuthnKey: WebAuthnKey) =>
  toPasskeyValidator(client, {
    webAuthnKey,
    entryPoint: ENTRYPOINT,
    kernelVersion: KERNEL_VERSION,
    validatorContractVersion: PasskeyValidatorContractVersion.V0_0_3_PATCHED,
    validatorAddress: INFRA.WEBAUTHN_VALIDATOR_V003,
  });

/** `address` targets an existing account, e.g. after its passkey was replaced (the counterfactual address
 *  derived from the new key would differ). */
export async function createPasskeyAccount(
  client: PublicClient<Transport, Chain>,
  webAuthnKey: WebAuthnKey,
  index = 0n,
  address?: Address,
) {
  return createKernelAccount(client, {
    entryPoint: ENTRYPOINT,
    kernelVersion: KERNEL_VERSION,
    plugins: { sudo: await toZeltoPasskeyValidator(client, webAuthnKey) },
    index,
    ...(address ? { address } : {}),
    ...KERNEL_ADDRESSES,
  });
}

export const toZeltoEcdsaValidator = (client: PublicClient<Transport, Chain>, signer: LocalAccount) =>
  signerToEcdsaValidator(client, {
    signer,
    entryPoint: ENTRYPOINT,
    kernelVersion: KERNEL_VERSION,
    validatorAddress: INFRA.ECDSA_VALIDATOR,
  });

/**
 * The same Zelto account, signing with the Google/Apple (ECDSA) key as a non-root validator. The validator must
 * already be installed (installValidatorCall, signed by the passkey); otherwise the SDK falls into enable mode
 * and fails for lack of a sudo signer, which is the intended outcome.
 */
export async function createEcdsaSignerAccount(
  client: PublicClient<Transport, Chain>,
  signer: LocalAccount,
  address: Address,
) {
  return createKernelAccount(client, {
    entryPoint: ENTRYPOINT,
    kernelVersion: KERNEL_VERSION,
    plugins: { regular: await toZeltoEcdsaValidator(client, signer) },
    address,
    ...KERNEL_ADDRESSES,
  });
}
```
Also update the doc comment on `createPasskeyAccount`: recovery is now "second passkey, Google/Apple signer, optional guardian Safe".

- [ ] **Step 4: gas override in** `bundler.ts`. Give `buildUserOp` a 4th parameter `opts: { callGasLimit?: bigint } = {}` and use `callGasLimit: opts.callGasLimit ?? GAS.call`. Give `sendCalls` a 5th parameter `opts: { callGasLimit?: bigint } = {}` and pass it through.

- [ ] **Step 5: run** `bun run typecheck && bun run lint && bun test packages && bun run test:local`. Expected: all green. M1 is unchanged, because the default arguments keep the old behaviour.

- [ ] **Step 6: commit** `git add packages bun.lock && git commit -m "M1b: ECDSA signer account, passkey address override, call gas override"`

---

### Task 3: shared e2e environment

**Files:**
- Create: `scripts/lib/e2e-env.ts`
- Modify: `scripts/m1-e2e.ts`

**Interfaces:**
- Produces: `setupE2e(name: string, requiredInfra: InfraName[]): Promise<E2eEnv>`
- `E2eEnv` fields:
  - `mode: 'local' | 'testnet'`, `chain`, `publicClient`, `relayer`, `bundler: SelfBundler`
  - `usdc: Address`, `rip7212: boolean`, `forceFallback: boolean`
  - `balanceOf(a: Address): Promise<bigint>`, `mint(to: Address, amount: bigint): Promise<void>`
  - `log(...a: unknown[]): void`, `close(): void`
- Produces: `ROOT: string`, `writePrivate(file: string, data: unknown): void`

- [ ] **Step 1: move code.** Move these from `m1-e2e.ts` into `e2e-env.ts`, unchanged:
  - `rpcCall`, `startLocalClone`, `mockUsdcInitCode`
  - relayer selection (local random key + `anvil_setBalance`, or testnet `.env`)
  - the relayer balance check, `requireInfra(requiredInfra)` + `probeRip7212`
  - the MockUSDC `deployCreate2`, the `balanceOf` reader, and `mint` (the `writeContract` + `waitForTransactionReceipt` from step 4 of m1)

`setupE2e` reads the mode from `process.argv` (`--testnet`), logs with the prefix `[${name}]`, and returns `close()`, which kills anvil. `writePrivate(file, data)` does mkdir of `private/` plus a JSON write.

- [ ] **Step 2: slim `m1-e2e.ts`.** Have it call `const env = await setupE2e('m1', [...the seven current names])`, keep steps 3–6 and the summary, and wrap them in `try { … } finally { env.close() }`.

- [ ] **Step 3: run** `bun run test:local` and `ZELTO_P256_FALLBACK=1 bun run test:local`. Expected: both end with `[m1] M1 passed`, with the same steps logged as before.

- [ ] **Step 4: run** `bun run typecheck && bun run lint`.

- [ ] **Step 5: commit** `git add scripts && git commit -m "Extract shared e2e environment from the M1 script"`

---

### Task 4: M1b end to end, wired into CI

**Files:**
- Create: `scripts/m1b-e2e.ts`
- Modify: `package.json` (scripts `test:local:m1b`, `m1b:testnet`), `.github/workflows/ci.yml`, `README.md`, `docs/superpowers/specs/2026-12-04-google-apple-second-signer-design.md` (status line)

**Interfaces:**
- Consumes: everything from Tasks 1–3.

The script always uses a fresh passkey, a fresh second key and a fresh account. Recovery changes the account's keys, so persisted M1 state is never reused. In testnet mode the keys and results go to `private/testnet-m1b-last-run.json`.

- [ ] **Step 1: write** `scripts/m1b-e2e.ts`:

```ts
/**
 * M1b end to end: the Google/Apple second signer (an ECDSA key standing in for MetaMask Embedded Wallets).
 *   bun run test:local:m1b    local anvil clone of 46630 (CI)
 *   bun run m1b:testnet       real Robinhood testnet; fresh account each run; results in private/
 */
import {
  createEcdsaSignerAccount,
  createPasskeyAccount,
  installValidatorCall,
  KERNEL_EXECUTE_SELECTOR,
  kernelAdminAbi,
  newSoftPasskey,
  replaceRootValidatorCalls,
  sendCalls,
  buildUserOp,
  toSoftWebAuthnKey,
  toZeltoEcdsaValidator,
  toZeltoPasskeyValidator,
  validatorId,
  type SmartAccountLike,
} from '@zelto/account';
import { INFRA } from '@zelto/chain';
import { type Address, encodeFunctionData, erc20Abi, parseUnits } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { getUserOperationHash } from 'viem/account-abstraction';
import { setupE2e, writePrivate } from './lib/e2e-env';
import { ENTRYPOINT } from '@zelto/account';

const env = await setupE2e('m1b', [
  'ENTRYPOINT_V07', 'KERNEL_V3_3_IMPL', 'KERNEL_V3_3_FACTORY', 'KERNEL_META_FACTORY',
  'WEBAUTHN_VALIDATOR_V003', 'P256_VERIFIER_FALLBACK', 'ECDSA_VALIDATOR', 'CREATE2_DEPLOYER',
]);
const { publicClient, bundler, usdc, log } = env;
const usePrecompiled = () => env.rip7212 && !env.forceFallback;

const transfer = (to: Address, amount: string) => ({
  to: usdc,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, parseUnits(amount, 6)] }),
});

/** Sends `amount` tUSDC from `account` to the relayer and checks both balances moved by exactly that much. */
async function sendAndCheck(label: string, account: SmartAccountLike, amount: string) {
  const to = env.relayer.account.address;
  const value = parseUnits(amount, 6);
  const [a0, r0] = await Promise.all([env.balanceOf(account.address), env.balanceOf(to)]);
  const res = await sendCalls(publicClient, bundler, account, [transfer(to, amount)]);
  const [a1, r1] = await Promise.all([env.balanceOf(account.address), env.balanceOf(to)]);
  if (a0 - a1 !== value || r1 - r0 !== value) throw new Error(`${label}: balance mismatch`);
  log(`${label}: sent ${amount} tUSDC (${res.txHash})`);
  return res;
}

/** Expects a UserOp to be rejected at validation with AA24 (bad signature). */
async function expectAA24(label: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('AA24')) return log(`${label}: rejected with AA24 as expected`);
    throw new Error(`${label}: expected AA24, got: ${msg.slice(0, 300)}`);
  }
  throw new Error(`${label}: UserOp was accepted but should have been rejected`);
}

try {
  // 1. passkey account, deployed by its first send
  const passkeyA = newSoftPasskey();
  const keyA = toSoftWebAuthnKey(passkeyA, usePrecompiled);
  const account = await createPasskeyAccount(publicClient, keyA);
  await env.mint(account.address, parseUnits('100', 6));
  await sendAndCheck('passkey A deploys + sends', account, '1');

  // 2. passkey installs the second signer (stand-in for the MetaMask Embedded Wallets key)
  const secondKey = generatePrivateKey();
  const signer = privateKeyToAccount(secondKey);
  const ecdsa = await toZeltoEcdsaValidator(publicClient, signer);
  await sendCalls(publicClient, bundler, account, [
    installValidatorCall(account.address, INFRA.ECDSA_VALIDATOR, await ecdsa.getEnableData()),
  ]);
  const allowed = await publicClient.readContract({
    address: account.address, abi: kernelAdminAbi, functionName: 'isAllowedSelector',
    args: [validatorId(INFRA.ECDSA_VALIDATOR), KERNEL_EXECUTE_SELECTOR],
  });
  if (!allowed) throw new Error('ECDSA validator was not granted execute');
  log(`second signer ${signer.address} installed`);

  // 3. second signer alone sends USDC
  const ecdsaAccount = await createEcdsaSignerAccount(publicClient, signer, account.address);
  if (ecdsaAccount.address !== account.address) throw new Error('ECDSA account resolved to another address');
  await sendAndCheck('second signer sends', ecdsaAccount, '2');

  // 4. ERC-1271: the second signer can sign for the account
  const message = 'zelto m1b';
  const sig = await ecdsaAccount.signMessage({ message });
  if (!(await publicClient.verifyMessage({ address: account.address, message, signature: sig })))
    throw new Error('ERC-1271 signature from the second signer did not verify');
  log('ERC-1271 signature from the second signer verifies');

  // 5. a key that was never installed is rejected
  const stranger = privateKeyToAccount(generatePrivateKey());
  await expectAA24('unknown key', async () => {
    const op = await buildUserOp(publicClient, ecdsaAccount, [transfer(stranger.address, '1')]);
    const hash = getUserOperationHash({
      userOperation: op, entryPointAddress: ENTRYPOINT.address, entryPointVersion: '0.7',
      chainId: publicClient.chain.id,
    });
    op.signature = await stranger.signMessage({ message: { raw: hash } });
    return bundler.send(op);
  });

  // 6. recovery: passkey A is "lost"; the second signer installs passkey B as the new root key
  const passkeyB = newSoftPasskey();
  const keyB = toSoftWebAuthnKey(passkeyB, usePrecompiled);
  const validatorB = await toZeltoPasskeyValidator(publicClient, keyB);
  await sendCalls(
    publicClient, bundler, ecdsaAccount,
    replaceRootValidatorCalls(account.address, {
      root: INFRA.WEBAUTHN_VALIDATOR_V003,
      interim: INFRA.ECDSA_VALIDATOR,
      newRootData: await validatorB.getEnableData(),
    }),
    { callGasLimit: 1_000_000n },
  );
  const root = await publicClient.readContract({
    address: account.address, abi: kernelAdminAbi, functionName: 'rootValidator',
  });
  if (root.toLowerCase() !== validatorId(INFRA.WEBAUTHN_VALIDATOR_V003).toLowerCase())
    throw new Error(`root validator after recovery is ${root}`);
  log('recovery: passkey B installed as root by the second signer');

  // 7. passkey B sends from the same address; passkey A no longer works; second signer still works
  const accountB = await createPasskeyAccount(publicClient, keyB, 0n, account.address);
  await sendAndCheck('passkey B sends', accountB, '3');
  const accountA = await createPasskeyAccount(publicClient, keyA, 0n, account.address);
  await expectAA24('old passkey A', () => sendCalls(publicClient, bundler, accountA, [transfer(account.address, '1')]));
  await sendAndCheck('second signer still sends', ecdsaAccount, '1');

  const summary = {
    mode: env.mode, chainId: publicClient.chain.id, at: new Date().toISOString(),
    usePrecompiled: usePrecompiled(), account: account.address, secondSigner: signer.address,
    accountBalance: (await env.balanceOf(account.address)).toString(),
  };
  log('M1b passed');
  console.log(JSON.stringify(summary, null, 2));
  if (env.mode === 'testnet')
    writePrivate('testnet-m1b-last-run.json', { ...summary, passkeyA, passkeyB, secondKey });
} catch (e) {
  console.error('[m1b] FAILED:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  env.close();
}
```

- [ ] **Step 2: scripts.** Add to `package.json`: `"test:local:m1b": "bun run scripts/m1b-e2e.ts --local"` and `"m1b:testnet": "bun run scripts/m1b-e2e.ts --testnet"`.

- [ ] **Step 3: run** `bun run test:local:m1b`. Expected: `[m1b] M1b passed`. If the recovery batch reverts, decode `revertReason` against `kernelAdminAbi` plus Kernel's errors (`InvalidNonce()`, `RootValidatorCannotBeRemoved()`), fix the call order or encoding in `kernelAdmin.ts`, and re-run the Task 1 unit tests. If `buildUserOp` with the ECDSA account throws "enable" or "sudo" errors, the SDK did not detect the install: check `ecdsa.isEnabled(account, '0xe9ae5c53')` and the validator's `isInitialized(account)`.

- [ ] **Step 4: run with the fallback** `ZELTO_P256_FALLBACK=1 bun run test:local:m1b`. Expected: passes.

- [ ] **Step 5: CI.** In `.github/workflows/ci.yml` job `e2e-local`, after the two M1 runs, add:

```yaml
      - name: M1b second signer (local clone of 46630)
        run: bun run test:local:m1b
```

- [ ] **Step 6: docs.**
  - In the README's Running section, add `bun run test:local:m1b` and `bun run m1b:testnet`.
  - In the design doc, change the status line to "Account side implemented (M1b); MetaMask SDK and UI in M8."

- [ ] **Step 7: full check** `bun run typecheck && bun run lint && bun test packages && (cd contracts && forge test)`.

- [ ] **Step 8: commit and push** `git add -A ':!private' && git commit -m "M1b: Google/Apple second signer: install, equal-key sends, recovery, CI" && git push`. Then watch the CI run with `gh run watch`.

---

## Not in M1b

- The MetaMask Embedded Wallets SDK, login UI, and the copy warning about Google/Apple takeover (M8).
- The ECDSA validator on Elysium 99901 (launch gate).
- Removing the second signer from settings (add with M8, using `uninstallValidation(validatorId(ECDSA))` signed by either key).
