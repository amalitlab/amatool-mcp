/**
 * hadron-internal#172 (with #171): `embeddedIpv4s`, the one helper every
 * embedding branch of `isPrivateV6` goes through (BLIND point from #9). The
 * same function is carried verbatim in amatool-webfetch `src/guard.ts`.
 */
import { describe, expect, it } from 'vitest';
import { embeddedIpv4s } from './ssrfGuard.js';

/** The 16 bytes of an IPv6 literal, for driving the helper directly. */
function bytes(...groups: number[]): number[] {
  return groups.flatMap((g) => [(g >> 8) & 0xff, g & 0xff]);
}

describe('embeddedIpv4s — the helper shared verbatim with amatool-webfetch', () => {
  it('returns the IPv4 each embedding form carries', () => {
    expect(embeddedIpv4s(bytes(0, 0, 0, 0, 0, 0xffff, 0x7f00, 1))).toEqual(['127.0.0.1']); // mapped
    expect(embeddedIpv4s(bytes(0, 0, 0, 0, 0xffff, 0, 0x0a00, 1))).toEqual(['10.0.0.1']); // SIIT
    expect(embeddedIpv4s(bytes(0, 0, 0, 0, 0, 0, 0x0808, 0x0808))).toEqual(['8.8.8.8']); // compat
    expect(embeddedIpv4s(bytes(0, 0, 0, 0, 0, 0, 0, 1))).toEqual(['0.0.0.1']); // ::1 (compat range)
    expect(embeddedIpv4s(bytes(0x64, 0xff9b, 0, 0, 0, 0, 0xc0a8, 0x0101))).toEqual(['192.168.1.1']); // NAT64
    expect(embeddedIpv4s(bytes(0x2002, 0x0a00, 0x0001, 0, 0, 0, 0, 1))).toEqual(['10.0.0.1']); // 6to4
    // Teredo: server, then client (bit-inverted)
    expect(embeddedIpv4s(bytes(0x2001, 0, 0x0808, 0x0808, 0, 0, 0x80ff, 0xfffe))).toEqual(['8.8.8.8', '127.0.0.1']);
  });

  it('returns null for an address that embeds no IPv4', () => {
    expect(embeddedIpv4s(bytes(0x2606, 0x4700, 0x4700, 0, 0, 0, 0, 0x1111))).toBeNull();
    expect(embeddedIpv4s(bytes(0x64, 0xff9b, 1, 0, 0, 0, 0x0808, 0x0808))).toBeNull(); // local-use NAT64: refused by prefix
    expect(embeddedIpv4s(bytes(0xfec0, 0, 0, 0, 0, 0, 0, 1))).toBeNull(); // site-local
    expect(embeddedIpv4s(bytes(0x2001, 1, 0, 0, 0, 0, 0, 1))).toBeNull(); // outside Teredo's /32
    expect(embeddedIpv4s(bytes(0, 0, 0, 0, 0xffff, 1, 0x7f00, 1))).toBeNull(); // ::ffff:1:0:0, next to SIIT's /96
    expect(embeddedIpv4s(bytes(0, 0, 0, 0, 0xfffe, 0, 0x7f00, 1))).toBeNull(); // ::fffe:0:0:0, next to SIIT's /96
  });

  it('throws on anything but 16 bytes (a short or long array would be read at the wrong offsets)', () => {
    expect(() => embeddedIpv4s(new Array(15).fill(0))).toThrow(RangeError);
    expect(() => embeddedIpv4s(new Array(17).fill(0))).toThrow(RangeError);
    expect(() => embeddedIpv4s([])).toThrow(RangeError);
    expect(embeddedIpv4s(new Array(16).fill(0))).toEqual(['0.0.0.0']);
  });
});
