import init, { LatchClient } from './pkg/latch_mls.js';

export async function createMlsClient(identity) {
  await init();
  return new LatchClient(new TextEncoder().encode(identity));
}

export function b64encode(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function b64decode(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
