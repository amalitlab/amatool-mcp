/**
 * Minimal structured-ish logger (mirrors the sibling tools' posture:
 * console with a stable prefix, no logging framework until the platform
 * picks one).
 */

/** Log an informational line. */
export function logInfo(msg: string, ...args: unknown[]): void {
  console.log(`[amatool-mcp] ${msg}`, ...args);
}

/** Log an error line. */
export function logError(msg: string, ...args: unknown[]): void {
  console.error(`[amatool-mcp] ${msg}`, ...args);
}
