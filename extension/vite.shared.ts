import { resolve } from 'path';
import type { UserConfig } from 'vite';

const nm = (p: string) => resolve(__dirname, 'node_modules', p);

/** Node-builtin polyfills casper-js-sdk / x402 expect in a browser or worker. */
export const sharedConfig: UserConfig = {
  resolve: {
    alias: {
      buffer: nm('buffer/index.js'),
      process: nm('process/browser.js'),
      util: nm('util/util.js'),
    },
  },
  define: {
    global: 'globalThis',
  },
};
