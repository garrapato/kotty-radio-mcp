// @ts-check
import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../../src/logger.js';

function memoryStream() {
  /** @type {string[]} */
  const lines = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  return { stream, lines };
}

describe('createLogger', () => {
  it('redacts tokens and authorization headers', () => {
    const { stream, lines } = memoryStream();
    const log = createLogger({ level: 'info', destination: stream });
    log.info(
      {
        token: 'secret-1',
        session: { token: 'secret-2' },
        headers: { authorization: 'Bearer s3' },
      },
      'hello',
    );
    const out = lines.join('');
    expect(out).not.toMatch(/secret-1|secret-2|s3/);
    expect(out).toMatch(/\[REDACTED\]/);
  });

  it('respects the level', () => {
    const { stream, lines } = memoryStream();
    const log = createLogger({ level: 'warn', destination: stream });
    log.info('hidden');
    log.warn('shown');
    expect(lines).toHaveLength(1);
  });

  it('never writes to stdout from the entrypoint', () => {
    const entry = fileURLToPath(new URL('../../src/index.js', import.meta.url));
    const res = spawnSync(process.execPath, [entry], {
      env: { PATH: process.env.PATH, LOG_LEVEL: 'debug', HTTP_PORT: '0' },
      cwd: fileURLToPath(new URL('../../test', import.meta.url)),
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(res.stdout).toBe('');
    expect(res.stderr).toMatch(/kotty-radio-mcp starting/);
  });
});
