/**
 * Security headers for every response. Scripts run only from this origin plus, on HTML pages, the exact inline
 * scripts of that page (by SHA-256: the marketing pages carry a few). The browser may connect only to this origin
 * and the chain RPC it reads Zelto numbers from.
 */
import { createHash } from 'node:crypto';

const BASE: Record<string, string> = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy':
    'publickey-credentials-create=(self), publickey-credentials-get=(self), camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

/** Inline scripts the browser executes (not JSON/data blocks such as type="framer/appear"). */
export function inlineScripts(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = m[1] ?? '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase();
    if (type && !['module', 'text/javascript', 'application/javascript'].includes(type)) continue;
    // The HTML parser normalises newlines before the browser hashes the script (CSP hashes the parsed text).
    out.push((m[2] ?? '').replace(/\r\n?/g, '\n'));
  }
  return out;
}

export function csp(connect: string[], html?: string): string {
  const hashes = html
    ? inlineScripts(html).map((s) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`)
    : [];
  return [
    "default-src 'self'",
    `script-src 'self'${hashes.length ? ` ${hashes.join(' ')}` : ''}`,
    // Framer markup and React use style attributes; styles cannot run code.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self'${connect.length ? ` ${connect.join(' ')}` : ''}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** Headers for a response: the base set plus a CSP (per page for HTML, origin-only otherwise). */
export function securityHeaders(connect: string[], pageCsp?: string): Record<string, string> {
  return { ...BASE, 'content-security-policy': pageCsp ?? csp(connect) };
}
