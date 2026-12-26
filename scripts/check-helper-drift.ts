/**
 * CI step: this tool's `embeddedIpv4s` must be identical to the other tool's (src/helperDrift.ts says what is
 * compared). It passes when the copy on the other tool's `main` matches; on a pull request it also accepts the
 * other tool's branch of the same name, so a change to the helper can land in both tools as a pair (each PR sees
 * the other's branch until one merges). Any other difference, a missing copy on `main`, or a failed fetch exits 1.
 *
 * Run: npm run check:helper-drift
 */
import { readFileSync } from 'node:fs';
import { helperDrift, helperText } from '../src/helperDrift.js';

const LOCAL_FILE = 'src/ssrfGuard.ts';
const OTHER_REPO = 'amalitlab/amatool-webfetch';
const OTHER_FILE = 'src/guard.ts';

/** The other tool's guard at `ref`, or null when the branch does not exist there. */
async function otherSource(ref: string): Promise<string | null> {
  const url = `https://raw.githubusercontent.com/${OTHER_REPO}/refs/heads/${ref}/${OTHER_FILE}`;
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  return res.text();
}

const local = helperText(readFileSync(LOCAL_FILE, 'utf8'));
const refs = ['main'];
const head = process.env.GITHUB_HEAD_REF;
if (head && head !== 'main') refs.push(head);

const reports: string[] = [];
for (const ref of refs) {
  const source = await otherSource(ref);
  if (source === null) {
    if (ref === 'main') throw new Error(`${OTHER_REPO} has no ${OTHER_FILE} on main`);
    reports.push(`${OTHER_REPO}@${ref}: no such branch`);
    continue;
  }
  const drift = helperDrift(local, helperText(source));
  if (drift === null) {
    console.log(`embeddedIpv4s matches ${OTHER_REPO}@${ref} ${OTHER_FILE}`);
    process.exit(0);
  }
  reports.push(`${OTHER_REPO}@${ref}: ${drift}`);
}
console.error(`embeddedIpv4s in ${LOCAL_FILE} differs from the other tool's copy. Change both tools or neither.\n${reports.join('\n')}`);
process.exit(1);
