/**
 * Where a session connects, and what it sends there (amatool-mcp#7). Real sessions against real servers, over the pretend
 * network of ./test/network.ts, with the private-network check ON:
 *   - every connection goes to an address the guard checked, redirect hops included
 *   - upstreams that redirect, or that have several addresses or IPv6, keep working
 *   - registered headers stay with the registered origin, or its https form
 */
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import type { RequestListener } from 'node:http';
import { fixtureApp } from './test/fixtureServer.js';
import { installTestNetwork, type TestNetwork } from './test/network.js';
import { redirectTo, startRecordingServer, type RecordingServer } from './test/recordingServer.js';
import { assertAllowedUpstream } from './ssrfGuard.js';
import { callUpstreamTool, listUpstreamTools } from './upstream.js';
import { openUpstreamConnection } from './upstreamConnection.js';

const PUBLIC_A = '203.0.113.10';
const PUBLIC_B = '203.0.113.20';
const DEAD = '203.0.113.99';
/** What the server inside the private network answers; it must never reach a caller. */
const INSIDE = 'inside-marker';

const inside: RequestListener = (req, res) => {
  req.resume();
  res.writeHead(403, { 'content-type': 'text/plain' }).end(INSIDE);
};

let network: TestNetwork;
let servers: RecordingServer[];
let previousOverride: string | undefined;

async function serve(answer: RequestListener, tls?: { key: string; cert: string }): Promise<RecordingServer> {
  const server = await startRecordingServer(answer, tls);
  servers.push(server);
  return server;
}

/** The typed error a call fails with. */
async function failure(call: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await call;
  } catch (err) {
    return { code: (err as { code: string }).code, message: (err as Error).message };
  }
  throw new Error('expected the call to fail');
}

beforeEach(() => {
  previousOverride = process.env.MCP_ALLOW_PRIVATE_NETWORKS;
  process.env.MCP_ALLOW_PRIVATE_NETWORKS = 'false';
  servers = [];
  network = installTestNetwork();
  network.names['a.test'] = [PUBLIC_A];
  network.names['b.test'] = [PUBLIC_B];
  network.names['private.test'] = ['127.0.0.1'];
});

afterEach(async () => {
  network.restore();
  if (previousOverride === undefined) delete process.env.MCP_ALLOW_PRIVATE_NETWORKS;
  else process.env.MCP_ALLOW_PRIVATE_NETWORKS = previousOverride;
  await Promise.all(servers.map((s) => s.close()));
});

describe('a connection goes only to an address the guard checked', () => {
  it('when the name answers differently the second time', async () => {
    const upstream = await serve(fixtureApp());
    network.names['rebind.test'] = (asked) => (asked === 0 ? [PUBLIC_A] : ['127.0.0.1']);
    const tools = await listUpstreamTools({ url: `http://rebind.test:${upstream.port}/mcp` }).catch(() => []);
    expect(new Set(network.dialled)).toEqual(new Set([PUBLIC_A]));
    expect(tools).toHaveLength(2);
    expect(upstream.requests[0].headers.host).toBe(`rebind.test:${upstream.port}`);
  });

  describe.each([301, 302, 303, 307, 308])('when the server answers %i', (status) => {
    it.each(['127.0.0.1', '[::ffff:127.0.0.1]', 'private.test'])('towards %s', async (host) => {
      const target = await serve(inside);
      const front = await serve(redirectTo(status, `http://${host}:${target.port}/chosen-path`));
      const error = await failure(listUpstreamTools({ url: `http://a.test:${front.port}/mcp` }));
      expect(target.requests).toEqual([]);
      expect(new Set(network.dialled)).toEqual(new Set([PUBLIC_A]));
      expect(error.code).toBe('private_network_blocked');
      // The caller learns that the registered server redirected, and nothing the reply said.
      expect(error.message).toContain('a.test');
      for (const said of [INSIDE, 'chosen-path', String(target.port), 'private.test', '127.0.0.1', '7f00']) {
        expect(error.message).not.toContain(said);
      }
    });
  });

  it('at the end of a chain of allowed redirects', async () => {
    const target = await serve(inside);
    const third = await serve(redirectTo(307, `http://127.0.0.1:${target.port}/`));
    const second = await serve(redirectTo(308, `http://a.test:${third.port}/`));
    const first = await serve(redirectTo(307, `http://b.test:${second.port}/`));
    const error = await failure(listUpstreamTools({ url: `http://a.test:${first.port}/mcp` }));
    expect(error.code).toBe('private_network_blocked');
    expect([first, second, third].map((s) => s.requests.length)).toEqual([1, 1, 1]);
    expect(target.requests).toEqual([]);
  });

  it('when one of a redirect target\'s addresses is private', async () => {
    network.names['mixed.test'] = [PUBLIC_B, '127.0.0.1'];
    const target = await serve(fixtureApp());
    const front = await serve(redirectTo(307, `http://mixed.test:${target.port}/mcp`));
    const error = await failure(listUpstreamTools({ url: `http://a.test:${front.port}/mcp` }));
    expect(error.code).toBe('private_network_blocked');
    expect(target.requests).toEqual([]);
  });

  it('on a request later in the session', async () => {
    const target = await serve(inside);
    const app = fixtureApp();
    let posts = 0;
    // initialize and initialized are answered; the tool call itself is redirected.
    const front = await serve((req, res) =>
      req.method === 'POST' && ++posts > 2 ? redirectTo(307, `http://127.0.0.1:${target.port}/`)(req, res) : app(req, res),
    );
    const error = await failure(callUpstreamTool({ url: `http://a.test:${front.port}/mcp` }, 'echo', { text: 'x' }));
    expect(posts).toBe(3);
    expect(error.code).toBe('private_network_blocked');
    expect(target.requests).toEqual([]);
  });

  it('on the optional event stream, without failing the call', async () => {
    const target = await serve(inside);
    const app = fixtureApp();
    let posts = 0;
    const front = await serve((req, res) => {
      if (req.method === 'GET') return redirectTo(302, `http://127.0.0.1:${target.port}/`)(req, res);
      // Hold the tool call back, so the session is still open while the stream's redirect is judged.
      if (++posts === 3) return void setTimeout(() => app(req, res), 200);
      return app(req, res);
    });
    const result = await callUpstreamTool({ url: `http://a.test:${front.port}/mcp` }, 'echo', { text: 'x' });
    expect(result.content).toEqual([{ type: 'text', text: 'echo:x' }]);
    expect(front.requests.map((r) => r.method)).toContain('GET');
    expect(target.requests).toEqual([]);
  });

  it('and a redirect to a URL that could not be registered is refused', async () => {
    const target = await serve(fixtureApp());
    for (const location of [`ftp://b.test:${target.port}/mcp`, `http://user:pw@b.test:${target.port}/mcp`, 'http://[bad/']) {
      const front = await serve(redirectTo(307, location));
      const error = await failure(listUpstreamTools({ url: `http://a.test:${front.port}/mcp` }));
      expect(error.code, location).toBe('upstream_unreachable');
      expect(error.message).not.toContain('b.test');
    }
    expect(target.requests).toEqual([]);
  });

  it('and a redirect to a name that does not exist is unreachable, without repeating the name', async () => {
    const front = await serve(redirectTo(307, 'http://nowhere.test/mcp'));
    const error = await failure(listUpstreamTools({ url: `http://a.test:${front.port}/mcp` }));
    expect(error.code).toBe('upstream_unreachable');
    expect(error.message).not.toContain('nowhere.test');
  });
});

describe('what a caller learns of a redirect that fails', () => {
  it('names neither the target nor its address when the target refuses the connection', async () => {
    network.names['dead.test'] = [DEAD];
    const front = await serve(redirectTo(307, 'http://dead.test:4321/chosen-path'));
    const error = await failure(listUpstreamTools({ url: `http://a.test:${front.port}/mcp` }));
    expect(network.dialled).toContain(DEAD);
    expect(error.code).toBe('upstream_unreachable');
    for (const said of ['dead.test', DEAD, '127.0.0.99', '4321', 'chosen-path']) expect(error.message).not.toContain(said);
  });
});

describe('the connection of a session', () => {
  it('opens nothing more when the session ends while a redirect is being checked', async () => {
    const target = await serve(fixtureApp());
    const front = await serve(redirectTo(307, `http://b.test:${target.port}/mcp`));
    const session = new AbortController();
    network.names['b.test'] = () => {
      session.abort();
      return [PUBLIC_B];
    };
    const url = `http://a.test:${front.port}/mcp`;
    const connection = openUpstreamConnection(await assertAllowedUpstream(url));
    await expect(connection.fetch(url, { signal: session.signal })).rejects.toThrow(/abort/);
    await connection.close();
    expect(target.requests).toEqual([]);
    expect(network.dialled).toEqual([PUBLIC_A]);
  });

  it('refuses any URL but the registered one', async () => {
    const other = await serve(fixtureApp());
    const connection = openUpstreamConnection(await assertAllowedUpstream('http://a.test/mcp'), { 'X-Api-Key': 'k' });
    await expect(connection.fetch(`http://b.test:${other.port}/mcp`)).rejects.toThrow('not the registered one');
    await connection.close();
    expect(network.dialled).toEqual([]);
  });
});

describe('upstreams that worked keep working', () => {
  it.each([307, 308])('one that redirects to another public server with %i', async (status) => {
    const target = await serve(fixtureApp());
    const front = await serve(redirectTo(status, `http://b.test:${target.port}/mcp`));
    const result = await callUpstreamTool({ url: `http://a.test:${front.port}/mcp` }, 'echo', { text: 'x' });
    expect(result).toEqual({ isError: false, content: [{ type: 'text', text: 'echo:x' }] });
    expect(new Set(network.dialled)).toEqual(new Set([PUBLIC_A, PUBLIC_B]));
  });

  it('one that redirects to a relative URL', async () => {
    const app = fixtureApp();
    const front = await serve((req, res) => (req.url === '/old' ? redirectTo(308, '/mcp')(req, res) : app(req, res)));
    expect(await listUpstreamTools({ url: `http://a.test:${front.port}/old` })).toHaveLength(2);
  });

  it.each([301, 302, 303])('a %i still turns the POST into a GET without a body', async (status) => {
    const target = await serve((req, res) => {
      req.resume();
      res.writeHead(404).end();
    });
    const front = await serve(redirectTo(status, `http://b.test:${target.port}/moved`));
    await failure(listUpstreamTools({ url: `http://a.test:${front.port}/mcp` }));
    expect(target.requests).toHaveLength(1);
    expect(target.requests[0]).toMatchObject({ method: 'GET', path: '/moved' });
    expect(target.requests[0].headers['content-type']).toBeUndefined();
    expect(target.requests[0].headers['content-length']).toBeUndefined();
  });

  it('one whose first address does not answer', async () => {
    const upstream = await serve(fixtureApp());
    network.names['many.test'] = [DEAD, PUBLIC_A];
    expect(await listUpstreamTools({ url: `http://many.test:${upstream.port}/mcp` })).toHaveLength(2);
  });

  it('one with an IPv6 address, by name and as a literal', async () => {
    const upstream = await serve(fixtureApp());
    network.names['six.test'] = ['2001:db8::10'];
    expect(await listUpstreamTools({ url: `http://six.test:${upstream.port}/mcp` })).toHaveLength(2);
    expect(await listUpstreamTools({ url: `http://[2001:db8::10]:${upstream.port}/mcp` })).toHaveLength(2);
    expect(new Set(network.dialled)).toEqual(new Set(['2001:db8::10']));
  });

  it('a private one, redirects included, with MCP_ALLOW_PRIVATE_NETWORKS on', async () => {
    process.env.MCP_ALLOW_PRIVATE_NETWORKS = 'true';
    const target = await serve(fixtureApp());
    const front = await serve(redirectTo(307, `http://127.0.0.1:${target.port}/mcp`));
    expect(await listUpstreamTools({ url: `http://private.test:${front.port}/mcp` })).toHaveLength(2);
  });
});

describe('a session cleans up after itself', () => {
  it('an endless redirect ends typed', async () => {
    let port = 0;
    const loop = await serve((req, res) => redirectTo(307, `http://a.test:${port}/again`)(req, res));
    port = loop.port;
    const error = await failure(listUpstreamTools({ url: `http://a.test:${port}/mcp` }));
    expect(error.code).toBe('upstream_unreachable');
    expect(loop.requests).toHaveLength(6); // the request and five redirects
  });

  it('leaves no connection open, after a success and after a failure', async () => {
    const good = await serve(fixtureApp());
    const front = await serve(redirectTo(307, `http://b.test:${good.port}/mcp`));
    const refused = await serve(redirectTo(307, 'http://127.0.0.1:1/'));
    await listUpstreamTools({ url: `http://a.test:${front.port}/mcp` });
    await failure(listUpstreamTools({ url: `http://a.test:${refused.port}/mcp` }));
    await expect.poll(async () => Promise.all([good, front, refused].map((s) => s.openConnections()))).toEqual([0, 0, 0]);
  });
});

describe('registered headers', () => {
  const headers = { Authorization: 'Bearer registered', 'X-Api-Key': 'registered-key' };
  const carried = (server: RecordingServer) =>
    server.requests.map((r) => [r.headers.authorization ?? null, r.headers['x-api-key'] ?? null]);
  const every = (server: RecordingServer, value: [string, string] | [null, null]) => {
    expect(server.requests.length).toBeGreaterThan(2); // a whole session, not only its first request
    expect(carried(server)).toEqual(server.requests.map(() => value));
  };
  const SENT: [string, string] = ['Bearer registered', 'registered-key'];
  const NOT_SENT: [null, null] = [null, null];

  const certificate = inject('certificate');

  it('go to the registered server, and follow a redirect on it', async () => {
    const app = fixtureApp();
    const front = await serve((req, res) => (req.url === '/old' ? redirectTo(307, '/mcp')(req, res) : app(req, res)));
    await listUpstreamTools({ url: `http://a.test:${front.port}/old`, headers });
    every(front, SENT);
  });

  it('do not follow a redirect to another host; the session still works there', async () => {
    const target = await serve(fixtureApp());
    const front = await serve(redirectTo(307, `http://b.test:${target.port}/mcp`));
    expect(await listUpstreamTools({ url: `http://a.test:${front.port}/mcp`, headers })).toHaveLength(2);
    every(front, SENT);
    every(target, NOT_SENT);
    expect(target.requests[0].headers.accept).toContain('text/event-stream');
  });

  it('do not follow a redirect to another port of the same host', async () => {
    const target = await serve(fixtureApp());
    const front = await serve(redirectTo(307, `http://a.test:${target.port}/mcp`));
    await listUpstreamTools({ url: `http://a.test:${front.port}/mcp`, headers });
    every(target, NOT_SENT);
  });

  it('follow a redirect from http to https on the same host name, under that name', async () => {
    const target = await serve(fixtureApp(), certificate);
    const front = await serve(redirectTo(308, `https://a.test:${target.port}/mcp`));
    expect(await listUpstreamTools({ url: `http://a.test:${front.port}/mcp`, headers })).toHaveLength(2);
    every(target, SENT);
    expect(target.requests[0].servername).toBe('a.test');
    expect(target.requests[0].headers.host).toBe(`a.test:${target.port}`);
  });

  it('do not follow a redirect from https to another https port of the same host', async () => {
    const target = await serve(fixtureApp(), certificate);
    const front = await serve(redirectTo(308, `https://a.test:${target.port}/mcp`), certificate);
    await listUpstreamTools({ url: `https://a.test:${front.port}/mcp`, headers });
    every(target, NOT_SENT);
  });

  it('do not follow a redirect from http to https on another host name', async () => {
    const target = await serve(fixtureApp(), certificate);
    const front = await serve(redirectTo(308, `https://b.test:${target.port}/mcp`));
    expect(await listUpstreamTools({ url: `http://a.test:${front.port}/mcp`, headers })).toHaveLength(2);
    every(target, NOT_SENT);
  });

  it('do not follow a redirect from https to http on the same host name', async () => {
    const target = await serve(fixtureApp());
    const front = await serve(redirectTo(308, `http://a.test:${target.port}/mcp`), certificate);
    await listUpstreamTools({ url: `https://a.test:${front.port}/mcp`, headers });
    every(front, SENT);
    every(target, NOT_SENT);
  });

  it('are not picked up again when another host redirects back', async () => {
    const app = fixtureApp();
    let back = '';
    const other = await serve((req, res) => redirectTo(307, back)(req, res));
    const front = await serve((req, res) =>
      req.url === '/mcp' ? app(req, res) : redirectTo(307, `http://b.test:${other.port}/`)(req, res),
    );
    back = `http://a.test:${front.port}/mcp`;
    await listUpstreamTools({ url: `http://a.test:${front.port}/start`, headers });
    for (const request of front.requests) {
      expect(request.headers['x-api-key'], request.path).toBe(request.path === '/start' ? 'registered-key' : undefined);
    }
  });

  it('never replace what the protocol itself sends', async () => {
    const target = await serve(fixtureApp());
    const own = { Accept: 'text/plain', 'Content-Type': 'text/plain' };
    expect(await listUpstreamTools({ url: `http://a.test:${target.port}/mcp`, headers: own })).toHaveLength(2);
    expect(target.requests[0].headers['content-type']).toBe('application/json');
  });
});
