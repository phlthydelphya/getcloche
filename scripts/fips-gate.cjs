#!/usr/bin/env node
'use strict';

// FIPS-01 gate step (kit tests 5 and 5's fips140=only arm). Runs meet-signal's
// Go suite on the pinned Go image, in the test-only `fips-test` stage of
// meet-signal/Dockerfile (the pinned image plus build-base), with the source
// bind-mounted read-only:
//
//   - go vet ./...
//   - GOFIPS140=v1.0.0 GODEBUG=fips140=on   go test -race   (CGO_ENABLED=1, this run only)
//   - GOFIPS140=v1.0.0 GODEBUG=fips140=only go test         (CGO_ENABLED=0)
//
// fips140=only is a gate arm only. It never reaches production, Compose or env
// files (FIPS-01 F7). FU-FLAKE-2 is a named skip, not a retry: the one anchored
// test name below, printed in the log. Nothing here loosens a timeout.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const PINNED = 'golang:1.26.11-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab';
// The digest the Security Policy for CMVP #5247 gives for lib/fips140/v1.0.0-c2097c7c.zip (section 11.1).
const ARCHIVE_SHA256 = 'daf3614e0406f67ae6323c902db3f953a1effb199142362a039e7526dfb9368b';
const SKIP_NAME = 'TestShareBurstIsRateLimitedAndCoalesced';
const SKIP = `^${SKIP_NAME}$`;
const IMAGE_TAG = 'latch-fips-test:go1.26.11';

// The in-container script. Every `-skip` it contains must be SKIP, nothing else.
function containerScript() {
  const skip = `'${SKIP}'`;
  return [
    'set -eu',
    'echo "go: $(go version)"',
    'echo "gcc: $(gcc --version | head -n 1)"',
    'GOROOT_DIR="$(go env GOROOT)"',
    'ARCHIVE="$(sha256sum "$GOROOT_DIR/lib/fips140/v1.0.0-c2097c7c.zip" | cut -d" " -f1)"',
    'echo "fips140 archive v1.0.0-c2097c7c.zip sha256: $ARCHIVE"',
    `[ "$ARCHIVE" = "${ARCHIVE_SHA256}" ] || { echo "FAIL: archive digest is not the Security Policy's"; exit 1; }`,
    `echo "skipping ${SKIP_NAME} (FU-FLAKE-2: fails about one run in two on linux/amd64 in Docker with FIPS off as well as on; it still runs in the non-FIPS go-race step; no retry)"`,
    'echo "== go vet"',
    'go vet ./...',
    'echo "== go test -race, GOFIPS140=v1.0.0 GODEBUG=fips140=on (CGO_ENABLED=1 for this run only)"',
    `CGO_ENABLED=1 GOFIPS140=v1.0.0 GODEBUG=fips140=on LATCH_EXPECT_FIPS=1 go test -race -count=1 -skip ${skip} ./...`,
    'echo "== go test, GOFIPS140=v1.0.0 GODEBUG=fips140=only (gate arm only)"',
    `CGO_ENABLED=0 GOFIPS140=v1.0.0 GODEBUG=fips140=only LATCH_EXPECT_FIPS=1 go test -count=1 -skip ${skip} ./...`,
  ].join('\n');
}

// Every -skip value in the script must be the one anchored name. Throws otherwise.
function validateSkips(script) {
  const found = [...script.matchAll(/-skip\s+('[^']*'|"[^"]*"|\S+)/g)].map((m) => m[1].replace(/^['"]|['"]$/g, ''));
  if (found.length === 0) throw new Error('no -skip in the script: FU-FLAKE-2 must be a named skip');
  for (const f of found) if (f !== SKIP) throw new Error(`skip list must be exactly ${SKIP}, found ${f}`);
  return found.length;
}

// Both FROM lines of golang in meet-signal/Dockerfile must be the pinned image.
function validateDockerfile(text) {
  const froms = text.split('\n').filter((l) => /^FROM\s+golang:/.test(l));
  if (froms.length !== 2) throw new Error(`expected 2 golang FROM lines (build, fips-test), found ${froms.length}`);
  for (const l of froms) if (l.split(/\s+/)[1] !== PINNED) throw new Error(`golang FROM is not the pinned image: ${l}`);
  return froms.length;
}

function docker(args, opts = {}) {
  return spawnSync('docker', args, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, DOCKER_BUILDKIT: '1' }, ...opts });
}

function main() {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'meet-signal', 'Dockerfile'), 'utf8');
  validateDockerfile(dockerfile);
  const script = containerScript();
  validateSkips(script);

  console.log(`fips-gate: pinned image ${PINNED}`);
  const build = docker(['build', '-q', '--target', 'fips-test', '-t', IMAGE_TAG, '-f', path.join('meet-signal', 'Dockerfile'), 'meet-signal']);
  if (build.status !== 0) {
    console.log(`FAIL: docker build of the fips-test stage exited ${build.status}`);
    process.exit(1);
  }
  const run = docker([
    'run', '--rm',
    '-v', `${path.join(ROOT, 'meet-signal')}:/src/meet-signal:ro`,
    '-v', 'latch-fips-gomod:/go/pkg/mod',
    '-v', 'latch-fips-gocache:/root/.cache/go-build',
    '-w', '/src/meet-signal',
    IMAGE_TAG, 'sh', '-c', script,
  ]);
  if (run.status !== 0) {
    console.log(`FAIL: the pinned-image run exited ${run.status}`);
    process.exit(1);
  }
  console.log('fips-gate: PASS');
}

if (require.main === module) main();

module.exports = { PINNED, ARCHIVE_SHA256, SKIP, SKIP_NAME, IMAGE_TAG, containerScript, validateSkips, validateDockerfile };
