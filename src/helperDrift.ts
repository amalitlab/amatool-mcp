/**
 * The drift check for `embeddedIpv4s`, the helper amatool-mcp (`src/ssrfGuard.ts`) and amatool-webfetch
 * (`src/guard.ts`) carry verbatim. `npm run check:helper-drift` (scripts/check-helper-drift.ts, a CI step on pull
 * requests) compares this tool's copy with the other tool's: the JSDoc block and the function, character for
 * character. This file is identical in both tools, and the same step compares it whole with the other tool's copy.
 * It is a CI tool, not part of the service: tsconfig.build.json leaves it out of `dist`.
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
  // Walk up to the "/**" that opens the block. A "/*" opener or an earlier "*/" on the way means the comment above
  // the helper is not a JSDoc block, and the walk would otherwise run on into an unrelated comment further up.
  let docStart = start - 2;
  while (docStart >= 0 && !lines[docStart].startsWith('/**')) {
    if (lines[docStart].includes('*/') || lines[docStart].trimStart().startsWith('/*')) {
      throw new Error(`${HELPER_NAME}'s comment is not a JSDoc block: it does not open with "/**"`);
    }
    docStart--;
  }
  if (docStart < 0) throw new Error(`${HELPER_NAME}'s JSDoc block has no opening "/**"`);
  const end = lines.findIndex((l, i) => i > start && l === '}');
  if (end === -1) throw new Error(`${HELPER_NAME} has no closing "}" at the start of a line`);
  return lines.slice(docStart, end + 1).join('\n');
}

/**
 * Null when the two copies are identical; otherwise the first line that differs, numbered from the first line of
 * `what` (the helper, or this module), with both versions of it. `(missing)` stands for a line one copy lacks: two
 * helperText results always differ on an earlier line (each ends at its first lone `}`), but two whole files, or
 * any two strings, can differ only by trailing lines.
 */
export function helperDrift(local: string, other: string, what = 'the helper'): string | null {
  if (local === other) return null;
  const a = local.split('\n');
  const b = other.split('\n');
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      return `line ${i + 1} of ${what} differs:\n  this tool:  ${a[i] ?? '(missing)'}\n  other tool: ${b[i] ?? '(missing)'}`;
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
  /** Time limit per attempt in milliseconds, the body included (default 15 000). */
  timeoutMs?: number;
  /** Wait before attempt n+1, in milliseconds (default 1 000 × n). */
  backoffMs?: (attempt: number) => number;
  /** The longest `retry-after` this check waits out, in milliseconds (default 60 000); a longer one throws. */
  maxRetryAfterMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** The clock, for an HTTP-date `retry-after` (default Date.now). */
  now?: () => number;
}

/**
 * A `retry-after` header in milliseconds from now: delay-seconds or an HTTP-date (RFC 9110 §10.2.3). Null when
 * absent or unreadable; a date in the past is 0.
 */
export function retryAfterMs(value: string | null, now: number): number | null {
  if (value === null) return null;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1_000;
  if (!/^[A-Za-z]/.test(v)) return null; // every HTTP-date form opens with a day name; Date.parse('-5') is a year
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/**
 * Reads the other tool's file through the GitHub contents API, which answers from the branch's current commit
 * (raw.githubusercontent.com can serve a copy minutes old, enough to fail a paired branch pushed just before).
 * Each attempt has a time limit that covers the body too, and a body cut off mid-read is retried like a failed
 * request, with the same `GET <url>:` context. A network error, a timeout, 429 or 5xx is retried with backoff, and a
 * 403 that carries `retry-after` while `x-ratelimit-remaining` is not 0 (GitHub's secondary rate limit) is retried
 * too; a `retry-after` on any retried answer sets the wait when it is longer than the backoff. 404 is an answer (no
 * such branch or file) and is never retried. An exhausted rate limit (`x-ratelimit-remaining: 0`, which resets only
 * within the hour), a `retry-after` longer than `maxRetryAfterMs` and any other status throw at once. The body of an
 * answer that is not read is cancelled, so a retry does not wait on it.
 */
export function githubSource(opts: GithubSourceOptions): OtherSource {
  const attempts = opts.attempts ?? 3;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const backoffMs = opts.backoffMs ?? ((n: number) => 1_000 * n);
  const maxRetryAfterMs = opts.maxRetryAfterMs ?? 60_000;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = opts.now ?? Date.now;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github.raw+json',
    'User-Agent': 'amatool-helper-drift',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  // A failed cancel changes nothing this check reports: the answer is already decided.
  const discard = (res: Response) => res.body?.cancel().catch(() => undefined);

  return async (branch) => {
    const url = `https://api.github.com/repos/${opts.repo}/contents/${opts.path}?ref=${encodeURIComponent(branch)}`;
    let last = '';
    let wait = 0;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (attempt > 1) await sleep(Math.max(backoffMs(attempt - 1), wait));
      wait = 0;
      let res: Response;
      try {
        res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
        if (res.ok) return await res.text();
        await discard(res);
      } catch (err) {
        last = `${(err as Error)?.name ?? 'Error'}: ${(err as Error)?.message ?? String(err)}`;
        continue;
      }
      // A status that is not 2xx. Judged outside the try, so that a throw here is never retried.
      if (res.status === 404) return null;
      const limited = res.status === 403 || res.status === 429;
      if (limited && res.headers.get('x-ratelimit-remaining') === '0') {
        throw new Error(
          `GET ${url}: HTTP ${res.status}, rate limit of ${res.headers.get('x-ratelimit-limit') ?? '?'} requests an hour used up` +
            (opts.token ? '' : ' (no token: set GITHUB_TOKEN)'),
        );
      }
      const after = retryAfterMs(res.headers.get('retry-after'), now());
      last = `HTTP ${res.status}` + (after === null ? '' : ` (retry-after ${Math.ceil(after / 1_000)}s)`);
      const retried = res.status === 429 || res.status >= 500 || (res.status === 403 && after !== null);
      if (!retried) break;
      if (after !== null && after > maxRetryAfterMs) {
        throw new Error(`GET ${url}: ${last}, longer than the ${maxRetryAfterMs / 1_000}s this check waits`);
      }
      wait = after ?? 0;
    }
    throw new Error(`GET ${url}: ${last}`);
  };
}

/** A whole file both tools carry identically, compared as one more condition of a match. */
export interface SameFile {
  /** This tool's copy. */
  local: string;
  /** The file's path in the other tool, for messages. */
  otherPath: string;
  otherSource: OtherSource;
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
  /** Files that must be byte-identical in both tools on the same branch as the helper (this module). */
  sameFiles?: SameFile[];
}

/**
 * Passes when this tool's helper matches the other tool's, and every file in `sameFiles` is byte-identical to the
 * other tool's copy, all on one branch: `main`, or the pull request's head branch of the same name (a change made
 * in both tools as a pair). Each branch is judged on its own: a pair that reshapes the helper (so it no longer
 * reads on the other tool's `main`) or moves a file (so `main` has none at the new path) still passes on its
 * paired branch. A missing file on `main` passes only through a paired branch that matches; with no such branch it
 * is a configuration error (the repository is private and no token can read it, or the file moved), never a pass.
 */
export async function checkHelperDrift(c: DriftCheck): Promise<{ ok: boolean; message: string }> {
  const local = helperText(c.local);
  const branches = ['main'];
  if (c.headBranch && c.headBranch !== 'main') branches.push(c.headBranch);
  const reports: string[] = [];
  const missingOnMain: string[] = [];
  for (const branch of branches) {
    const at = `${c.otherRepo}@${branch}`;
    const missing = (path: string) => {
      if (branch === 'main') missingOnMain.push(path);
      reports.push(`${at}: no such branch or file (${path})`);
    };
    const source = await c.otherSource(branch);
    if (source === null) {
      missing(c.otherPath);
      continue;
    }
    let other: string;
    try {
      other = helperText(source);
    } catch (err) {
      reports.push(`${at}: ${c.otherPath}: ${(err as Error).message}`);
      continue;
    }
    const drift = helperDrift(local, other);
    if (drift !== null) {
      reports.push(`${at}: ${drift}`);
      continue;
    }
    let same = true;
    for (const f of c.sameFiles ?? []) {
      const copy = await f.otherSource(branch);
      if (copy === null) {
        missing(f.otherPath);
        same = false;
        break;
      }
      const fileDrift = helperDrift(f.local, copy, f.otherPath);
      if (fileDrift !== null) {
        reports.push(`${at}: ${fileDrift}`);
        same = false;
        break;
      }
    }
    if (same) {
      const files = [c.otherPath, ...(c.sameFiles ?? []).map((f) => f.otherPath)].join(', ');
      return { ok: true, message: `${HELPER_NAME} matches ${at} ${files}` };
    }
  }
  if (missingOnMain.length > 0) {
    throw new Error(
      `${c.otherRepo}: ${missingOnMain.join(', ')} not found on main, and no paired branch matches. ` +
        'Is the repository public, or can the token read it? Did the file move?\n' +
        reports.join('\n'),
    );
  }
  const what = [HELPER_NAME, ...(c.sameFiles ?? []).map((f) => f.otherPath)].join(' or ');
  return {
    ok: false,
    message: `${what} differs from the other tool's copy. Change both tools or neither.\n${reports.join('\n')}`,
  };
}
