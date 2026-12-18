// MUST be the first import of the service worker: casper-js-sdk and the x402
// libs expect Node-ish globals (Buffer, process, global) that a SW doesn't have.
import process from 'process';
import { Buffer } from 'buffer';

const g = globalThis as any;
g.global = g.global ?? globalThis;
g.process = g.process ?? process;
g.process.env = g.process.env ?? {};
g.process.browser = true;
g.Buffer = g.Buffer ?? Buffer;
