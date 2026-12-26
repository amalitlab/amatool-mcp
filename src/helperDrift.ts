/**
 * The drift check for `embeddedIpv4s`, the helper amatool-mcp (`src/ssrfGuard.ts`) and amatool-webfetch
 * (`src/guard.ts`) carry verbatim. `npm run check:helper-drift` (scripts/check-helper-drift.ts, a CI step)
 * compares this tool's copy with the other tool's: the JSDoc block and the function, character for character.
 * This file is identical in both tools.
 */

/** The helper both tools carry. */
export const HELPER_NAME = 'embeddedIpv4s';

/**
 * The helper's text in a source file: the JSDoc block right above `export function embeddedIpv4s(` and the
 * function, up to the first line that is a lone `}`. Throws when the function, its JSDoc or its end is missing,
 * so a renamed or reshaped helper fails the check loudly instead of comparing nothing.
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
