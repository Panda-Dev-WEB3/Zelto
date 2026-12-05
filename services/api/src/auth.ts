/**
 * Sign-in with the Zelto smart account (backend spec §4: "signed passkey challenge -> session JWT (15 min)").
 *
 * The server issues an EIP-4361 message with a single-use nonce (5 min). The account signs it with whichever key
 * it has (passkey, or the Google/Apple signer): a deployed account answers ERC-1271, a not-yet-deployed one is
 * checked through ERC-6492, both via viem's verifyMessage. The server never sees or stores a key.
 */
import { accounts, authChallenges, type Db } from '@zelto/db';
import { and, eq, isNull } from 'drizzle-orm';
import { jwtVerify, SignJWT } from 'jose';
import { type Address, getAddress, type Hex } from 'viem';
import { createSiweMessage, generateSiweNonce, parseSiweMessage } from 'viem/siwe';

export const CHALLENGE_TTL_MS = 5 * 60_000;
export const SESSION_TTL_S = 15 * 60;
const ISSUER = 'zelto';
const AUDIENCE = 'zelto-app';

export type SignatureVerifier = (p: {
  address: Address;
  message: string;
  signature: Hex;
}) => Promise<boolean>;

export type AuthConfig = {
  db: Db;
  verify: SignatureVerifier;
  /** HS256 secret, at least 32 bytes. */
  jwtSecret: Uint8Array;
  domain: string;
  uri: string;
  chainId: number;
  now?: () => Date;
};

export class AuthError extends Error {}

export async function createChallenge(cfg: AuthConfig, address: Address): Promise<{ message: string }> {
  const now = cfg.now?.() ?? new Date();
  const nonce = generateSiweNonce();
  const message = createSiweMessage({
    address: getAddress(address),
    chainId: cfg.chainId,
    domain: cfg.domain,
    uri: cfg.uri,
    version: '1',
    nonce,
    issuedAt: now,
    expirationTime: new Date(now.getTime() + CHALLENGE_TTL_MS),
    statement: 'Sign in to Zelto.',
  });
  await cfg.db.insert(authChallenges).values({
    nonce,
    address: getAddress(address),
    message,
    expiresAt: new Date(now.getTime() + CHALLENGE_TTL_MS),
  });
  return { message };
}

export async function verifySignIn(
  cfg: AuthConfig,
  input: { message: string; signature: Hex },
): Promise<{ token: string; address: Address; expiresAt: Date }> {
  const now = cfg.now?.() ?? new Date();
  const parsed = parseSiweMessage(input.message);
  if (!parsed.address || !parsed.nonce) throw new AuthError('malformed message');
  if (parsed.domain !== cfg.domain || parsed.uri !== cfg.uri || parsed.chainId !== cfg.chainId) {
    throw new AuthError('message is not for this app');
  }
  const address = getAddress(parsed.address);

  // The challenge must exist, match the message exactly, belong to this address, and be unused and unexpired.
  const [challenge] = await cfg.db
    .select()
    .from(authChallenges)
    .where(eq(authChallenges.nonce, parsed.nonce));
  if (!challenge || challenge.message !== input.message || challenge.address !== address) {
    throw new AuthError('unknown challenge');
  }
  if (challenge.usedAt) throw new AuthError('challenge already used');
  if (challenge.expiresAt <= now) throw new AuthError('challenge expired');

  if (!(await cfg.verify({ address, message: input.message, signature: input.signature }))) {
    throw new AuthError('invalid signature');
  }
  // Single use, also under concurrency: only one request can flip used_at.
  const claimed = await cfg.db
    .update(authChallenges)
    .set({ usedAt: now })
    .where(and(eq(authChallenges.nonce, parsed.nonce), isNull(authChallenges.usedAt)))
    .returning({ nonce: authChallenges.nonce });
  if (!claimed.length) throw new AuthError('challenge already used');

  await cfg.db.insert(accounts).values({ address }).onConflictDoNothing();
  return issueSession(cfg, address);
}

/** Longest a session can be kept alive by refreshing, counted from the passkey sign-in. */
export const SESSION_MAX_S = 12 * 60 * 60;

/**
 * A 15-minute session JWT for `address`; `authAt` (unix s) is when the user last proved control with a key, and
 * `passkey` the credential id that signed in (ops are built for that passkey's validator).
 */
export async function issueSession(
  cfg: AuthConfig,
  address: Address,
  authAt?: number,
  passkey?: string,
): Promise<{ token: string; address: Address; expiresAt: Date }> {
  const now = cfg.now?.() ?? new Date();
  const nowS = Math.floor(now.getTime() / 1000);
  const expiresAt = new Date(now.getTime() + SESSION_TTL_S * 1000);
  const token = await new SignJWT({ auth_at: authAt ?? nowS, ...(passkey ? { cid: passkey } : {}) })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(getAddress(address))
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(nowS)
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(cfg.jwtSecret);
  return { token, address: getAddress(address), expiresAt };
}

/** A fresh 15-minute token for a still-valid one, up to SESSION_MAX_S after the original sign-in. */
export async function refreshSession(cfg: AuthConfig, token: string) {
  let payload: { sub?: string; auth_at?: unknown; cid?: unknown };
  try {
    ({ payload } = await jwtVerify(token, cfg.jwtSecret, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['HS256'],
      currentDate: cfg.now?.(),
    }));
  } catch {
    throw new AuthError('invalid or expired session');
  }
  const authAt = typeof payload.auth_at === 'number' ? payload.auth_at : 0;
  const nowS = Math.floor((cfg.now?.() ?? new Date()).getTime() / 1000);
  if (!payload.sub || nowS - authAt >= SESSION_MAX_S) throw new AuthError('sign in again');
  return issueSession(
    cfg,
    getAddress(payload.sub),
    authAt,
    typeof payload.cid === 'string' ? payload.cid : undefined,
  );
}

/** Returns the session's account address, or null for a missing, invalid or expired token. */
export async function sessionAccount(cfg: AuthConfig, authorization: string | null): Promise<Address | null> {
  return (await sessionOf(cfg, authorization))?.account ?? null;
}

/** The session's account and the passkey credential id it signed in with (null for SIWE sessions). */
export async function sessionOf(
  cfg: AuthConfig,
  authorization: string | null,
): Promise<{ account: Address; passkey: string | null } | null> {
  const token = authorization?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, cfg.jwtSecret, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['HS256'],
      currentDate: cfg.now?.(),
    });
    if (!payload.sub) return null;
    return {
      account: getAddress(payload.sub),
      passkey: typeof payload.cid === 'string' ? payload.cid : null,
    };
  } catch {
    return null;
  }
}
