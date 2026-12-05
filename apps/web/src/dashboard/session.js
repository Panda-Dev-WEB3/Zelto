// Account creation and sign-in with a passkey, and the sliding session (refreshed while the page is open).
import {createPasskey, fromB64url, signWithPasskey} from '@zelto/client';
import {mutate, session} from './api';

/** New account: create a passkey (touch 1), register its public key, then sign in with it (touch 2). */
export async function createAccount() {
  const pk = await createPasskey({rpId: location.hostname, rpName: 'Zelto', userName: 'Zelto account'});
  await mutate('account.register', pk);
  return signIn([pk.credentialId]);
}

/** Sign in: one passkey touch over a single-use server challenge. */
export async function signIn(credentialIds = []) {
  const {challenge, rpId} = await mutate('auth.passkeyBegin');
  const assertion = await signWithPasskey({rpId, challenge: fromB64url(challenge), credentialIds});
  const s = await mutate('auth.passkeyFinish', {assertion});
  session.set(s);
  return s;
}

/** Keeps the session alive: refreshes two minutes before expiry; returns a stop function. */
export function keepAlive(onEnded) {
  let timer;
  const schedule = () => {
    const s = session.get();
    if (!s) return onEnded();
    timer = setTimeout(async () => {
      try {
        session.set(await mutate('auth.refresh', {token: s.token}));
        schedule();
      } catch {
        session.clear();
        onEnded();
      }
    }, Math.max(5000, Date.parse(s.expiresAt) - Date.now() - 120000));
  };
  schedule();
  return () => clearTimeout(timer);
}

export function signOut() {
  session.clear();
}
