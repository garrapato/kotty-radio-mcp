// @ts-check
import { describe, it, expect } from 'vitest';
import { isSupportedNode } from '../../src/checkNode.js';

describe('isSupportedNode', () => {
  it.each([
    ['20.18.1', false],
    ['22.12.0', false],
    ['22.18.9', false],
    ['22.19.0', true],
    ['v22.23.2', true],
    ['23.0.0', true],
    ['24.1.0', true],
  ])('%s -> %s', (v, ok) => {
    expect(isSupportedNode(v)).toBe(ok);
  });

  it('the running Node is supported (tests would not run otherwise)', () => {
    expect(isSupportedNode(process.versions.node)).toBe(true);
  });
});
