// @ts-check
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Live tests hit the real radio-browser API: only with LIVE=1 (npm run test:live).
    include:
      process.env.LIVE === '1'
        ? ['test/live/**/*.live.test.js']
        : ['test/unit/**/*.test.js', 'test/integration/**/*.test.js'],
    exclude: ['node_modules/**'],
    passWithNoTests: true,
    // Integration tests spawn ffmpeg and stream audio in real time.
    testTimeout: 15_000,
  },
});
