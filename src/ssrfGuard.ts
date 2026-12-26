/**
 * SSRF guard for upstream MCP URLs. The conduit lives on the internal
 * Docker network next to amalit-server, Postgres, and the other capability
 * tools — a registered URL must never become a probe into them. Core
 * validates registrations too, but this tool is standalone and cannot
 * assume a well-behaved caller (defense in depth).
 *
 * Approach: resolve the hostname and refuse when ANY resolved address is
 * private/loopback/link-local/reserved, unless MCP_ALLOW_PRIVATE_NETWORKS
 * is set (dev + tests). The checked addresses are returned, and
 * upstreamConnection.ts dials only those, so the name is not resolved again
 * between the check and the connection.
 */
import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { allowPrivateNetworks } from './config.js';
import { PrivateNetworkBlockedError, UpstreamUnreachableError, ValidationError } from './errors.js';

/** True for IPv4 addresses in private/loopback/link-local/reserved ranges. */
function isPrivateV4(addr: string): boolean {
  const octets = addr.split('.').map(Number);
  if (octets.length !== 4 || octets.some((o) => Number.isNaN(o))) return true; // malformed → refuse
  const [a, b] = octets;
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10.0.0.0/8
    a === 127 || // 127.0.0.0/8
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 (CGNAT)
    (a === 169 && b === 254) || // 169.254.0.0/16 (link-local / cloud metadata)
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 (Docker default nets live here)
    (a === 192 && b === 168) || // 192.168.0.0/16
    (a === 192 && b === 0) || // 192.0.0.0/24 + 192.0.2.0/24 (special/test)
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 (benchmarking)
    a >= 224 // multicast + reserved + broadcast
  );
}

/**
 * Decode an IPv6 literal to its 16 octets, or null when unparseable.
 *
 * String matching on IPv6 text is a trap: `new URL()` canonicalizes
 * `::ffff:127.0.0.1` to the hex form `::ffff:7f00:1`, so any regex keyed on
 * the dotted-quad shape silently misses it (CVE-class SSRF bypass). We work
 * on the decoded bytes instead — the one representation an attacker cannot
 * reshape. Handles `::` compression, embedded dotted-quad in the low 32
 * bits, and zone ids.
 */
function ipv6ToBytes(addr: string): number[] | null {
  let s = addr.toLowerCase();
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone); // drop the scope id (fe80::1%eth0)

  const halves = s.split('::');
  if (halves.length > 2) return null; // at most one '::'

  const parseGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const tokens = part.split(':');
    const bytes: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        // Embedded IPv4 — only legal as the final group (low 32 bits).
        if (i !== tokens.length - 1) return null;
        const octets = tok.split('.');
        if (octets.length !== 4) return null;
        for (const o of octets) {
          if (!/^\d{1,3}$/.test(o)) return null;
          const n = Number(o);
          if (n > 255) return null;
          bytes.push(n);
        }
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        const n = parseInt(tok, 16);
        bytes.push((n >> 8) & 0xff, n & 0xff);
      }
    }
    return bytes;
  };

  const head = parseGroups(halves[0]);
  if (head === null) return null;
  if (halves.length === 2) {
    const tail = parseGroups(halves[1]);
    if (tail === null) return null;
    const missing = 16 - head.length - tail.length;
    if (missing < 0) return null; // '::' must stand for at least one zero group
    return [...head, ...new Array(missing).fill(0), ...tail];
  }
  return head.length === 16 ? head : null; // no '::' → must be fully specified
}

/**
 * The IPv4 addresses an IPv6 address carries, read from its 16 bytes, or null
 * when it carries none. Every embedding form goes through here, so each is
 * judged by the same IPv4 rules:
 *
 * - `::ffff:0:0/96` IPv4-mapped, and `::ffff:0:0:0/96` SIIT IPv4-translated
 *   (RFC 2765): the low 32 bits.
 * - `::/96` IPv4-compatible (deprecated): the low 32 bits. `::` and `::1` fall
 *   here too, as 0.0.0.0 and 0.0.0.1, both refused by the 0.0.0.0/8 rule.
 * - `64:ff9b::/96` NAT64 well-known prefix (RFC 6052): the low 32 bits.
 * - `2002::/16` 6to4 (RFC 3056): bytes 2-5.
 * - `2001:0000::/32` Teredo (RFC 4380): the server (bytes 4-7) AND the client
 *   (bytes 12-15, bit-inverted); a caller judges every address returned.
 *
 * Local-use NAT64 (`64:ff9b:1::/48`) is not here: its operator chooses where
 * the IPv4 sits, so the guard refuses the prefix instead.
 *
 * `b` must be the 16 bytes of an IPv6 address: any other length throws a
 * RangeError instead of reading at the wrong offsets.
 *
 * Kept VERBATIM in both tools (amatool-mcp `src/ssrfGuard.ts`, amatool-webfetch
 * `src/guard.ts`), so the two guards read embedded IPv4 by one rule (spec
 * QVY = A: judge the address inside). `npm run check:helper-drift` compares
 * this copy with the other tool's in CI. Change both or neither.
 */
export function embeddedIpv4s(b: readonly number[]): string[] | null {
  if (b.length !== 16) throw new RangeError(`embeddedIpv4s needs the 16 bytes of an IPv6 address, not ${b.length}`);
  const zeros = (from: number, to: number): boolean => b.slice(from, to).every((x) => x === 0);
  const v4 = (at: number, invert = 0): string => b.slice(at, at + 4).map((x) => x ^ invert).join('.');

  if (zeros(0, 10) && b[10] === 0xff && b[11] === 0xff) return [v4(12)]; // ::ffff:0:0/96 mapped
  if (zeros(0, 8) && b[8] === 0xff && b[9] === 0xff && zeros(10, 12)) return [v4(12)]; // ::ffff:0:0:0/96 SIIT
  if (zeros(0, 12)) return [v4(12)]; // ::/96 compatible, incl. :: and ::1
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zeros(4, 12)) return [v4(12)]; // 64:ff9b::/96 NAT64
  if (b[0] === 0x20 && b[1] === 0x02) return [v4(2)]; // 2002::/16 6to4
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return [v4(4), v4(12, 0xff)]; // 2001::/32 Teredo
  return null;
}

/**
 * True for IPv6 addresses that are link-local, unique-local, site-local,
 * local-use NAT64 or multicast, or that embed a private IPv4 (see
 * `embeddedIpv4s`).
 */
function isPrivateV6(addr: string): boolean {
  const b = ipv6ToBytes(addr);
  if (b === null || b.length !== 16) return true; // unparseable → refuse

  // fe80::/10 link-local
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true;
  // fec0::/10 site-local: deprecated (RFC 3879) but still routed by some hosts;
  // it embeds no IPv4, so it is refused outright (hadron-internal#172)
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true;
  // fc00::/7 unique-local
  if ((b[0] & 0xfe) === 0xfc) return true;
  // 64:ff9b:1::/48 local-use NAT64 (RFC 8215): local by definition, and the
  // IPv4's position is the operator's choice, so refused outright (hadron-internal#172)
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b[4] === 0x00 && b[5] === 0x01) return true;
  // ff00::/8 multicast, every scope (cor:api:130:02 "multicast/reserved"; hadron-internal#166)
  if (b[0] === 0xff) return true;

  // mapped, SIIT, compatible, NAT64, 6to4, Teredo → judge every embedded IPv4
  const embedded = embeddedIpv4s(b);
  if (embedded !== null) return embedded.some((v4) => isPrivateV4(v4));

  return false;
}

/** True when a single literal or resolved address is private in its family. */
export function isPrivateAddress(addr: string): boolean {
  const family = isIP(addr);
  if (family === 4) return isPrivateV4(addr);
  if (family === 6) return isPrivateV6(addr);
  return true; // not an IP at all → refuse
}

/** A URL the guard admits, with the addresses it checked: the only ones to connect to. */
export interface AllowedUpstream {
  url: URL;
  /** Null when private networks are allowed: nothing was resolved or checked. */
  addresses: LookupAddress[] | null;
}

/**
 * Validate an upstream MCP URL and enforce the private-network policy.
 * Throws ValidationError / PrivateNetworkBlockedError / UpstreamUnreachableError.
 */
export async function assertAllowedUpstream(raw: string): Promise<AllowedUpstream> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError('url must be an absolute URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ValidationError('url must be http(s)');
  }
  if (url.username || url.password) {
    throw new ValidationError('url must not embed credentials — use headers');
  }
  if (allowPrivateNetworks()) return { url, addresses: null };

  const host = url.hostname.replace(/^\[|\]$/g, ''); // strip IPv6 brackets
  let addresses: LookupAddress[];
  if (isIP(host)) {
    addresses = [{ address: host, family: isIP(host) }];
  } else {
    try {
      addresses = await lookup(host, { all: true, verbatim: true });
    } catch (err) {
      throw new UpstreamUnreachableError(`DNS lookup failed for ${host}: ${String((err as Error)?.message ?? err)}`);
    }
  }
  if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) {
    throw new PrivateNetworkBlockedError(url.hostname);
  }
  return { url, addresses };
}
