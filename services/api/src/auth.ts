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
  const expiresAt = new Date(now.getTime() + SESSION_TTL_S * 1000);
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(address)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(Math.floor(now.getTime() / 1000))
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(cfg.jwtSecret);
  return { token, address, expiresAt };
}

/** Returns the session's account address, or null for a missing, invalid or expired token. */
export async function sessionAccount(cfg: AuthConfig, authorization: string | null): Promise<Address | null> {
  const token = authorization?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, cfg.jwtSecret, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['HS256'],
      currentDate: cfg.now?.(),
    });
    return payload.sub ? getAddress(payload.sub) : null;
  } catch {
    return null;
  }
}
