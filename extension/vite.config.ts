// Extension pages (popup + options). The background service worker is built
// separately by vite.sw.config.ts so it is ONE self-contained ES module file.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';
import { sharedConfig } from './vite.shared';

export default defineConfig({
  ...sharedConfig,
  plugins: [react()],
  base: './',
  publicDir: 'public',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'chrome116',
    sourcemap: false,
    assetsInlineLimit: 0,
    commonjsOptions: { transformMixedEsModules: true },
    rollupOptions: {
      input: {
        popup: resolve(__dirname, 'popup.html'),
        options: resolve(__dirname, 'options.html'),
      },
    },
  },
});
