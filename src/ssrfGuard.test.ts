/**
 * The SSRF guard is load-bearing — the conduit shares an internal Docker
 * network with core, Postgres, and the other tools, so a registered URL
 * must never resolve to one of them. These pin the decode-the-bytes policy
 * against the address forms an attacker actually reaches for, including the
 * ones `new URL()` canonicalizes into hex (the historic bypass class).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { assertAllowedUpstream, isPrivateAddress } from './ssrfGuard.js';
import { PrivateNetworkBlockedError } from './errors.js';

describe('isPrivateAddress — refused (private/loopback/link-local/embedded-v4)', () => {
  const blocked = [
    // IPv4 literals
    '127.0.0.1',
    '10.0.0.1',
    '172.17.0.1', // Docker default bridge
    '192.168.0.1',
    '169.254.169.254', // cloud metadata
    '100.64.0.1', // CGNAT
    '0.0.0.0',
    // IPv6 loopback / unspecified / link-local / unique-local
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    'fd12:3456::1',
    // IPv4-mapped, dotted form
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    // IPv4-mapped, HEX form — what new URL() actually produces (the bypass)
    '::ffff:7f00:1', // 127.0.0.1
    '::ffff:a9fe:a9fe', // 169.254.169.254
    '::ffff:a00:1', // 10.0.0.1
    '::ffff:c0a8:101', // 192.168.1.1
    // Deprecated IPv4-compatible ::/96 and NAT64 embedding a private v4
    '::7f00:1', // ::127.0.0.1
    '64:ff9b::7f00:1', // NAT64 → 127.0.0.1
    // Multicast ff00::/8 — every scope (cor:api:130:02, hadron-internal#166)
    'ff00::1',
    'ff02::1', // all nodes, link-local
    'ff05::2', // site-local
    'ff0e::1', // global scope: still multicast
    'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
    // 6to4 2002::/16 embeds an IPv4 at bytes 2-5: judge it
    '2002:7f00:1::', // 127.0.0.1
    '2002:a9fe:a9fe::1', // 169.254.169.254
    '2002:0a00:0001::1', // 10.0.0.1
    '2002:c0a8:101::', // 192.168.1.1
    // Teredo 2001:0000::/32: server IPv4 at bytes 4-7, client IPv4 (bit-inverted) at bytes 12-15
    '2001:0:7f00:1:0:0:f7f7:f7f7', // server 127.0.0.1, public client
    '2001:0:808:808:0:0:80ff:fffe', // public server, client !80ff:fefe = 127.0.0.1
    '2001:0:808:808:0:0:f5ff:fffe', // public server, client 10.0.0.1
    // Not an IP at all
    'not-an-ip',
    '',
  ];
  it.each(blocked)('refuses %s', (addr) => {
    expect(isPrivateAddress(addr)).toBe(true);
  });
});

describe('isPrivateAddress — allowed (public)', () => {
  const allowed = [
    '8.8.8.8',
    '1.1.1.1',
    '93.184.216.34', // example.com
    '2606:4700:4700::1111', // Cloudflare
    '2001:4860:4860::8888', // Google
    '::ffff:8.8.8.8', // mapped, but public
    '::ffff:808:808', // mapped 8.8.8.8, hex
    '2002:808:808::1', // 6to4 embedding public 8.8.8.8
    '2001:0:808:808:0:0:f7f7:f7f7', // Teredo, public server 8.8.8.8, client 8.8.8.8
    '2001:db8::1', // documentation prefix next to Teredo: untouched here
    '2001:1::1', // outside 2001:0000::/32
    '2003::1', // next to 2002::/16
    'fe::1', // not ff00::/8 (first byte 0x00fe)
  ];
  it.each(allowed)('allows %s', (addr) => {
    expect(isPrivateAddress(addr)).toBe(false);
  });
});

describe('assertAllowedUpstream — end to end with the override off', () => {
  const prev = process.env.MCP_ALLOW_PRIVATE_NETWORKS;
  afterEach(() => {
    // Assigning undefined would store the string 'undefined'.
    if (prev === undefined) delete process.env.MCP_ALLOW_PRIVATE_NETWORKS;
    else process.env.MCP_ALLOW_PRIVATE_NETWORKS = prev;
  });

  it('blocks an IPv4-mapped-loopback URL that canonicalizes to hex', async () => {
    process.env.MCP_ALLOW_PRIVATE_NETWORKS = 'false';
    await expect(assertAllowedUpstream('http://[::ffff:127.0.0.1]:8080/mcp')).rejects.toBeInstanceOf(
      PrivateNetworkBlockedError,
    );
    await expect(assertAllowedUpstream('http://[::1]/mcp')).rejects.toBeInstanceOf(PrivateNetworkBlockedError);
  });

  it('still allows a public IPv6 literal', async () => {
    process.env.MCP_ALLOW_PRIVATE_NETWORKS = 'false';
    const { url, addresses } = await assertAllowedUpstream('http://[2606:4700:4700::1111]/mcp');
    expect(addresses).toEqual([{ address: '2606:4700:4700::1111', family: 6 }]);
    expect(url.hostname).toBe('[2606:4700:4700::1111]');
  });
});
