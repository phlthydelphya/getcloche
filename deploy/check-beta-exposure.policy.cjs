'use strict';
// BETA-01 G3 schema sweep: the classification of EVERY Compose service, network, ipam and top-level key
// (compose-spec/compose-spec @ 914ec15d1fa498969c0df5c1d672306db3256089, schema/compose-spec.json; the
// extraction is artifacts/2026-10-05-beta01-g3/schema-sweep/). Each key is one of:
//
//   allow   used by the beta model; the VALUE and its sub-keys are validated by schemaCheck below
//   empty   rejected unless unset, null, '', [], {}, false or 0 ("equivalent when empty": Compose renders
//           an unset key as null or omits it, so an empty value changes nothing)
//
// A key that is in neither table is UNKNOWN and fails closed. artifacts/.../schema-sweep/sweep.cjs proves
// the tables cover every key of the pinned schema, so the guard is complete by construction rather than by
// the next mutant.

const isEmpty = v => v == null || v === '' || v === false || v === 0
  || (Array.isArray(v) && v.length === 0)
  || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);

const group = (why, keys) => Object.fromEntries(keys.split(/\s+/).filter(Boolean).map(k => [k, why]));

// ---- service keys (93 in the pinned schema) ----
const SERVICE_ALLOW = {
  build: 'meet-signal only; context = the project directory, dockerfile = meet-signal/Dockerfile (F-SW-3)',
  depends_on: 'start order between the three services; entry keys condition, required, restart',
  environment: 'exact per-service variable list with pinned values or shapes (ENV_PINNED); any other variable fails (F-SW-1)',
  expose: 'container-network only, publishes nothing to the host',
  healthcheck: 'jvb only; test, interval, timeout, retries and start_period pinned to the base-file values (F-SW-2)',
  image: 'caddy and jvb exact vetted reference; unset for meet-signal (built)',
  logging: 'driver none, no options',
  networks: 'exactly [default]; entry keys ipv4_address (caddy only) and empty aliases',
  ports: 'the three published ports, 0.0.0.0, entry keys mode host_ip target published protocol',
  restart: 'restart policy, no host effect',
  volumes: 'the five vetted mounts only (two on caddy, three on jvb), bind sources pinned to the project directory; entry keys type source target read_only bind volume',
};
const SERVICE_EMPTY = {
  ...group('namespace or privilege: bypasses the container boundary or the port rules',
    'cap_add cap_drop cgroup cgroup_parent device_cgroup_rules devices gpus group_add ipc network_mode pid privileged runtime security_opt sysctls use_api_socket userns_mode uts'),
  ...group('start path: the vetted image command and mount are the only way a service starts',
    'command entrypoint configs secrets env_file label_file extends provider pre_start post_start pre_stop init working_dir user stdin_open tty attach'),
  ...group('name resolution is Docker\'s own: no shadowing of a service name',
    'container_name hostname domainname dns dns_opt dns_search extra_hosts external_links links mac_address'),
  ...group('not in the vetted plan; resource, platform or lifecycle options (rejecting costs nothing)',
    'annotations blkio_config cpu_count cpu_percent cpu_period cpu_quota cpu_rt_period cpu_rt_runtime cpu_shares cpus cpuset credential_spec deploy develop isolation labels mem_limit mem_reservation mem_swappiness memswap_limit models oom_kill_disable oom_score_adj pids_limit platform profiles pull_policy pull_refresh_after read_only scale shm_size stop_grace_period stop_signal storage_opt tmpfs ulimits volumes_from'),
};

// ---- top-level keys ----
const TOP_ALLOW = {
  name: 'project name string',
  services: 'exactly caddy, jvb, meet-signal',
  networks: 'exactly the project network default',
  volumes: 'exactly caddy_data, local driver, no options',
};
const TOP_EMPTY = group('not used by the beta model; carries host files, other projects or other runtimes',
  'configs secrets include models jobs version');

// ---- network keys (top-level networks.<name>) ----
const NETWORK_ALLOW = {
  name: 'the project default, <project>_default',
  ipam: 'one config entry, keys subnet and ip_range only; driver default; no options',
  driver: 'unset or bridge',
  enable_ipv4: 'unset or true',
};
const NETWORK_EMPTY = group('not used; any value changes the topology (host or external network, IPv6, internal, labels)',
  'attachable driver_opts enable_ipv6 external internal labels');
const IPAM_ALLOW = { config: 'one entry with subnet and ip_range', driver: 'unset or default', options: 'empty' };
const IPAM_CONFIG_ALLOW = { subnet: 'pinned subnet', ip_range: 'automatic allocation range, excludes the caddy address' };
const IPAM_CONFIG_EMPTY = group('not used', 'aux_addresses gateway');
// ---- service network entry keys ----
const SVC_NET_ALLOW = { ipv4_address: 'caddy only, equals TRUSTED_PROXIES', aliases: 'must be empty (G3-8)' };
const SVC_NET_EMPTY = group('not used (priority, interface naming, IPv6, link-local, MAC, driver options)',
  'driver_opts gw_priority interface_name ipv6_address link_local_ips mac_address priority');
// ---- top-level volume keys ----
const VOLUME_ALLOW = { name: '<project>_caddy_data', driver: 'unset or local' };
const VOLUME_EMPTY = group('not used: a local volume with driver_opts can bind a host directory, external names an existing volume',
  'driver_opts external labels');

const OK_SERVICES = ['caddy', 'jvb', 'meet-signal'];

// F-SW-1: the complete environment of each service, as rendered from the base file and the overlay. A string is an
// exact value; a RegExp pins the shape of a value that is fed from .env (LATCH_DOMAIN, JVB_ADVERTISE_IPS, JVB_PORT,
// LATCH_ROOM_CAP). LATCH_ROOM_CAP takes what meet-signal's parseRoomCap takes: empty, or a whole number from 2 to 60
// (focus.DefaultLimits.Admit). It can only lower the cap.
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const SUBNET = '172.28.77.0/24';
const IP_RANGE = '172.28.77.128/25';
const ENV_PINNED = {
  caddy: { LATCH_DOMAIN: /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/ },
  jvb: {
    COLIBRI_REST_ENABLED: 'true', JVB_DISABLE_XMPP: '1', JVB_DISABLE_STUN: '1',
    JVB_ADVERTISE_PRIVATE_CANDIDATES: 'true', JVB_AUTH_PASSWORD: 'unused-xmpp-disabled', XMPP_SERVER: 'unused',
    JVB_PORT: /^[0-9]{1,5}$/, JVB_ADVERTISE_IPS: IPV4,
  },
  'meet-signal': { ADDR: ':8080', JVB_URL: 'http://jvb:8080', TRUSTED_PROXIES: IPV4, LATCH_ROOM_CAP: /^(|[2-9]|[1-5]\d|60)$/ },
};
// F-SW-2: the jvb healthcheck exactly as in the base file.
const JVB_HEALTHCHECK = {
  test: ['CMD-SHELL', 'curl -fsS http://localhost:8080/about/health >/dev/null 2>&1 || wget -qO- http://localhost:8080/about/health >/dev/null 2>&1 || exit 1'],
  timeout: '5s', interval: '10s', retries: 12, start_period: '20s',
};
const PROJECT_NAME = 'latch';

// Path comparison for the F-SW-4 pins (S-1). Case-insensitive only on win32; the VPS file system is case-sensitive, so a
// case-variant directory there is a different directory and must not match.
function normPath(p, platform = process.platform) {
  const n = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? n.toLowerCase() : n;
}

// Applies the tables to a rendered model. need(cond, message) records failures.
function schemaCheck(model, need, projectDir) {
  const norm = p => normPath(p);
  need(model.name === PROJECT_NAME, `top level: name must be ${PROJECT_NAME}, got ${model.name}`);
  const known = (obj, allow, empty, label) => {
    for (const [k, v] of Object.entries(obj || {})) {
      if (k in allow) continue;
      if (k in empty) { need(isEmpty(v), `${label}: ${k} must not be set (schema sweep: ${empty[k]})`); continue; }
      need(false, `${label}: unknown key ${k} (not classified; fails closed)`);
    }
  };
  const subset = (obj, allowed, label) => {
    for (const k of Object.keys(obj || {})) need(allowed.includes(k), `${label}: key ${k} is not allowed`);
  };

  known(model, TOP_ALLOW, TOP_EMPTY, 'top level');

  for (const [name, svc] of Object.entries(model.services || {})) {
    const L = `service ${name}`;
    known(svc, SERVICE_ALLOW, SERVICE_EMPTY, L);
    // environment (F-SW-1): exact key set, pinned values
    const pins = ENV_PINNED[name] || {};
    const env = svc.environment || {};
    for (const k of Object.keys(env)) need(k in pins, `${L}: environment variable ${k} is not in the pinned list (F-SW-1)`);
    for (const [k, want] of Object.entries(pins)) {
      const got = env[k];
      need(got !== undefined, `${L}: environment variable ${k} is missing`);
      if (got !== undefined) need(want instanceof RegExp ? want.test(String(got)) : String(got) === want, `${L}: environment ${k} has an unpinned value (F-SW-1)`);
    }
    // build: meet-signal only
    if (name === 'meet-signal') {
      need(svc.build != null, `${L}: build is required`);
      need(svc.image == null, `${L}: image must be unset (the image is built)`);
    } else {
      need(svc.build == null, `${L}: build must not be set (image only)`);
    }
    if (svc.build != null) {
      need(typeof svc.build === 'object', `${L}: build must be the long form`);
      subset(svc.build, ['context', 'dockerfile'], `${L}: build`);
      need(svc.build.dockerfile === 'meet-signal/Dockerfile', `${L}: build.dockerfile must be meet-signal/Dockerfile (F-SW-3)`);
      need(projectDir != null && norm(svc.build.context) === norm(projectDir), `${L}: build.context must be the project directory (F-SW-3)`);
      need(!/^[a-z][a-z0-9+.-]*:\/\//i.test(String(svc.build.context || '')) && !/^git@/.test(String(svc.build.context || '')), `${L}: build.context must be a local path`);
    }
    // depends_on
    for (const [dep, cfg] of Object.entries(svc.depends_on || {})) {
      need(OK_SERVICES.includes(dep), `${L}: depends_on names unknown service ${dep}`);
      subset(cfg, ['condition', 'required', 'restart'], `${L}: depends_on.${dep}`);
    }
    // healthcheck: present on jvb (N-SW-10), exactly the base-file value
    // N-SW-10b: required means a probe that runs: a mapping with a non-empty test, not NONE, not disabled (null/{}/test: []).
    if (name === 'jvb') {
      const hc = svc.healthcheck;
      const t = hc && typeof hc === 'object' ? hc.test : undefined;
      need(hc != null && typeof hc === 'object' && !Array.isArray(hc) && ((Array.isArray(t) && t.length > 0 && t[0] !== 'NONE') || (typeof t === 'string' && t !== '')) && hc.disable !== true,
        `${L}: healthcheck is required (N-SW-10)`);
    }
    if (svc.healthcheck != null) {
      need(name === 'jvb', `${L}: healthcheck only on jvb`);
      need(JSON.stringify(svc.healthcheck) === JSON.stringify(JVB_HEALTHCHECK) || JSON.stringify(Object.entries(svc.healthcheck).sort()) === JSON.stringify(Object.entries(JVB_HEALTHCHECK).sort()), `${L}: healthcheck must be exactly the base-file value (F-SW-2)`);
    }
    // logging
    if (svc.logging != null) {
      subset(svc.logging, ['driver', 'options'], `${L}: logging`);
      need(isEmpty(svc.logging.options), `${L}: logging.options must be empty`);
    }
    // ports
    for (const p of svc.ports || []) {
      subset(p, ['mode', 'host_ip', 'target', 'published', 'protocol'], `${L}: ports entry`);
      need(p.mode === 'ingress', `${L}: ports mode must be ingress`);
    }
    // networks entries
    for (const [nn, cfg] of Object.entries(svc.networks || {})) {
      known(cfg, SVC_NET_ALLOW, SVC_NET_EMPTY, `${L}: networks.${nn}`);
      if (name !== 'caddy') need(!cfg || cfg.ipv4_address == null, `${L}: networks.${nn}.ipv4_address only on caddy`);
    }
    // volume entries
    for (const v of svc.volumes || []) {
      subset(v, ['type', 'source', 'target', 'read_only', 'bind', 'volume'], `${L}: volume entry`);
      subset(v.bind, ['create_host_path'], `${L}: volume entry bind`);
      need(isEmpty(v.volume), `${L}: volume entry volume options must be empty`);
    }
  }

  // top-level volumes
  const vols = model.volumes || {};
  need(JSON.stringify(Object.keys(vols)) === JSON.stringify(['caddy_data']), `top level volumes must be exactly [caddy_data], got [${Object.keys(vols).join(', ')}]`);
  for (const [vn, cfg] of Object.entries(vols)) {
    known(cfg, VOLUME_ALLOW, VOLUME_EMPTY, `volume ${vn}`);
    need(!cfg || cfg.name == null || cfg.name === `${model.name}_${vn}`, `volume ${vn}: name must be the project default`);
    need(!cfg || cfg.driver == null || cfg.driver === 'local', `volume ${vn}: driver must be unset or local`);
  }

  // top-level networks
  for (const [nn, cfg] of Object.entries(model.networks || {})) {
    const L = `network ${nn}`;
    known(cfg, NETWORK_ALLOW, NETWORK_EMPTY, L);
    if (cfg) {
      need(cfg.driver == null || cfg.driver === 'bridge', `${L}: driver must be unset or bridge (G3-11)`);
      need(cfg.enable_ipv4 == null || cfg.enable_ipv4 === true, `${L}: enable_ipv4 must be unset or true`);
      if (cfg.ipam != null) {
        known(cfg.ipam, IPAM_ALLOW, {}, `${L}: ipam`);
        need(cfg.ipam.driver == null || cfg.ipam.driver === 'default', `${L}: ipam.driver must be unset or default`);
        need(isEmpty(cfg.ipam.options), `${L}: ipam.options must be empty`);
        need(Array.isArray(cfg.ipam.config) && cfg.ipam.config.length === 1, `${L}: ipam.config must have exactly one entry`);
        for (const c of cfg.ipam.config || []) {
          known(c, IPAM_CONFIG_ALLOW, IPAM_CONFIG_EMPTY, `${L}: ipam.config`);
          need(c.subnet === SUBNET, `${L}: ipam subnet must be ${SUBNET} (F-SW-5)`);
          need(c.ip_range === IP_RANGE, `${L}: ipam ip_range must be ${IP_RANGE} (F-SW-5)`);
        }
      }
    }
  }
}

module.exports = {
  isEmpty, schemaCheck, normPath,
  SERVICE_ALLOW, SERVICE_EMPTY, TOP_ALLOW, TOP_EMPTY, NETWORK_ALLOW, NETWORK_EMPTY,
  IPAM_ALLOW, IPAM_CONFIG_ALLOW, IPAM_CONFIG_EMPTY, SVC_NET_ALLOW, SVC_NET_EMPTY, VOLUME_ALLOW, VOLUME_EMPTY,
};
