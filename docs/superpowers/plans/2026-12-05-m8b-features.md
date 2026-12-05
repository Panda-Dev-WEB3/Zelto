# M8b Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Auto-reload settings, pay-a-Zelto-number, monthly statements (CSV + PDF) and a second passkey in the dashboard, end to end.

**Architecture:** Same build -> browser check -> passkey sign -> submit path as M8a. New op kinds in `@zelto/client` `checkOp`; new tRPC routers in `services/api/src/web-*.ts` sharing the M8a helpers exported from `webapp.ts`; one migration; React dialogs and Controls/Payments/Activity panels.

**Tech Stack:** Bun 1.4.2, viem 2.58.8, ZeroDev Kernel v3.3 + WebAuthn validator v0.0.3, tRPC 11, Drizzle + Postgres 17, React 19.3, pdf-lib, Playwright 1.65.2.

Spec: `docs/superpowers/specs/2026-12-05-m8b-features-design.md`.

## Global Constraints

- Public repo: no security reports, private notes or keys committed; `ZELTO_TESTNET_RELAYER_KEY` and `KEEPER_SESSION_SECRET` never printed.
- Never-say list (`docs/spec/overview.md` §9) applies to all UI and statement text (`apps/web/scripts/check.ts`).
- Contract addresses the browser trusts come from `contracts/deployments/*.json` at build time, never from the API.
- Chain time (block timestamp) for contract windows; wall clock only for pending-op expiry.
- Files written with LF line endings; `bun run lint` (biome) and `bun run typecheck` clean.
- Commit locally only when the user says "Push it" (then commit + push).

## File map

| File | Change |
|---|---|
| `scripts/lib/validator2.ts` (new) | Deploy the WebAuthn validator runtime copy via CREATE2 deployer; patch a deployment JSON |
| `packages/chain/src/*` | `ZeltoDeployment.webAuthnValidator2?`, `numberRegistry` already there |
| `packages/client/src/opcheck.ts` | Kinds `autoreload`, `pay`, `passkeyAdd`, `passkeyRemove`; `register` flag; ctx gains contracts + `payee` |
| `packages/client/src/numbers.ts` (new) | `isValidNumber`, `formatNumber`, `resolveNumber(rpcUrl, registry, n)` |
| `packages/db/src/schema.ts` + `drizzle/0007_m8b.sql` | `payments`; `passkeys.validator`, `passkeys.pending` |
| `services/api/src/auth.ts`, `trpc.ts` | `cid` claim in sessions; `ctx.passkey` |
| `services/api/src/webapp.ts` | Export helpers; `buildOp` picks the session passkey's validator, appends `register`; submit hooks per kind; history includes payments; sign-in checks the row's validator |
| `services/api/src/web-autoreload.ts` (new) | `autoreload.get/build/revokeBuild` |
| `services/api/src/web-pay.ts` (new) | `pay.lookup/build` |
| `services/api/src/web-passkeys.ts` (new) | `passkeys.list/addBuild/removeBuild` |
| `services/api/src/statements.ts` (new) | Pure: activity rows -> statement lines, totals, CSV, PDF |
| `services/api/src/web-statements.ts` (new) | `statements.list/get` |
| `packages/account/src/webauthn.ts` | `buildUnsignedUserOp` option `validator` (non-root second passkey) |
| `apps/web/src/dashboard/*` | Rules form, pay dialog, statements list, passkeys panel, number display |
| `apps/web/scripts/build-dashboard.ts` | `ZELTO_CONFIG` gains contracts + `rpcUrl` |
| `scripts/m8b-e2e.ts` (new), `package.json`, `ci.yml` | `test:local:m8b`, `m8b:testnet` |

## Tasks

### Task 1: Validator copy
- [x] `deployValidatorCopy(publicClient, wallet)`: read `getCode(WEBAUTHN_VALIDATOR_V003)`, initcode = a 12-byte copier + runtime (`PUSH2 len DUP1 PUSH1 0x0c PUSH1 0 CODECOPY PUSH1 0 RETURN` = `61LLLL80600c6000396000f3`), send `salt || initcode` to the CREATE2 deployer, return the address (skip if code already there).
- [x] Test on the anvil clone: copy code equals original; a passkey installed on the copy validates a UserOp.

### Task 2: Client checks
- [x] Tests first in `packages/client/src/client.test.ts` for each kind and tamper case listed in the spec.
- [x] Implement in `opcheck.ts`; `numbers.ts` with Luhn identical to `NumberRegistry.luhnCheckDigit`.

### Task 3: Schema + sessions + buildOp
- [x] Migration 0007; `cid` claim; `buildOp` validator choice + `register` append; submit hooks; history payments. Service tests.

### Task 4: Routers
- [x] autoreload, pay, passkeys, statements; service tests per procedure (stub client as in `webapp.test.ts`).

### Task 5: Dashboard
- [x] Dialogs and panels; `dashboard-check.mjs` cases for new model functions; never-say check.

### Task 6: E2E
- [x] `scripts/m8b-e2e.ts` (shares the stack setup with m8a); local in CI, then testnet after `validator2` is deployed and recorded in `contracts/deployments/46630.json`.

### Task 7: Docs
- [x] README, `docs/spec/backend.md` (M8b/M8c rows, API list), `apps/web/README.md`, HANDOFF, memory.
