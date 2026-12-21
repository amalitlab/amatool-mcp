/** A plain HTTP or HTTPS server on loopback that records what reaches it. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http, { type IncomingHttpHeaders, type RequestListener } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';

export interface SeenRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  /** The TLS server name, for an HTTPS server. */
  servername?: string | false | null;
}

export interface RecordingServer {
  port: number;
  requests: SeenRequest[];
  openConnections: () => Promise<number>;
  close: () => Promise<void>;
}

/** Start a server that records each request, then answers with `answer`. */
export async function startRecordingServer(
  answer: RequestListener,
  tls?: { key: string; cert: string },
): Promise<RecordingServer> {
  const requests: SeenRequest[] = [];
  const listener: RequestListener = (req, res) => {
    requests.push({
      method: req.method ?? '',
      path: req.url ?? '',
      headers: req.headers,
      ...(tls ? { servername: (req.socket as TLSSocket).servername } : {}),
    });
    answer(req, res);
  };
  const server = tls ? https.createServer(tls, listener) : http.createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    openConnections: () =>
      new Promise((resolve, reject) => server.getConnections((err, count) => (err ? reject(err) : resolve(count)))),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** Answer every request with a redirect. */
export const redirectTo =
  (status: number, location: string): RequestListener =>
  (req, res) => {
    req.resume();
    res.writeHead(status, { location }).end();
  };

/** A throwaway certificate for these names, made at run time so no key is committed. */
export function makeCertificate(names: string[]): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), 'amatool-mcp-cert-'));
  try {
    const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2',
        '-keyout', key, '-out', cert, '-subj', '/CN=amatool-mcp test',
        '-addext', `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}`],
      { stdio: 'ignore' },
    );
    return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
