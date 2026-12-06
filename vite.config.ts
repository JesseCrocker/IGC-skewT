import { defineConfig } from 'vitest/config';

// Relative base so the build works both at https://<user>.github.io/IGC-skewT/
// and from any other static host or subpath.
export default defineConfig({
  base: './',
  build: {
    target: 'es2022',
    sourcemap: true,
    // Ship the bundled dependencies' licence notices (d3 is ISC: the notice must
    // accompany every copy). No leading dot, or the Pages artifact would drop it.
    license: { fileName: 'third-party-licenses.md' },
  },
  test: {
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
  },
});
