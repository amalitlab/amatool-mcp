/**
 * A pretend internet for tests. Names answer what the test says, and a public (documentation) address is carried to a
 * server on loopback, so the code under test sees public addresses while no packet leaves the host. `dialled` lists the
 * address each connection was opened to, before it is carried to loopback.
 *
 * It replaces the two resolvers a connection can use (`dns/promises.lookup` and the callback `dns.lookup`) and wraps
 * `net.Socket.connect`, which both plain and TLS connections go through. No code under test is replaced.
 */
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import net, { isIP } from 'node:net';

interface Address {
  address: string;
  family: number;
}

/** A name's addresses, or a function of how many times the name was asked before. */
type Answer = string[] | ((asked: number) => string[]);

export interface TestNetwork {
  names: Record<string, Answer>;
  /** How often each name was asked for. */
  asked: Record<string, number>;
  dialled: string[];
  restore: () => void;
}

/** Nothing listens here: a documentation address with this ending refuses connections. */
const DEAD = '203.0.113.99';

const isDocumentation = (address: string): boolean => address.startsWith('203.0.113.') || address.startsWith('2001:db8:');

/** Install the pretend network; call `restore` when done. */
export function installTestNetwork(): TestNetwork {
  const network: TestNetwork = { names: {}, asked: {}, dialled: [], restore: () => {} };

  const answer = (name: string): Address[] => {
    if (isIP(name)) return [{ address: name, family: isIP(name) }]; // as the real one does; a server's listen() asks this
    const known = network.names[name];
    const before = network.asked[name] ?? 0;
    network.asked[name] = before + 1;
    if (!known) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
    return (typeof known === 'function' ? known(before) : known).map((address) => ({ address, family: isIP(address) }));
  };

  const carry = ({ address, family }: Address): Address => {
    network.dialled.push(address);
    if (address === DEAD) return { address: '127.0.0.99', family: 4 };
    if (isDocumentation(address)) return { address: '127.0.0.1', family: 4 };
    if (address.startsWith('127.')) return { address, family };
    throw new Error(`the test network has no route to ${address}`);
  };

  type LookupCallback = (err: Error | null, address?: string | Address[], family?: number) => void;
  type Lookup = (host: string, options: { all?: boolean }, callback: LookupCallback) => void;

  const fakeLookup = (host: string, optionsOrCallback: { all?: boolean } | LookupCallback, last?: LookupCallback): void => {
    // Node 20's listen() leaves the options out.
    const [options, callback] =
      typeof optionsOrCallback === 'function' ? [{}, optionsOrCallback] : [optionsOrCallback, last as LookupCallback];
    process.nextTick(() => {
      let list: Address[];
      try {
        list = answer(host);
      } catch (err) {
        callback(err as Error);
        return;
      }
      if (options.all) callback(null, list);
      else callback(null, list[0].address, list[0].family);
    });
  };

  const realLookup = dns.lookup;
  const realPromisesLookup = dnsPromises.lookup;
  const realConnect = net.Socket.prototype.connect;

  dns.lookup = fakeLookup as unknown as typeof dns.lookup;
  dnsPromises.lookup = (async (host: string) => answer(host)) as unknown as typeof dnsPromises.lookup;
  syncBuiltinESMExports();

  net.Socket.prototype.connect = function connect(this: net.Socket, ...args: unknown[]) {
    const first = args[0] as unknown;
    if (typeof first !== 'object') throw new Error('the test network only knows connect(options)');
    const options = (Array.isArray(first) ? first[0] : first) as { host?: string; lookup?: Lookup };
    const host = options?.host;
    if (typeof host === 'string') {
      if (isIP(host)) {
        options.host = carry({ address: host, family: isIP(host) }).address;
      } else {
        const lookup = options.lookup ?? fakeLookup;
        options.lookup = (name, lookupOptions, callback) =>
          lookup(name, lookupOptions, (err, address, family) => {
            if (err) return callback(err);
            if (Array.isArray(address)) return callback(null, address.map(carry));
            const carried = carry({ address: address as string, family: family as number });
            return callback(null, carried.address, carried.family);
          });
      }
    }
    return (realConnect as unknown as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;

  network.restore = () => {
    dns.lookup = realLookup;
    dnsPromises.lookup = realPromisesLookup;
    syncBuiltinESMExports();
    net.Socket.prototype.connect = realConnect;
  };
  return network;
}
