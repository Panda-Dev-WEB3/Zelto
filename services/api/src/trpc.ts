import { initTRPC, TRPCError } from '@trpc/server';
import type { Bundler } from '@zelto/account';
import type { IzipayClient } from '@zelto/cards';
import type { ZeltoDeployment } from '@zelto/chain';
import type { InvoicePayer } from '@zelto/filler';
import type { Address, Chain, PublicClient, Transport } from 'viem';
import type { AuthConfig } from './auth';
import { countryOf, type RiskServices, touchSeen } from './risk';

/** What the web-app procedures need beyond auth: the chain, the bundler, the card supplier. */
export type ApiServices = {
  publicClient: PublicClient<Transport, Chain>;
  bundler: Bundler;
  deployment: ZeltoDeployment;
  /** RIP-7212 present on this chain (the validator then verifies P-256 through the precompile). */
  usePrecompiled: boolean;
  /** WebAuthn relying party: rpId and the exact origins allowed in clientDataJSON. */
  webauthn: { rpId: string; origins: readonly string[] };
  izipay: IzipayClient;
  payer: InvoicePayer;
  /** izipay needs a cardholder email: cards get `<account id>@<domain>`. */
  cardEmailDomain: string;
  /** Enables the test-USDC faucet. */
  testnet: boolean;
  /** The keeper's session-key secret (>= 32 bytes): auto-reload installs need the derived session key address. */
  keeperSecret?: Uint8Array;
  /** Public testnet guard: below `minWei` on the relayer that pays gas, new operations are refused. */
  relayerFloor?: { address: Address; minWei: bigint };
  /** Region check (M9a): IP -> country and the blocked countries. Without it every IP is allowed. */
  risk?: RiskServices;
};

export type Context = {
  auth: AuthConfig;
  account: Address | null;
  /** Credential id of the passkey the session signed in with (null: SIWE session or none). */
  passkey?: string | null;
  svc?: ApiServices;
  /** Client IP (nginx X-Real-IP, only when the app trusts its proxy); null when unknown. */
  ip?: string | null;
};

export const t = initTRPC.context<Context>().create();

export const authed = t.procedure.use(({ ctx, next }) => {
  if (!ctx.account) throw new TRPCError({ code: 'UNAUTHORIZED' });
  return next({ ctx: { ...ctx, account: ctx.account } });
});

const needSvc = <C extends Context>(ctx: C) => {
  if (!ctx.svc)
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'web app services not configured' });
  return { ...ctx, svc: ctx.svc };
};
export const withSvc = t.procedure.use(({ ctx, next }) => next({ ctx: needSvc(ctx) }));
export const authedSvc = authed.use(async ({ ctx, next }) => {
  const c = needSvc(ctx);
  // Last country and time for the keeper's region check (M9a); never fails the call.
  await touchSeen(c.auth.db, c.account, countryOf(c.svc, c.ip), c.auth.now?.() ?? new Date()).catch((e) =>
    console.error('[api] last seen:', e),
  );
  return next({ ctx: c });
});
