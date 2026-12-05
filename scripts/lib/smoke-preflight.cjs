// SMOKE-READY-1: checks the browser smoke makes before Chrome launches. Two failures look alike
// from inside the smoke: the stack published on another port than the smoke targets (OD57), and
// the stack not serving yet. Both are checked here so each fails at once with its own code.
//
// SE3: every line printed here comes from a fixed template. The only variable parts are port
// numbers, source labels and failure codes from closed sets, and an elapsed time in ms; no host,
// URL, .env text, response text or error message is ever printed.

const DEFAULT_TEST_URL = 'http://localhost:18089';
const COMPOSE_DEFAULT_PORT = 8080; // docker-compose.yml publishes ${HTTP_PORT:-8080}
const DEADLINE_MS = 60000;
const INTERVAL_MS = 500;
const REQUEST_TIMEOUT_MS = 2000;
const MAX_PAGE_BYTES = 1 << 20;
// Present in client/index.html, and so in the index.html meet-signal serves at /.
const LATCH_MARKERS = Object.freeze(['<title>Cloche</title>', 'id="root"']);

class PreflightError extends Error {
  constructor(code) {
    super(`preflight failed: ${code}`);
    this.code = code;
  }
}

const portValue = text => (/^[1-9]\d{0,4}$/.test(text) && Number(text) <= 65535 ? Number(text) : null);

// The host port Compose publishes for ${HTTP_PORT:-8080}. A defined shell HTTP_PORT wins even
// when empty, and empty selects the default without reading .env. Otherwise .env may hold one
// plain HTTP_PORT=<port> line. Any other form of assignment, or more than one, fails closed
// rather than guessing how Compose would read it.
const expectedPort = (env, envFileText) => {
  if (env.HTTP_PORT !== undefined) {
    if (env.HTTP_PORT === '') return { port: COMPOSE_DEFAULT_PORT, source: 'default' };
    const port = portValue(env.HTTP_PORT);
    if (port === null) throw new PreflightError('port-config (environment HTTP_PORT is not a port)');
    return { port, source: 'environment' };
  }
  const assignments = String(envFileText).split(/\r?\n/).filter(line => /^\s*(export\s+)?HTTP_PORT\s*[=:]/.test(line));
  if (assignments.length === 0) return { port: COMPOSE_DEFAULT_PORT, source: 'default' };
  if (assignments.length > 1) throw new PreflightError('port-config (.env assigns HTTP_PORT more than once)');
  const plain = /^HTTP_PORT=(\d+)$/.exec(assignments[0]);
  const port = plain && portValue(plain[1]);
  if (!port) throw new PreflightError('port-config (.env HTTP_PORT is not a plain HTTP_PORT=<port> line)');
  return { port, source: '.env' };
};

// The port the smoke will open: the explicit port of an http: or https: URL, else the scheme's.
const testTarget = url => {
  let parsed;
  try { parsed = new URL(url); } catch { throw new PreflightError('test-url (not a valid URL)'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new PreflightError('test-url (not http or https)');
  return { origin: parsed.origin, port: parsed.port ? Number(parsed.port) : parsed.protocol === 'http:' ? 80 : 443 };
};

// A failure class from a closed set. Undici reports socket errors as a TypeError whose cause
// carries the code; an aborted request is a TimeoutError or AbortError.
const networkClass = e => {
  let name, code;
  try { name = e && e.name; code = e && e.cause && e.cause.code; } catch {}
  if (name === 'TimeoutError' || name === 'AbortError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return 'timeout';
  if (code === 'ECONNREFUSED') return 'refused';
  return 'network';
};

// AbortSignal.timeout takes whole milliseconds; the monotonic clock gives fractions.
const request = async (fetchImpl, signalFor, url, timeoutMs, maxBytes) => {
  const response = await fetchImpl(url, { redirect: 'manual', signal: signalFor(Math.max(1, Math.floor(timeoutMs))) });
  const body = Buffer.from(await response.arrayBuffer());
  return { status: response.status, type: String(response.headers.get('content-type') || ''), body: body.length > maxBytes ? null : body };
};

const isLatchPage = page => page.status === 200 && /^text\/html\b/i.test(page.type) && page.body !== null
  && LATCH_MARKERS.every(marker => page.body.includes(marker));

// Polls /healthz until it answers, on a monotonic deadline. A refused, reset or timed-out request
// means not serving yet; any HTTP answer other than meet-signal's (200, empty body), or a page at
// / without Latch's markers, is another service on that port and fails at once as not-latch.
const waitReady = async (origin, opts = {}) => {
  const {
    fetchImpl = fetch, signalFor = ms => AbortSignal.timeout(ms),
    now = () => performance.now(), sleep = ms => new Promise(r => setTimeout(r, ms)),
    deadlineMs = DEADLINE_MS, intervalMs = INTERVAL_MS, requestTimeoutMs = REQUEST_TIMEOUT_MS,
  } = opts;
  const start = now();
  const deadline = start + deadlineMs;
  let last = 'timeout';
  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    let health;
    try {
      health = await request(fetchImpl, signalFor, `${origin}/healthz`, Math.min(requestTimeoutMs, remaining), 0);
    } catch (e) {
      last = networkClass(e);
      const left = deadline - now();
      if (left <= 0) break;
      await sleep(Math.min(intervalMs, left));
      continue;
    }
    if (health.status !== 200 || health.body === null) throw new PreflightError('not-latch');
    const left = deadline - now();
    if (left <= 0) break;
    let page;
    try {
      page = await request(fetchImpl, signalFor, `${origin}/`, Math.min(requestTimeoutMs, left), MAX_PAGE_BYTES);
    } catch {
      throw new PreflightError('not-latch');
    }
    if (!isLatchPage(page)) throw new PreflightError('not-latch');
    return Math.round(now() - start);
  }
  throw new PreflightError(`not ready within ${deadlineMs / 1000} s (last: ${last})`);
};

// The whole preflight. Prints one stdout line per passed check, or one stderr line naming the
// failure, then throws; the smoke's outer catch then prints only the error's class name.
const smokePreflight = async (url, env, envFileText, opts = {}) => {
  const { log = console.log, warn = console.error } = opts;
  try {
    const target = testTarget(url);
    const expected = expectedPort(env, envFileText);
    if (target.port !== expected.port) {
      throw new PreflightError(`port-mismatch (test URL port ${target.port}, HTTP_PORT ${expected.port} from ${expected.source})`);
    }
    log(`preflight: test URL port ${target.port} matches HTTP_PORT (${expected.source})`);
    const ms = await waitReady(target.origin, opts);
    log(`preflight: meet-signal ready after ${ms} ms`);
  } catch (e) {
    warn(e instanceof PreflightError ? e.message : 'preflight failed: internal');
    throw new Error('preflight failed');
  }
};

module.exports = {
  smokePreflight, expectedPort, testTarget, waitReady, networkClass, PreflightError,
  DEFAULT_TEST_URL, COMPOSE_DEFAULT_PORT, DEADLINE_MS, INTERVAL_MS, REQUEST_TIMEOUT_MS, LATCH_MARKERS,
};
