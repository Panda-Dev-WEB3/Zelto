// Minimal tRPC v11 client over fetch (same origin; no transformer): queries are GET, mutations POST.
const KEY = 'zelto-session';

export class ApiError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const session = {
  get() {
    try {
      const s = JSON.parse(sessionStorage.getItem(KEY));
      return s && Date.parse(s.expiresAt) > Date.now() ? s : null;
    } catch {
      return null;
    }
  },
  set(s) {
    try {
      sessionStorage.setItem(KEY, JSON.stringify(s));
    } catch {}
  },
  clear() {
    try {
      sessionStorage.removeItem(KEY);
    } catch {}
  },
};

const friendly = {
  UNAUTHORIZED: 'Your session ended. Sign in again with your passkey.',
  TOO_MANY_REQUESTS: 'Too many attempts. Wait a moment and try again.',
  INTERNAL_SERVER_ERROR: 'Something went wrong on our side. Nothing was sent. Try again.',
};

async function call(path, input, mutation) {
  const headers = {'content-type': 'application/json'};
  const s = session.get();
  if (s) headers.authorization = `Bearer ${s.token}`;
  const url = `/trpc/${path}` + (!mutation && input !== undefined ? `?input=${encodeURIComponent(JSON.stringify(input))}` : '');
  let res;
  try {
    res = await fetch(url, {method: mutation ? 'POST' : 'GET', headers, body: mutation ? JSON.stringify(input ?? null) : undefined, cache: 'no-store'});
  } catch {
    throw new ApiError('OFFLINE', 'You appear to be offline. Nothing was sent.');
  }
  const body = await res.json().catch(() => null);
  if (body?.error) {
    const code = body.error.data?.code ?? 'INTERNAL_SERVER_ERROR';
    throw new ApiError(code, friendly[code] && code !== 'UNAUTHORIZED' ? friendly[code] : body.error.message || friendly[code]);
  }
  if (!res.ok || !body) throw new ApiError('INTERNAL_SERVER_ERROR', friendly.INTERNAL_SERVER_ERROR);
  return body.result.data;
}

export const query = (path, input) => call(path, input, false);
export const mutate = (path, input) => call(path, input, true);
