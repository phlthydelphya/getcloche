// A stale JVB_ADVERTISE_IPS makes the bridge advertise an address no peer can reach.
// The smoke test then fails 60s later on a media timeout that reads exactly like a
// decode failure - it cost a false debugging session on 2026-09-20 - so the run is
// stopped before a browser launches.  Pure: the caller supplies the .env text and
// os.networkInterfaces(), which keeps it unit-testable.
function advertiseIpProblem(envText, interfaces) {
  const setting = /^JVB_ADVERTISE_IPS=(.+)$/m.exec(envText)?.[1]?.trim().replace(/^["']|["']$/g, '');
  if (!setting) return null;
  const local = new Set(Object.values(interfaces).flat()
    .filter(address => address.family === 'IPv4' || address.family === 4)
    .map(address => address.address));
  const stale = setting.split(',').map(ip => ip.trim()).filter(ip => ip && !local.has(ip));
  if (stale.length === 0) return null;
  return `JVB_ADVERTISE_IPS=${stale.join(',')} is not an address on this machine ` +
    `(this machine has ${[...local].join(', ') || 'no IPv4 address'}); update .env and recreate the stack`;
}

module.exports = { advertiseIpProblem };
