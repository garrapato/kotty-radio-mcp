// @ts-check
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Throwaway PKI built with the openssl CLI: root CA -> intermediate CA ->
 * leaf certificates (IP SAN 127.0.0.1) with a configurable AIA URL.
 */
export function createPki() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbmcp-pki-'));
  const f = (/** @type {string} */ name) => path.join(dir, name);
  /** @param {string[]} args */
  const ssl = (args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  const write = (/** @type {string} */ name, /** @type {string} */ text) =>
    fs.writeFileSync(f(name), text);

  const key = (/** @type {string} */ name) =>
    ssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', f(`${name}.key`)]);

  write('ca.ext', 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n');

  /**
   * @param {string} name
   * @param {string} cn
   * @param {string | null} issuer  null = self-signed
   * @param {string} extFile
   */
  function cert(name, cn, issuer, extFile) {
    key(name);
    ssl([
      'req',
      '-new',
      '-sha256',
      '-key',
      f(`${name}.key`),
      '-subj',
      `/CN=${cn}`,
      '-out',
      f(`${name}.csr`),
    ]);
    const signer = issuer
      ? ['-CA', f(`${issuer}.pem`), '-CAkey', f(`${issuer}.key`), '-CAcreateserial']
      : ['-signkey', f(`${name}.key`)];
    ssl([
      'x509',
      '-req',
      '-sha256',
      '-in',
      f(`${name}.csr`),
      ...signer,
      '-days',
      '2',
      '-extfile',
      f(extFile),
      '-out',
      f(`${name}.pem`),
    ]);
    return fs.readFileSync(f(`${name}.pem`), 'utf8');
  }

  const rootPem = cert('root', 'Test Root', null, 'ca.ext');
  const intPem = cert('int', 'Test Intermediate', 'root', 'ca.ext');
  const intDer = ssl(['x509', '-in', f('int.pem'), '-outform', 'DER']);
  cert('other', 'Unrelated CA', null, 'ca.ext');
  const otherCaDer = ssl(['x509', '-in', f('other.pem'), '-outform', 'DER']);
  let n = 0;

  return {
    rootPem,
    intPem,
    intDer,
    otherCaDer,
    /**
     * Leaf for 127.0.0.1 signed by the intermediate.
     *
     * @param {string | null} aiaUrl
     * @returns {{ cert: string, key: string }}
     */
    leaf(aiaUrl) {
      const name = `leaf${(n += 1)}`;
      write(
        `${name}.ext`,
        'basicConstraints=CA:FALSE\nsubjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' +
          (aiaUrl ? `authorityInfoAccess=caIssuers;URI:${aiaUrl}\n` : ''),
      );
      const pem = cert(name, '127.0.0.1', 'int', `${name}.ext`);
      return { cert: pem, key: fs.readFileSync(f(`${name}.key`), 'utf8') };
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
