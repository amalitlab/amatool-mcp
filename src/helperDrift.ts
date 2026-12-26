/**
 * The drift check for `embeddedIpv4s`, the helper amatool-mcp (`src/ssrfGuard.ts`) and amatool-webfetch
 * (`src/guard.ts`) carry verbatim. `npm run check:helper-drift` (scripts/check-helper-drift.ts, a CI step on pull
 * requests) compares this tool's copy with the other tool's: the JSDoc block and the function, character for
 * character. This file is identical in both tools.
 */

/** The helper both tools carry. */
export const HELPER_NAME = 'embeddedIpv4s';

/**
 * The helper's text in a source file: the JSDoc block right above `export function embeddedIpv4s(` and the
 * function, up to the first line that is a lone `}`. Throws when the function, its JSDoc or its end is missing,
 * so a renamed or reshaped helper fails the check loudly instead of comparing nothing. (A lone `}` inside a
 * multi-line template literal in the helper would end it early; the helper has none, and both copies would be cut
 * at the same place.)
 */
export function helperText(source: string): string {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => l.startsWith(`export function ${HELPER_NAME}(`));
  if (start === -1) throw new Error(`no "export function ${HELPER_NAME}(" at the start of a line`);
  if (lines[start - 1]?.trim() !== '*/') throw new Error(`${HELPER_NAME} has no JSDoc block right above it`);
  let docStart = start - 1;
  while (docStart >= 0 && !lines[docStart].startsWith('/**')) docStart--;
  if (docStart < 0) throw new Error(`${HELPER_NAME}'s JSDoc block has no opening "/**"`);
  const end = lines.findIndex((l, i) => i > start && l === '}');
  if (end === -1) throw new Error(`${HELPER_NAME} has no closing "}" at the start of a line`);
  return lines.slice(docStart, end + 1).join('\n');
}

/**
 * Null when the two copies are identical; otherwise the first line that differs, numbered from the helper's
 * first line, with both versions of it.
 */
export function helperDrift(local: string, other: string): string | null {
  if (local === other) return null;
  const a = local.split('\n');
  const b = other.split('\n');
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      return `line ${i + 1} of the helper differs:\n  this tool:  ${a[i] ?? '(missing)'}\n  other tool: ${b[i] ?? '(missing)'}`;
    }
  }
  return 'the copies differ'; // unreachable: unequal strings split into lines differ on some line
}

/** The other tool's source file at a branch, or null when that branch (or the file on it) does not exist. */
export type OtherSource = (branch: string) => Promise<string | null>;

export interface GithubSourceOptions {
  /** `owner/name` of the other tool's repository. */
  repo: string;
  /** The file's path in that repository. */
  path: string;
  /** A token that can read the repository (CI passes the workflow's). Optional for a public repository. */
  token?: string;
  /** Attempts per branch, counting the first (default 3). */
  attempts?: number;
  /** Time limit per attempt in milliseconds (default 15 000). */
  timeoutMs?: number;
  /** Wait before attempt n+1, in milliseconds (default 1 000 × n). */
  backoffMs?: (attempt: number) => number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Reads the other tool's file through the GitHub contents API, which answers from the branch's current commit
 * (raw.githubusercontent.com can serve a copy minutes old, enough to fail a paired branch pushed just before).
 * Each attempt has a time limit. A network error, a timeout, 429 or 5xx is retried with backoff; 404 is an answer
 * (no such branch or file) and is never retried; an exhausted rate limit (`x-ratelimit-remaining: 0`, which resets
 * only within the hour) and any other status throw at once.
 */
export function githubSource(opts: GithubSourceOptions): OtherSource {
  const attempts = opts.attempts ?? 3;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const backoffMs = opts.backoffMs ?? ((n: number) => 1_000 * n);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github.raw+json',
    'User-Agent': 'amatool-helper-drift',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;

  return async (branch) => {
    const url = `https://api.github.com/repos/${opts.repo}/contents/${opts.path}?ref=${encodeURIComponent(branch)}`;
    let last = '';
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (attempt > 1) await sleep(backoffMs(attempt - 1));
      let res: Response;
      try {
        res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      } catch (err) {
        last = `${(err as Error)?.name ?? 'Error'}: ${(err as Error)?.message ?? String(err)}`;
        continue;
      }
      if (res.status === 404) return null;
      if (res.ok) return res.text();
      if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') {
        throw new Error(
          `GET ${url}: HTTP ${res.status}, rate limit of ${res.headers.get('x-ratelimit-limit') ?? '?'} requests an hour used up` +
            (opts.token ? '' : ' (no token: set GITHUB_TOKEN)'),
        );
      }
      last = `HTTP ${res.status}`;
      if (res.status !== 429 && res.status < 500) break;
    }
    throw new Error(`GET ${url}: ${last}`);
  };
}

export interface DriftCheck {
  /** This tool's guard source. */
  local: string;
  /** The other tool, for messages. */
  otherRepo: string;
  otherPath: string;
  /** The pull request's head branch (GITHUB_HEAD_REF), if any: a paired change may match there. */
  headBranch?: string;
  otherSource: OtherSource;
}

/**
 * Passes when this tool's helper matches the other tool's on `main`, or on the pull request's head branch of the
 * same name (a change made in both tools as a pair). The other tool's `main` must have the file: a 404 there is a
 * configuration error (the repository is private and no token can read it, or the file moved), never a pass.
 */
export async function checkHelperDrift(c: DriftCheck): Promise<{ ok: boolean; message: string }> {
  const local = helperText(c.local);
  const branches = ['main'];
  if (c.headBranch && c.headBranch !== 'main') branches.push(c.headBranch);
  const reports: string[] = [];
  for (const branch of branches) {
    const source = await c.otherSource(branch);
    if (source === null) {
      if (branch === 'main') {
        throw new Error(
          `${c.otherRepo}: ${c.otherPath} not found on main. Is the repository public, or can the token read it? Did the file move?`,
        );
      }
      reports.push(`${c.otherRepo}@${branch}: no such branch`);
      continue;
    }
    const drift = helperDrift(local, helperText(source));
    if (drift === null) return { ok: true, message: `${HELPER_NAME} matches ${c.otherRepo}@${branch} ${c.otherPath}` };
    reports.push(`${c.otherRepo}@${branch}: ${drift}`);
  }
  return {
    ok: false,
    message: `${HELPER_NAME} differs from the other tool's copy. Change both tools or neither.\n${reports.join('\n')}`,
  };
}
