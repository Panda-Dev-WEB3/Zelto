/**
 * Static checks for apps/web/site (run after the dashboard build):
 *  1. nothing loads from another origin (scripts, styles, images, fonts, font descriptors) and no form posts anywhere
 *  2. every local /assets, /fonts, /modules, /sections reference exists
 *  3. no template or builder leftovers (publish comments, template wording, preview hosts)
 *  4. public copy avoids the spec's "never say" words (docs/spec/overview.md §9)
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dir, '..');
const site = join(root, 'site');
const files: string[] = [];
const walk = (d: string) => {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(html|mjs|js|css|json)$/.test(f)) files.push(p);
  }
};
walk(site);

const problems: string[] = [];
const rel = (f: string) => relative(root, f).replaceAll('\\', '/');

// Library code may *mention* URLs (error messages, dormant integrations); what matters is what gets loaded.
const REMOTE_LOADS = [
  /<script[^>]+src="https?:\/\/[^"]+"/g,
  /<link[^>]+href="https?:\/\/[^"]+"/g,
  /<(?:img|source|video|audio|iframe)[^>]+src="https?:\/\/[^"]+"/g,
  /srcset="[^"]*https?:\/\/[^"]+"/g,
  /url\((?:"|')?https?:\/\/[^)]+\)/g,
  /url:`https?:\/\/[^`]+\.(?:woff2?|ttf|otf)`/g,
  /<form[^>]+action="[^"]+"/g,
  /action:`https?:\/\/[^`]+`/g,
];
const LEFTOVERS = [
  /Made in Framer/i,
  /Framer template/i,
  /project thumbnail/i,
  /chatgpt\.site/i,
  /<!-- Published /,
];
// Stops at a backslash: inside escaped strings a path is followed by e.g. \" (Windows would treat it as a separator).
const LOCAL_REF = /["'`(]\/((?:assets|fonts|modules|sections)\/[^"'`)\s?#,\\]+)/g;

for (const f of files) {
  const s = readFileSync(f, 'utf8');
  for (const re of REMOTE_LOADS)
    for (const m of s.matchAll(re)) problems.push(`${rel(f)}: remote load ${m[0].slice(0, 120)}`);
  for (const re of LEFTOVERS) if (re.test(s)) problems.push(`${rel(f)}: leftover ${re}`);
  for (const m of s.matchAll(LOCAL_REF)) {
    // CSS attribute selectors like img[src*="/assets/label-"] are prefixes, not files.
    if (/[*^$]=$/.test(s.slice(Math.max(0, m.index - 2), m.index))) continue;
    const target = join(site, m[1] ?? '');
    if (!existsSync(target)) problems.push(`${rel(f)}: missing /${m[1]}`);
  }
}

// Public copy: visible text of every page, plus the dashboard's source strings.
const NEVER_SAY = [
  /\banonymous\b/i,
  /\buntraceable\b/i,
  /\bno-KYC\b/i,
  /\bbank\b(?!-)/i,
  /\bsavings\b/i,
  /\bdeposits?\b/i,
  /\binterest\b/i,
  /\bdebit card\b/i,
  /\bearn(?:s|ed|ing)?\b/i,
  /\byield\b/i,
  /\bAPY\b/,
  /\bAPR\b/,
  /\bguaranteed\b/i,
  /\bpartners?\b/i,
  /\bofficial\b/i,
  /\baudited\b/i,
  /\bpassive income\b/i,
  /\bprepaid\b/i,
];
const visibleText = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<style[\s\S]*?<\/style>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ');
const copySources: [string, string][] = [
  ...files
    .filter((f) => f.endsWith('.html'))
    .map((f) => [rel(f), visibleText(readFileSync(f, 'utf8'))] as [string, string]),
  ...readdirSync(join(root, 'src/dashboard'))
    .filter((f) => /\.(jsx?|mjs)$/.test(f))
    .map((f) => `src/dashboard/${f}`)
    .map(
      (f) =>
        [f, readFileSync(join(root, f), 'utf8').replace(/className=(?:"[^"]*"|\{[^}]*\})/g, '')] as [
          string,
          string,
        ],
    ),
];
for (const [name, text] of copySources) {
  for (const re of NEVER_SAY) {
    const m = text.match(re);
    if (m) problems.push(`${name}: copy uses "${m[0]}" (spec §9 never-say list)`);
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  console.error(`[web] check failed: ${problems.length} problem(s)`);
  process.exit(1);
}
console.log(
  `[web] site check passed: ${files.length} files, no remote loads, all local references present, copy clean`,
);
