#!/usr/bin/env node
// BETA-01 G3 exposure check. Reads the merged compose model on stdin and fails if the beta
// topology is not what the plan says (docs/superpowers/plans/2026-10-05-beta-01.md 1.2, 1.5):
//
//   JVB_ADVERTISE_IPS=192.0.2.1 LATCH_DOMAIN=x.localhost \
//     docker compose --profile '*' -f docker-compose.yml -f deploy/docker-compose.beta.yml config --format json \
//     | node deploy/check-beta-exposure.cjs
//
// Run it with the same -f list and profile selection as `up`. `--profile '*'` makes profile-gated
// services visible to the check (G3-7); the guard also rejects `profiles` on any service.
//
// Prints one line per failed rule, then a summary line. Exit 1 on any failure.
'use strict';

const { schemaCheck, normPath } = require('./check-beta-exposure.policy.cjs');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Vetted constants. Changing any of them is a re-vet event (board: BETA-01 G2/G3).
// Caddyfile = sec-rev-approved G2 file plus the one ruled line `protocols h1 h2` (Alt-Svc option B).
const CADDYFILE_SHA256 = 'ad5977a60cc67b131ea758bb6c8fe11dcede2220ef701c43df07e328f4fffd5b';
const IMAGES = {
  caddy: 'caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d',
  jvb: 'jitsi/jvb:stable-10741@sha256:69bbc3b34d6497fab6c59f1b5696792f0c8f495b188bcb1ab94daa445f255a55',
};
const SERVICES = ['caddy', 'jvb', 'meet-signal'];
// The only mounts allowed, and each is also required (a model missing one fails). caddy: the plan's (1.5 C2)
// Caddyfile read-only and the cert volume. jvb: the base file's custom-jvb.conf, plus the two read-only files
// plan 1.5 C4 (NOLOG-01: bridge logging off, JVM dump files off) adds, logging.properties and videobridge.rc.
// A jvb bind source must be exactly <project>/jvb/<file> (sourceInProject), <project> being where this script
// lives (F-SW-4); a file of the same name from any other directory is refused. The Caddyfile source is pinned
// the same way below (G3-1) and its content by hash.
const ALLOWED_MOUNTS = {
  caddy: [
    { type: 'bind', target: '/etc/caddy/Caddyfile', sourceEndsWith: '/deploy/caddy/Caddyfile', readOnly: true },
    { type: 'volume', target: '/data', source: 'caddy_data' },
  ],
  jvb: [
    { type: 'bind', target: '/config/custom-jvb.conf', sourceInProject: 'jvb/custom-jvb.conf' },
    { type: 'bind', target: '/defaults/logging.properties', sourceInProject: 'jvb/logging.properties', readOnly: true },
    { type: 'bind', target: '/usr/share/jitsi-videobridge/lib/videobridge.rc', sourceInProject: 'jvb/videobridge.rc', readOnly: true },
  ],
  'meet-signal': [],
};

const chunks = [];
process.stdin.on('data', c => chunks.push(c));
process.stdin.on('end', () => {
  const model = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const failures = [];
  const services = model.services || {};
  const need = (cond, msg) => { if (!cond) failures.push(msg); };

  const published = [];
  for (const [name, svc] of Object.entries(services)) {
    for (const p of svc.ports || []) published.push(`${name} ${p.published}/${p.protocol}`);
  }
  const jvbPort = String(services.jvb?.environment?.JVB_PORT ?? '10000');
  const want = [`caddy 443/tcp`, `caddy 80/tcp`, `jvb ${jvbPort}/udp`].sort();
  need(JSON.stringify(published.slice().sort()) === JSON.stringify(want),
    `published ports must be exactly [${want.join(', ')}], got [${published.join(', ')}]`);

  for (const [name, svc] of Object.entries(services)) {
    for (const p of svc.ports || []) {
      need(p.host_ip === '0.0.0.0', `${name} ${p.published}/${p.protocol}: must bind 0.0.0.0 explicitly (IPv4 only, FU-9)`);
    }
  }

  for (const name of ['caddy', 'jvb', 'meet-signal']) {
    need(services[name], `service ${name} missing`);
    need(services[name]?.logging?.driver === 'none', `${name}: logging.driver must be none`);
  }
  // G3-2: the exact vetted reference (tag and digest), not just the shape of a digest.
  for (const [name, image] of Object.entries(IMAGES)) {
    need(services[name]?.image === image, `${name}: image must be exactly ${image}`);
  }
  need(Object.keys(services).sort().join() === SERVICES.slice().sort().join(),
    `services must be exactly [${SERVICES.join(', ')}], got [${Object.keys(services).join(', ')}]`);

  // G3-3 / G3-4: nothing that bypasses the network, the port rules or the container boundary.
  for (const [name, svc] of Object.entries(services)) {
    need(svc.network_mode === undefined, `${name}: network_mode must not be set (host networking bypasses the port rules)`);
    need(!svc.privileged, `${name}: privileged must not be set`);
    need(!(svc.cap_add && svc.cap_add.length), `${name}: cap_add must not be used`);
    need(svc.pid === undefined, `${name}: pid must not be set`);
    need(svc.ipc === undefined, `${name}: ipc must not be set`);
    need(!(svc.devices && svc.devices.length), `${name}: devices must not be used`);
    // G3-5: the image's own command and the vetted mount are the only start path; configs and
    // secrets are another way to carry a host file into the container.
    for (const key of ['command', 'entrypoint', 'configs', 'secrets']) {
      need(svc[key] == null, `${name}: ${key} must not be set (G3-5)`);
    }
    // G3-6: container-boundary options outside the ruled G3-4 list.
    // G3-8: name resolution inside the compose network is Docker's own: no re-mapping of a service
    // name (extra_hosts, links, dns, dns_search) and no network aliases that shadow one.
    for (const key of ['extra_hosts', 'dns', 'dns_search', 'links']) {
      const v = svc[key];
      const empty = v == null || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
      need(empty, `${name}: ${key} must not be set (G3-8)`);
    }
    for (const [net, cfg] of Object.entries(svc.networks || {})) {
      const al = cfg && cfg.aliases;
      need(al == null || (Array.isArray(al) && al.length === 0), `${name}: networks.${net}.aliases must be empty (G3-8)`);
    }
    // G3-9: every service sits on the one project network, nothing else.
    need(JSON.stringify(Object.keys(svc.networks || {})) === JSON.stringify(['default']),
      `${name}: networks must be exactly [default], got [${Object.keys(svc.networks || {}).join(', ')}] (G3-9)`);
    // G3-10: a container name or hostname could shadow a service name in Docker's embedded DNS.
    for (const key of ['container_name', 'hostname']) {
      need(svc[key] == null || svc[key] === '', `${name}: ${key} must not be set (G3-10)`);
    }
    for (const key of ['security_opt', 'userns_mode', 'cgroup', 'cgroup_parent', 'sysctls']) {
      const v = svc[key];
      const empty = v == null || (Array.isArray(v) && v.length === 0) || (v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
      need(empty, `${name}: ${key} must not be set (G3-6)`);
    }
    // G3-7: a profile-gated service is invisible to a plain `up`; nothing here uses profiles.
    need(svc.profiles == null || (Array.isArray(svc.profiles) && svc.profiles.length === 0), `${name}: profiles must not be used (G3-7)`);
  }
  // G3-5: top level configs and secrets (host file carriers) are not used at all.
  for (const key of ['configs', 'secrets']) {
    const v = model[key];
    need(v == null || (typeof v === "object" && Object.keys(v).length === 0), `top level ${key} must not be used (G3-5)`);
  }

  // G3-9: exactly one network, `default`, created by this project: never external, never renamed
  // to an existing network such as `host`.
  const nets = model.networks || {};
  need(JSON.stringify(Object.keys(nets)) === JSON.stringify(['default']), `top level networks must be exactly [default], got [${Object.keys(nets).join(', ')}] (G3-9)`);
  for (const [nn, cfg] of Object.entries(nets)) {
    need(!(cfg && cfg.external), `network ${nn}: external must not be set (G3-9)`);
    need(!cfg || cfg.name == null || cfg.name === `${model.name}_${nn}`, `network ${nn}: name must be the project default, got ${cfg && cfg.name} (G3-9)`);
  }

  for (const [name, svc] of Object.entries(services)) {
    const env = svc.environment || {};
    need(!('GODEBUG' in env), `${name}: GODEBUG must not be set (G2 finding F1)`);
  }

  const caddyIp = services.caddy?.networks?.default?.ipv4_address;
  need(caddyIp, 'caddy: fixed ipv4_address on the default network is required');
  need(services['meet-signal']?.environment?.TRUSTED_PROXIES === caddyIp,
    'meet-signal: TRUSTED_PROXIES must be exactly the caddy address (a single host, never the gateway)');
  const subnet = model.networks?.default?.ipam?.config?.[0]?.subnet;
  need(subnet, 'default network: pinned subnet required');
  // Caddy's fixed address must sit outside the range Docker auto-assigns from, or a container
  // that starts first can take it (seen live: jvb got .2 and caddy failed to start).
  const ipRange = model.networks?.default?.ipam?.config?.[0]?.ip_range;
  const toInt = ip => ip.split('.').reduce((a, o) => a * 256 + Number(o), 0);
  const inCidr = (ip, cidr) => {
    const [base, bits] = cidr.split('/');
    const size = 2 ** (32 - Number(bits));
    const start = Math.floor(toInt(base) / size) * size;
    return toInt(ip) >= start && toInt(ip) < start + size;
  };
  need(caddyIp && subnet && inCidr(caddyIp, subnet), 'caddy: ipv4_address must be inside the pinned subnet');
  need(ipRange && caddyIp && !inCidr(caddyIp, ipRange), 'default network: ip_range must be set and must not contain the caddy address');

  // F-SW-4: the project directory is where THIS script lives, never derived from a path the overlay controls.
  const norm = p => normPath(p);
  const projectDir = path.resolve(__dirname, '..');

  // G3-4: every mount must be one the plan names; this also rejects docker.sock and host dirs.
  for (const [name, svc] of Object.entries(services)) {
    const allowed = ALLOWED_MOUNTS[name] || [];
    const mounts = svc.volumes || [];
    for (const v of mounts) {
      const src = String(v.source || '').replace(/\\/g, '/');
      const ok = allowed.some(a => a.type === v.type && a.target === v.target
        && (a.source === undefined || a.source === v.source)
        && (a.sourceEndsWith === undefined || src.endsWith(a.sourceEndsWith))
        && (a.sourceInProject === undefined || norm(v.source || '') === norm(`${projectDir}/${a.sourceInProject}`))
        && (a.readOnly === undefined || v.read_only === a.readOnly));
      need(ok, `${name}: mount ${v.type} ${v.source} -> ${v.target}${v.read_only ? ' (ro)' : ''} is not one the plan names`);
    }
    for (const a of allowed) {
      need(mounts.some(v => v.target === a.target), `${name}: required mount ${a.target} missing`);
    }
  }

  // G3-1: the content of the mounted Caddyfile, not just its mount flags.
  const caddyfile = (services.caddy?.volumes || []).find(v => v.target === '/etc/caddy/Caddyfile');
  need(caddyfile && caddyfile.type === 'bind' && caddyfile.read_only === true, 'caddy: Caddyfile must be a read-only bind mount');
  let actual = null;
  try { if (caddyfile && caddyfile.type === 'bind') actual = crypto.createHash('sha256').update(fs.readFileSync(caddyfile.source)).digest('hex'); } catch { /* reported below */ }
  need(actual === CADDYFILE_SHA256, `caddy: mounted Caddyfile sha256 must be ${CADDYFILE_SHA256}, got ${actual || 'unreadable or not a bind mount'}`);

  // Schema sweep: every Compose key is classified (deploy/check-beta-exposure.policy.cjs); a key that is not
  // in the tables fails closed, and an `empty`-class key fails unless empty. projectDir: see F-SW-4 above.
  need(caddyfile && norm(caddyfile.source) === norm(`${projectDir}/deploy/caddy/Caddyfile`),
    `caddy: Caddyfile bind source must be <project>/deploy/caddy/Caddyfile, got ${caddyfile && caddyfile.source}`);
  schemaCheck(model, need, projectDir);

  for (const f of failures) console.log(`FAIL ${f}`);
  console.log(failures.length ? `exposure check FAILED (${failures.length})` : 'exposure check PASS');
  process.exit(failures.length ? 1 : 0);
});
