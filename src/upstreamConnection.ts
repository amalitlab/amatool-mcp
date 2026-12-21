/**
 * The connections of one upstream session: the `fetch` the MCP transport uses.
 *
 * Every request, and every redirect it leads to, goes only to an address the guard has checked: the socket dials the
 * checked addresses and never asks DNS again, while the Host header and the TLS server name keep the original name
 * (hrn:node:hadronmemory.com:specs:cor:api:130:02, as amatool-webfetch does). That is why redirects are followed here, one
 * at a time, and not by the platform's fetch.
 *
 * The registered headers are added here too, and not by the transport, so a request that has left the registered origin
 * does not hold them at all.
 */
import type { LookupAddress } from 'node:dns';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici';
import { PrivateNetworkBlockedError, UpstreamUnreachableError } from './errors.js';
import { assertAllowedUpstream, type AllowedUpstream } from './ssrfGuard.js';

/** How many redirects one request may take. */
const MAX_REDIRECTS = 5;

/** The transport's own value of these wins over a registered one, as it always has. */
const PROTOCOL_HEADERS = new Set(['accept', 'content-type', 'last-event-id']);

/** What describes a body; dropped with it when a redirect turns a POST into a GET. */
const BODY_HEADERS = ['content-encoding', 'content-language', 'content-length', 'content-location', 'content-type'];

export interface UpstreamConnection {
  fetch: FetchLike;
  /** End every connection of the session. Never throws. */
  close: () => Promise<void>;
}

/** An agent that dials only these addresses. Without addresses (private networks allowed) names resolve as usual. */
function agentFor(addresses: LookupAddress[] | null): Agent {
  if (!addresses) return new Agent();
  return new Agent({
    connect: {
      lookup: (_hostname, options, callback) => {
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      },
    },
  });
}

/**
 * Whether the registered headers may go to `url`: the registered origin itself, or its https form (any port, same host
 * name) when it was registered with http. Decided by the project lead, 2026-12-21.
 */
function mayCarryRegisteredHeaders(registered: URL, url: URL): boolean {
  if (url.origin === registered.origin) return true;
  return registered.protocol === 'http:' && url.protocol === 'https:' && url.hostname === registered.hostname;
}

/** Check a redirect's target like a registered URL. A refusal names the registered server and repeats nothing of the reply. */
async function checkRedirect(registered: URL, from: URL, location: string): Promise<AllowedUpstream> {
  let target: string;
  try {
    target = new URL(location, from).href;
  } catch {
    throw new UpstreamUnreachableError('it redirected to a malformed URL');
  }
  try {
    return await assertAllowedUpstream(target);
  } catch (err) {
    if (err instanceof PrivateNetworkBlockedError) throw new PrivateNetworkBlockedError(registered.hostname, { redirected: true });
    throw new UpstreamUnreachableError('it redirected to a URL that is not allowed or does not resolve');
  }
}

/** Open the connections of one session with a registered server that the guard has already checked. */
export function openUpstreamConnection(
  registered: AllowedUpstream,
  registeredHeaders: Record<string, string> = {},
): UpstreamConnection {
  // One agent per origin, so a session reuses its connections. The addresses are the ones checked first for that origin.
  const agents = new Map<string, Agent>();

  const agentOf = ({ url, addresses }: AllowedUpstream): Agent => {
    let agent = agents.get(url.origin);
    if (!agent) {
      agent = agentFor(addresses);
      agents.set(url.origin, agent);
    }
    return agent;
  };

  const guardedFetch: FetchLike = async (requested, init = {}) => {
    // Only the registered URL has been checked, and only it may receive the registered headers.
    if (String(requested) !== registered.url.href) throw new Error('the transport asked for a URL that is not the registered one');
    const protocolHeaders = new Headers(init.headers);
    let method = init.method ?? 'GET';
    let body = init.body as UndiciRequestInit['body'];
    let hop = registered;
    let withRegistered = true;

    for (let redirects = 0; ; redirects += 1) {
      // Once a request has left the registered server, no later hop gets the registered headers back.
      withRegistered &&= mayCarryRegisteredHeaders(registered.url, hop.url);
      const headers = new Headers(protocolHeaders);
      if (withRegistered) {
        for (const [name, value] of new Headers(registeredHeaders)) {
          if (!(PROTOCOL_HEADERS.has(name) && headers.has(name))) headers.set(name, value);
        }
      }

      const response = await undiciFetch(hop.url, {
        method,
        headers: [...headers],
        body,
        signal: init.signal,
        redirect: 'manual',
        dispatcher: agentOf(hop),
      });

      const location = [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get('location') : null;
      if (location === null) return response as unknown as Response;

      await response.body?.cancel().catch(() => {});
      if (redirects === MAX_REDIRECTS) throw new UpstreamUnreachableError('too many redirects');
      hop = await checkRedirect(registered.url, hop.url, location);
      // As the fetch standard has it: 303 asks for a GET, and 301 and 302 turn a POST into one.
      if ((response.status === 303 && method !== 'HEAD') || (response.status < 303 && method === 'POST')) {
        method = 'GET';
        body = undefined;
        for (const name of BODY_HEADERS) protocolHeaders.delete(name);
      }
    }
  };

  return {
    fetch: guardedFetch,
    close: async () => {
      await Promise.all([...agents.values()].map((agent) => agent.destroy().catch(() => {})));
    },
  };
}
