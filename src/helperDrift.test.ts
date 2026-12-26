/**
 * The drift check for `embeddedIpv4s` (src/helperDrift.ts): it reads the helper's JSDoc and body out of a source
 * file and reports any difference between two copies. The network half (fetching the other tool's copy) is
 * scripts/check-helper-drift.ts, run in CI.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { helperDrift, helperText } from './helperDrift.js';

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
});
