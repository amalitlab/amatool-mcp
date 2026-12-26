/**
 * The drift check for `embeddedIpv4s` (src/helperDrift.ts): it reads the helper's JSDoc and body out of a source
 * file and reports any difference between two copies; the fetch of the other tool's copy and the branch rules are
 * driven here with a fake fetch. scripts/check-helper-drift.ts wires them up in CI.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkHelperDrift, githubSource, helperDrift, helperText, retryAfterMs, type OtherSource } from './helperDrift.js';

const GUARD = new URL('./ssrfGuard.ts', import.meta.url);

const fixture = (body: string, doc = '/**\n * The helper.\n */') =>
  `const before = 1;\n\n${doc}\nexport function embeddedIpv4s(b: readonly number[]): string[] | null {\n${body}\n}\n\nexport function after() {}\n`;

describe('helperText', () => {
  it('reads the JSDoc block and the function out of this tool\'s guard', () => {
    const text = helperText(readFileSync(GUARD, 'utf8'));
    expect(text.startsWith('/**')).toBe(true);
    expect(text).toContain('\nexport function embeddedIpv4s(b: readonly number[]): string[] | null {\n');
    expect(text.endsWith('\n}')).toBe(true);
    expect(text.split('export function').length).toBe(2); // one function: it stops at the helper's own end
  });

  it('stops at the helper\'s closing brace and starts at its JSDoc', () => {
    expect(helperText(fixture('  return null;'))).toBe(
      '/**\n * The helper.\n */\nexport function embeddedIpv4s(b: readonly number[]): string[] | null {\n  return null;\n}',
    );
  });

  it('reads CRLF line endings as LF', () => {
    expect(helperText(fixture('  return null;').replace(/\n/g, '\r\n'))).toBe(helperText(fixture('  return null;')));
  });

  it('throws when the helper is missing, has no JSDoc, or never closes', () => {
    expect(() => helperText('export function other() {}\n')).toThrow(/no "export function embeddedIpv4s\("/);
    expect(() => helperText(fixture('  return null;', '// a line comment'))).toThrow(/no JSDoc block/);
    expect(() => helperText('/**\n */\nexport function embeddedIpv4s() {\n  return null;\n')).toThrow(/no closing/);
  });

  it('refuses a /* */ comment above the helper instead of walking up into an unrelated JSDoc (#265 item 5)', () => {
    const above = '/**\n * Something else.\n */\nconst x = 1;\n\n';
    expect(() => helperText(fixture('  return null;', `${above}/*\n * Not JSDoc.\n */`))).toThrow(/not a JSDoc block/);
    // Nothing above: the "/*" opener itself is named, not a missing "/**".
    expect(() => helperText(fixture('  return null;', '/*\n * Not JSDoc.\n */'))).toThrow(/not a JSDoc block/);
    // An opener after code on its line: the walk meets the earlier block's "*/" before any "/*" line.
    expect(() => helperText(fixture('  return null;', `${above}const y = 2; /* Not JSDoc,\n * either.\n */`))).toThrow(
      /not a JSDoc block/,
    );
  });
});

describe('helperDrift', () => {
  const base = helperText(fixture('  return null;'));

  it('is null for identical copies', () => {
    expect(helperDrift(base, helperText(fixture('  return null;')))).toBeNull();
  });

  it('reports a one-character change in the body, with the line and both versions', () => {
    const drift = helperDrift(base, helperText(fixture('  return  null;')));
    expect(drift).toMatch(/^line 5 of the helper differs:/);
    expect(drift).toContain('this tool:    return null;');
    expect(drift).toContain('other tool:   return  null;');
  });

  it('reports a change in the JSDoc (the comment is part of the contract)', () => {
    expect(helperDrift(base, helperText(fixture('  return null;', '/**\n * The helper, reworded.\n */')))).toMatch(/^line 2 /);
  });

  it('reports a line one copy has and the other lacks', () => {
    expect(helperDrift(base, helperText(fixture('  const x = 1;\n  return null;')))).toMatch(/^line 5 /);
    const longer = helperText(fixture('  return null;\n  // tail'));
    expect(helperDrift(base, longer)).toMatch(/^line 6 [\s\S]*this tool:  \}[\s\S]*other tool:   \/\/ tail/);
  });

  it('names what it compares, and marks a trailing line one whole file lacks as (missing) (#265 items 5, 6)', () => {
    expect(helperDrift('a\nb', 'a', 'src/helperDrift.ts')).toBe(
      'line 2 of src/helperDrift.ts differs:\n  this tool:  b\n  other tool: (missing)',
    );
    expect(helperDrift('a', 'a\n')).toMatch(/^line 2 of the helper differs:[\s\S]*this tool:  \(missing\)/);
  });
});

/** A fake fetch answering from a list of responses (or errors), recording each call. */
function fakeFetch(answers: Array<number | string | Error>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (a instanceof Error) throw a;
    return typeof a === 'string' ? new Response(a, { status: 200 }) : new Response('', { status: a });
  }) as typeof fetch;
  return { impl, calls };
}

describe('githubSource', () => {
  const sleeps: number[] = [];
  const opts = (fetchImpl: typeof fetch, extra = {}) => ({
    repo: 'o/r', path: 'src/x.ts', fetchImpl, sleep: async (ms: number) => { sleeps.push(ms); }, ...extra,
  });

  it('reads the file through the contents API at the branch, encoded, with the token when given', async () => {
    const f = fakeFetch(['source']);
    expect(await githubSource(opts(f.impl, { token: 't0k' }))('me/a#b')).toBe('source');
    expect(f.calls[0].url).toBe('https://api.github.com/repos/o/r/contents/src/x.ts?ref=me%2Fa%23b');
    const headers = f.calls[0].init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer t0k');
    expect(headers.Accept).toBe('application/vnd.github.raw+json');
    expect(f.calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('sends no Authorization header without a token', async () => {
    const f = fakeFetch(['source']);
    await githubSource(opts(f.impl))('main');
    expect((f.calls[0].init?.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it('answers 404 with null at once (no retry)', async () => {
    const f = fakeFetch([404, 'never']);
    expect(await githubSource(opts(f.impl))('gone')).toBeNull();
    expect(f.calls).toHaveLength(1);
  });

  it('retries a network error, 429 and 5xx with backoff, then answers', async () => {
    sleeps.length = 0;
    const f = fakeFetch([new TypeError('fetch failed'), 429, 'source']);
    expect(await githubSource(opts(f.impl))('main')).toBe('source');
    expect(f.calls).toHaveLength(3);
    expect(sleeps).toEqual([1_000, 2_000]);
  });

  it('throws after the last attempt, naming the last failure', async () => {
    const f = fakeFetch([503]);
    await expect(githubSource(opts(f.impl))('main')).rejects.toThrow(/contents\/src\/x\.ts\?ref=main: HTTP 503$/);
    expect(f.calls).toHaveLength(3);
  });

  it('does not retry another client error (401, 403)', async () => {
    const f = fakeFetch([401, 'never']);
    await expect(githubSource(opts(f.impl))('main')).rejects.toThrow(/HTTP 401$/);
    expect(f.calls).toHaveLength(1);
  });

  it('fails at once, saying so, when the rate limit is used up (it resets only within the hour)', async () => {
    const calls: string[] = [];
    const limited = (async (url: string) => {
      calls.push(url);
      return new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-limit': '60' } });
    }) as unknown as typeof fetch;
    await expect(githubSource(opts(limited))('main')).rejects.toThrow(
      /HTTP 403, rate limit of 60 requests an hour used up \(no token: set GITHUB_TOKEN\)$/,
    );
    expect(calls).toHaveLength(1);
    await expect(githubSource(opts(limited, { token: 't' }))('main')).rejects.toThrow(/used up$/);
  });

  it('retries a body cut off mid-read, with the GET context when it keeps failing (#265 item 1)', async () => {
    const cut = () => new Response(new ReadableStream({ start: (c) => c.error(new TypeError('terminated')) }));
    let calls = 0;
    const flaky = (async () => (++calls === 1 ? cut() : new Response('source'))) as unknown as typeof fetch;
    expect(await githubSource(opts(flaky))('main')).toBe('source');
    expect(calls).toBe(2);
    const broken = (async () => cut()) as unknown as typeof fetch;
    await expect(githubSource(opts(broken))('main')).rejects.toThrow(/^GET https:\/\/api\.github\.com\/\S+: TypeError: terminated$/);
  });

  it('gives the body the attempt\'s time limit too, and retries a body that stalls (#265 item 1)', async () => {
    let calls = 0;
    const stall = ((_url: string, init?: RequestInit) => {
      calls++;
      const body = new ReadableStream({
        start: (c) => init?.signal?.addEventListener('abort', () => c.error(init.signal?.reason)),
      });
      return Promise.resolve(new Response(body));
    }) as unknown as typeof fetch;
    await expect(githubSource(opts(stall, { timeoutMs: 20, attempts: 2 }))('main')).rejects.toThrow(/: TimeoutError/);
    expect(calls).toBe(2);
  });

  it('cancels the body of an answer it retries (#265 item 1)', async () => {
    let cancelled = 0;
    let calls = 0;
    const busy = (async () => {
      if (++calls === 2) return new Response('source');
      return new Response(new ReadableStream({ cancel: () => { cancelled++; } }), { status: 503 });
    }) as unknown as typeof fetch;
    expect(await githubSource(opts(busy))('main')).toBe('source');
    expect(cancelled).toBe(1);
  });

  it('waits out retry-after on a 403 secondary rate limit, then answers (#265 item 2)', async () => {
    sleeps.length = 0;
    let calls = 0;
    const secondary = (async () =>
      ++calls === 1
        ? new Response('', { status: 403, headers: { 'retry-after': '7', 'x-ratelimit-remaining': '4999' } })
        : new Response('source')) as unknown as typeof fetch;
    expect(await githubSource(opts(secondary))('main')).toBe('source');
    expect(sleeps).toEqual([7_000]);
  });

  it('keeps the backoff when retry-after is shorter, and reads an HTTP-date (#265 item 2)', async () => {
    sleeps.length = 0;
    const at = Date.parse('2026-12-26T12:00:00Z');
    let calls = 0;
    const answers = [
      { status: 429, headers: { 'retry-after': '0' } },
      { status: 503, headers: { 'retry-after': 'Sat, 26 Dec 2026 12:00:05 GMT' } },
    ];
    const f = (async () => (calls < 2 ? new Response('', answers[calls++]) : new Response('source'))) as unknown as typeof fetch;
    expect(await githubSource(opts(f, { now: () => at }))('main')).toBe('source');
    expect(sleeps).toEqual([1_000, 5_000]);
  });

  it('throws at once on a retry-after longer than it waits, and on a 403 without one (#265 item 2)', async () => {
    let calls = 0;
    const long = (async () => {
      calls++;
      return new Response('', { status: 403, headers: { 'retry-after': '61' } });
    }) as unknown as typeof fetch;
    await expect(githubSource(opts(long))('main')).rejects.toThrow(/HTTP 403 \(retry-after 61s\), longer than the 60s this check waits$/);
    expect(calls).toBe(1);
    const plain = fakeFetch([403, 'never']);
    await expect(githubSource(opts(plain.impl))('main')).rejects.toThrow(/HTTP 403$/);
    expect(plain.calls).toHaveLength(1);
  });

  it('gives each attempt a time limit and retries one that runs out', async () => {
    let calls = 0;
    const hang = ((_url: string, init?: RequestInit) => {
      calls++;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    }) as unknown as typeof fetch;
    await expect(githubSource(opts(hang, { timeoutMs: 20, attempts: 2 }))('main')).rejects.toThrow(/TimeoutError/);
    expect(calls).toBe(2);
  });
});

describe('retryAfterMs', () => {
  it('reads delay-seconds and an HTTP-date; null when absent or unreadable; a past date is 0', () => {
    const now = Date.parse('2026-12-26T12:00:00Z');
    expect(retryAfterMs('30', now)).toBe(30_000);
    expect(retryAfterMs(' 0 ', now)).toBe(0);
    expect(retryAfterMs('Sat, 26 Dec 2026 12:01:00 GMT', now)).toBe(60_000);
    expect(retryAfterMs('Sat, 26 Dec 2026 11:00:00 GMT', now)).toBe(0);
    expect(retryAfterMs(null, now)).toBeNull();
    expect(retryAfterMs('soon', now)).toBeNull();
    expect(retryAfterMs('-5', now)).toBeNull();
  });
});

describe('checkHelperDrift', () => {
  const local = fixture('  return null;');
  const differs = fixture('  return  null;');
  const run = (answers: Record<string, string | null>, headBranch?: string) => {
    const asked: string[] = [];
    const otherSource: OtherSource = async (branch) => {
      asked.push(branch);
      return branch in answers ? answers[branch] : null;
    };
    return { asked, result: checkHelperDrift({ local, otherRepo: 'o/r', otherPath: 'src/x.ts', headBranch, otherSource }) };
  };

  it('passes on a match with the other tool\'s main, without asking for the head branch', async () => {
    const { asked, result } = run({ main: local }, 'pair');
    expect(await result).toEqual({ ok: true, message: 'embeddedIpv4s matches o/r@main src/x.ts' });
    expect(asked).toEqual(['main']);
  });

  it('passes on a match with the paired head branch when main differs', async () => {
    const { asked, result } = run({ main: differs, pair: local }, 'pair');
    expect((await result).message).toBe('embeddedIpv4s matches o/r@pair src/x.ts');
    expect(asked).toEqual(['main', 'pair']);
  });

  it('fails when main differs and there is no head branch, or it differs too, or it does not exist', async () => {
    const none = await run({ main: differs }).result;
    expect(none.ok).toBe(false);
    expect(none.message).toMatch(/^embeddedIpv4s differs from the other tool's copy\. Change both tools or neither\.\n/);
    expect(none.message).toMatch(/o\/r@main: line 5 of the helper differs/);
    const both = await run({ main: differs, pair: differs }, 'pair').result;
    expect(both.ok).toBe(false);
    expect(both.message).toMatch(/o\/r@pair: line 5 /);
    const missing = await run({ main: differs }, 'pair').result;
    expect(missing.ok).toBe(false);
    expect(missing.message).toContain('o/r@pair: no such branch or file (src/x.ts)'); // #265 item 3
  });

  it('asks for main once when the head branch is main', async () => {
    const { asked, result } = run({ main: differs }, 'main');
    expect((await result).ok).toBe(false);
    expect(asked).toEqual(['main']);
  });

  it('throws when main has no copy: a private repository without a token, or a moved file, is never a pass', async () => {
    await expect(run({}, 'pair').result).rejects.toThrow(/src\/x\.ts not found on main, and no paired branch matches\. Is the repository public/);
    await expect(run({}).result).rejects.toThrow(/not found on main/);
    await expect(run({ pair: differs }, 'pair').result).rejects.toThrow(/not found on main[\s\S]*o\/r@pair: line 5 /);
  });

  it('passes a pair that moves the file: main has none at the path, the paired branch matches (#265 item 4)', async () => {
    const { asked, result } = run({ pair: local }, 'pair');
    expect((await result).message).toBe('embeddedIpv4s matches o/r@pair src/x.ts');
    expect(asked).toEqual(['main', 'pair']);
  });

  it('passes a pair that reshapes the helper so main no longer reads, on the paired branch (#265 item 4)', async () => {
    const reshaped = 'export function embeddedIpv4s() {\n}\n'; // no JSDoc: helperText throws on it
    expect((await run({ main: reshaped, pair: local }, 'pair').result).ok).toBe(true);
    const alone = await run({ main: reshaped }).result;
    expect(alone.ok).toBe(false);
    expect(alone.message).toContain('o/r@main: src/x.ts: embeddedIpv4s has no JSDoc block right above it');
  });
});

describe('checkHelperDrift with sameFiles (this module, compared whole: #265 item 6)', () => {
  const local = fixture('  return null;');
  const mod = 'export const HELPER_NAME = 1;\n';
  const run = (helper: Record<string, string | null>, module: Record<string, string | null>, headBranch?: string) =>
    checkHelperDrift({
      local,
      otherRepo: 'o/r',
      otherPath: 'src/x.ts',
      headBranch,
      otherSource: async (b) => (b in helper ? helper[b] : null),
      sameFiles: [{ local: mod, otherPath: 'src/helperDrift.ts', otherSource: async (b) => (b in module ? module[b] : null) }],
    });

  it('passes only when the helper and the module match on one branch', async () => {
    expect(await run({ main: local }, { main: mod })).toEqual({
      ok: true,
      message: 'embeddedIpv4s matches o/r@main src/x.ts, src/helperDrift.ts',
    });
    expect((await run({ main: local, pair: local }, { main: `${mod}// old\n`, pair: mod }, 'pair')).message).toBe(
      'embeddedIpv4s matches o/r@pair src/x.ts, src/helperDrift.ts',
    );
  });

  it('fails when the module differs, byte for byte, naming the file and the line', async () => {
    const r = await run({ main: local }, { main: mod.replace('1', '2') });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/^embeddedIpv4s or src\/helperDrift\.ts differs from the other tool's copy\./);
    expect(r.message).toContain('o/r@main: line 1 of src/helperDrift.ts differs:');
    expect((await run({ main: local }, { main: mod.replace('\n', '\r\n') })).ok).toBe(false);
  });

  it('reports a module missing on the paired branch, and throws on one missing from main with no match', async () => {
    const r = await run({ main: local, pair: local }, { main: `${mod}//\n` }, 'pair');
    expect(r.ok).toBe(false);
    expect(r.message).toContain('o/r@pair: no such branch or file (src/helperDrift.ts)');
    await expect(run({ main: local }, {})).rejects.toThrow(/src\/helperDrift\.ts not found on main/);
  });
});

describe('the build', () => {
  it('leaves this module out of dist: it is a CI tool, not part of the service (#265 item 6)', () => {
    const build = JSON.parse(readFileSync(new URL('../tsconfig.build.json', import.meta.url), 'utf8'));
    expect(build.exclude).toContain('src/helperDrift.ts');
  });
});
