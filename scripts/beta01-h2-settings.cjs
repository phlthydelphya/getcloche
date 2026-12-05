#!/usr/bin/env node
'use strict';
// BETA-01 C-4: read the server's HTTP/2 SETTINGS frame off the wire and report whether
// SETTINGS_ENABLE_CONNECT_PROTOCOL (id 0x8, RFC 8441 section 3) is advertised and with what value.
// Raw TLS + frame parse, no HTTP/2 library, so the answer is the bytes, not a library's reading.
//
//   node scripts/beta01-h2-settings.cjs <connect-host> <port> <server-name>
//   node scripts/beta01-h2-settings.cjs 127.0.0.1 443 latch-beta.localhost
//
// Certificate verification is off on purpose: this reads a frame, it does not trust the peer.
// Prints one result line starting "ENABLE_CONNECT_PROTOCOL=".

const tls = require('node:tls');

const NAMES = { 1: 'HEADER_TABLE_SIZE', 2: 'ENABLE_PUSH', 3: 'MAX_CONCURRENT_STREAMS', 4: 'INITIAL_WINDOW_SIZE',
  5: 'MAX_FRAME_SIZE', 6: 'MAX_HEADER_LIST_SIZE', 8: 'ENABLE_CONNECT_PROTOCOL' };

const [host, portArg, serverName] = process.argv.slice(2);
if (!host || !portArg || !serverName) {
  console.error('usage: beta01-h2-settings.cjs <connect-host> <port> <server-name>');
  process.exit(2);
}

const sock = tls.connect({ host, port: Number(portArg), servername: serverName, ALPNProtocols: ['h2'], rejectUnauthorized: false });
let buf = Buffer.alloc(0);
let done = false;
const finish = (code, line) => { if (done) return; done = true; console.log(line); sock.destroy(); process.exit(code); };
const timer = setTimeout(() => finish(1, 'ERROR no SETTINGS frame within 10 s'), 10000);

sock.on('secureConnect', () => {
  console.log(`alpn=${sock.alpnProtocol} tls=${sock.getProtocol()}`);
  if (sock.alpnProtocol !== 'h2') finish(1, `ERROR server did not negotiate h2 (got ${sock.alpnProtocol})`);
  const preface = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n', 'latin1');
  const emptySettings = Buffer.from([0, 0, 0, 4, 0, 0, 0, 0, 0]);
  sock.write(Buffer.concat([preface, emptySettings]));
});
sock.on('data', chunk => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 9) {
    const len = buf.readUIntBE(0, 3);
    if (buf.length < 9 + len) return;
    const type = buf[3];
    const flags = buf[4];
    const payload = buf.subarray(9, 9 + len);
    buf = buf.subarray(9 + len);
    if (type !== 4 || (flags & 1)) continue; // want the server's own SETTINGS, not an ACK
    const seen = {};
    for (let i = 0; i + 6 <= payload.length; i += 6) seen[payload.readUInt16BE(i)] = payload.readUInt32BE(i + 2);
    for (const [id, value] of Object.entries(seen)) console.log(`setting ${NAMES[id] || `0x${Number(id).toString(16)}`}=${value}`);
    clearTimeout(timer);
    finish(0, `ENABLE_CONNECT_PROTOCOL=${seen[8] === undefined ? 'absent (false)' : seen[8] === 1 ? 'true' : `${seen[8]}`}`);
  }
});
sock.on('error', e => finish(1, `ERROR ${e.code || e.message}`));
