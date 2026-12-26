/**
 * hadron-internal#172: the IPv6 forms #166 left out of `isPrivateV6`, and the
 * shared embedded-IPv4 helper (`embeddedIpv4s`) that amatool-webfetch's
 * guard now carries verbatim (hadron-internal#171).
 *
 * - local-use NAT64 `64:ff9b:1::/48` (RFC 8215): refused OUTRIGHT. The
 *   operator picks where in the /48 the IPv4 sits (RFC 6052 /48, /56, /64 or
 *   /96), so the low 32 bits are not reliably the destination, and the prefix
 *   is local-use by definition. A public value in the low 32 bits is still
 *   refused.
 * - SIIT IPv4-translated `::ffff:0:a.b.c.d` (RFC 2765, `::ffff:0:0:0/96`):
 *   judged by the embedded IPv4, like the mapped form.
 * - site-local `fec0::/10` (deprecated, RFC 3879): refused OUTRIGHT. It
 *   embeds no IPv4; it is a non-global scope some hosts still route.
 *
 * The helper itself is pinned in ssrfGuard.embeddedIpv4s.test.ts.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { assertAllowedUpstream, isPrivateAddress } from './ssrfGuard.js';
import { PrivateNetworkBlockedError } from './errors.js';

describe('#172 local-use NAT64 64:ff9b:1::/48 — refused outright', () => {
  it.each([
    '64:ff9b:1::7f00:1', // low 32 bits 127.0.0.1
    '64:ff9b:1::a00:1', // low 32 bits 10.0.0.1
    '64:ff9b:1::808:808', // low 32 bits public 8.8.8.8: still refused (prefix is local-use)
    '64:ff9b:1:808:808::', // RFC 6052 /64 placement of 8.8.8.8
    '64:ff9b:1:ffff:ffff:ffff:ffff:ffff', // top of the /48
    '64:FF9B:1::808:808', // uppercase
    '0064:ff9b:0001:0000:0000:0000:0808:0808', // fully written, leading zeros
  ])('refuses %s', (addr) => {
    expect(isPrivateAddress(addr)).toBe(true);
  });

  it.each([
    '64:ff9b:2::808:808', // just above the /48
    '64:ff9b:0:1::808:808', // inside 64:ff9b::/32 but neither the /96 nor the /48
    // the same, with a private-looking low half: no embedding. Not named by cor:api:130:02, so not refused
    // (hrn:node:hadronmemory.com:specs:cor:api:130:02 names only the /96 and the /48 of 64:ff9b::/32)
    '64:ff9b:0:1::7f00:1',
  ])('leaves the neighbour %s to the other rules (allowed)', (addr) => {
    expect(isPrivateAddress(addr)).toBe(false);
  });
});

describe('#172 SIIT ::ffff:0:0:0/96 — judged by the embedded IPv4', () => {
  it.each([
    '::ffff:0:7f00:1', // 127.0.0.1
    '::ffff:0:127.0.0.1', // dotted
    '::ffff:0:a00:1', // 10.0.0.1
    '::ffff:0:a9fe:a9fe', // 169.254.169.254 metadata
    '::ffff:0:ac11:1', // 172.17.0.1 Docker bridge
    '::FFFF:0:7F00:1', // uppercase
    '0:0:0:0:ffff:0:7f00:1', // uncompressed
  ])('refuses %s (private embedded)', (addr) => {
    expect(isPrivateAddress(addr)).toBe(true);
  });

  it.each([
    '::ffff:0:808:808', // 8.8.8.8
    '::ffff:0:8.8.8.8', // dotted
    '::ffff:0:5db8:d822', // 93.184.216.34
  ])('allows %s (public embedded)', (addr) => {
    expect(isPrivateAddress(addr)).toBe(false);
  });

  it('allows the neighbour ::1:ffff:0:7f00:1 (outside the /96: no embedding)', () => {
    expect(isPrivateAddress('::1:ffff:0:7f00:1')).toBe(false);
  });
});

describe('#172 site-local fec0::/10 — refused outright', () => {
  it.each([
    'fec0::1',
    'fec0::808:808', // a public-looking low 32 bits changes nothing: no embedding
    'fed0:1:2:3::4',
    'feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', // top of the /10
    'FEC0::1', // uppercase
  ])('refuses %s', (addr) => {
    expect(isPrivateAddress(addr)).toBe(true);
  });

  it.each([
    '20c0::1', // second byte 0xc0 matches the /10's mask: only the first-byte check (0xfe) keeps it out
    '26ff::1', // likewise, second byte 0xff
    '2600:c000::1', // public, but its second byte is 0x00: it never reaches the mask, so it pins nothing alone
  ])('allows the public neighbour %s', (addr) => {
    expect(isPrivateAddress(addr)).toBe(false);
  });
});

describe('#172 BLIND points from #9: multicast boundary (allowed side) and non-canonical forms', () => {
  it.each([
    'ff::1', // 0x00ff: not ff00::/8
    'fff::1', // 0x0fff
    'f00::1', // 0x0f00
  ])('allows %s (first byte is not 0xff)', (addr) => {
    expect(isPrivateAddress(addr)).toBe(false);
  });

  it.each([
    'FF02::1', // multicast, uppercase
    '::FFFF:7F00:1', // mapped 127.0.0.1, uppercase
    '0000:0000:0000:0000:0000:ffff:7f00:0001', // mapped, fully written
    '64:FF9B::7F00:1', // NAT64 127.0.0.1, uppercase
    '0064:ff9b:0000:0000:0000:0000:7f00:0001', // NAT64, fully written
    '2002:7F00:0001::', // 6to4 127.0.0.1, uppercase + leading zeros
    '2001:0000:0808:0808:0000:0000:80FF:FFFE', // Teredo, client 127.0.0.1, uppercase
  ])('refuses %s', (addr) => {
    expect(isPrivateAddress(addr)).toBe(true);
  });
});

describe('#172 end to end through assertAllowedUpstream (URL canonicalization)', () => {
  const prev = process.env.MCP_ALLOW_PRIVATE_NETWORKS;
  afterEach(() => {
    // Assigning undefined would store the string 'undefined'.
    if (prev === undefined) delete process.env.MCP_ALLOW_PRIVATE_NETWORKS;
    else process.env.MCP_ALLOW_PRIVATE_NETWORKS = prev;
  });

  it.each([
    'http://[::ffff:0:127.0.0.1]/mcp', // SIIT, dotted: URL rewrites it to hex
    'http://[64:ff9b:1::808:808]/mcp',
    'http://[fec0::1]:8080/mcp',
  ])('blocks %s', async (raw) => {
    process.env.MCP_ALLOW_PRIVATE_NETWORKS = 'false';
    await expect(assertAllowedUpstream(raw)).rejects.toBeInstanceOf(PrivateNetworkBlockedError);
  });

  it('allows a SIIT literal embedding a public IPv4', async () => {
    process.env.MCP_ALLOW_PRIVATE_NETWORKS = 'false';
    const { addresses } = await assertAllowedUpstream('http://[::ffff:0:8.8.8.8]/mcp');
    expect(addresses).toHaveLength(1);
  });
});
