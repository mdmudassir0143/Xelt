// Background service worker: a single bundled ES module at dist/background.js.
import { defineConfig } from 'vite';
import { resolve } from 'path';
import { sharedConfig } from './vite.shared';

export default defineConfig({
  ...sharedConfig,
  publicDir: false,
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    target: 'chrome116',
    sourcemap: false,
    minify: true,
    commonjsOptions: { transformMixedEsModules: true },
    rollupOptions: {
      input: resolve(__dirname, 'src/background/index.ts'),
      output: {
        format: 'es',
        entryFileNames: 'background.js',
        inlineDynamicImports: true,
      },
    },
  },
});
