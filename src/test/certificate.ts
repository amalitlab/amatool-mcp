/**
 * Vitest global setup: a throwaway certificate for a.test and b.test, made at run time so no key is committed. The test
 * processes trust it through NODE_EXTRA_CA_CERTS, which Node reads only when a process starts; so it is set here, before
 * they do.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    certificate: { key: string; cert: string };
  }
}

export default function setup(project: TestProject): () => void {
  const dir = mkdtempSync(join(tmpdir(), 'amatool-mcp-cert-'));
  const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2',
      '-keyout', key, '-out', cert, '-subj', '/CN=amatool-mcp test', '-addext', 'subjectAltName=DNS:a.test,DNS:b.test'],
    { stdio: 'ignore' },
  );
  process.env.NODE_EXTRA_CA_CERTS = cert;
  project.provide('certificate', { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') });
  return () => rmSync(dir, { recursive: true, force: true });
}
