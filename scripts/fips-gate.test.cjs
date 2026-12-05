'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  PINNED, ARCHIVE_SHA256, SKIP, SKIP_NAME, containerScript, validateSkips, validateDockerfile,
} = require('./fips-gate.cjs');
const { STEPS } = require('./lib/gate-lanes.cjs');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('the script skips exactly one anchored name and says why; any other skip fails the step', () => {
  assert.equal(SKIP, '^TestShareBurstIsRateLimitedAndCoalesced$');
  const script = containerScript();
  assert.equal(validateSkips(script), 2, 'both go test runs carry the skip');
  assert.match(script, /skipping TestShareBurstIsRateLimitedAndCoalesced \(FU-FLAKE-2/);
  assert.throws(() => validateSkips(script.replace(SKIP, '^TestShare')), /skip list must be exactly/);
  assert.throws(() => validateSkips(script.replace(SKIP, 'TestShareBurstIsRateLimitedAndCoalesced')), /skip list must be exactly/);
  assert.throws(() => validateSkips(script.replace(`-skip '${SKIP}'`, '-skip "A|B"')), /skip list must be exactly/);
  assert.throws(() => validateSkips(script.replace(/-skip '[^']*'/g, '')), /no -skip/);
  assert.equal(SKIP_NAME, 'TestShareBurstIsRateLimitedAndCoalesced');
});

test('the race run uses cgo, the only run does not, and fips140=only lives in the gate script alone', () => {
  const lines = containerScript().split('\n');
  const race = lines.filter((l) => /^CGO_ENABLED=.* go test -race/.test(l));
  const only = lines.filter((l) => /^CGO_ENABLED=.*fips140=only LATCH_EXPECT_FIPS=1 go test/.test(l));
  assert.equal(race.length, 1);
  assert.equal(only.length, 1);
  assert.match(race[0], /CGO_ENABLED=1 GOFIPS140=v1\.0\.0 GODEBUG=fips140=on LATCH_EXPECT_FIPS=1 go test -race -count=1/);
  assert.match(only[0], /CGO_ENABLED=0 GOFIPS140=v1\.0\.0 GODEBUG=fips140=only LATCH_EXPECT_FIPS=1 go test -count=1/);
  assert.match(containerScript(), /go vet \.\/\.\.\./);
  for (const p of ['docker-compose.yml', 'docker-compose.test.yml', 'docker-compose.load.yml', 'docker-compose.sharetest.yml', '.env.example', 'meet-signal/Dockerfile']) {
    assert.ok(!/fips140=only/.test(read(p)), `${p} must not set fips140=only`);
  }
});

test('the archive digest in the script is the Security Policy digest', () => {
  assert.equal(ARCHIVE_SHA256, 'daf3614e0406f67ae6323c902db3f953a1effb199142362a039e7526dfb9368b');
  assert.ok(containerScript().includes(ARCHIVE_SHA256));
});

test('Dockerfile: both golang stages are the pinned digest, the build stage keeps CGO_ENABLED=0 and no compiler, the test stage is not the last', () => {
  const text = read('meet-signal/Dockerfile');
  assert.equal(PINNED, 'golang:1.26.11-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab');
  assert.equal(validateDockerfile(text), 2);
  assert.throws(() => validateDockerfile(text.replace(/golang:1\.26\.11-alpine@sha256:[0-9a-f]{64} AS build/, 'golang:1.26-alpine AS build')), /not the pinned image/);
  const stages = text.split(/^FROM /m).slice(1);
  const build = stages.find((s) => /^\S+ AS build\b/.test(s));
  const test_ = stages.find((s) => /^\S+ AS fips-test\b/.test(s));
  assert.ok(build && test_);
  assert.match(build, /GOFIPS140=v1\.0\.0/);
  assert.match(build, /-X main\.fipsBuild=1/);
  assert.match(build, /CGO_ENABLED=0 go build[^\n]*-trimpath/);
  assert.match(build, /ARG LATCH_FIPS=1/);
  assert.ok(!/build-base|apk add/.test(build), 'the shipped build stage has no compiler');
  assert.match(test_, /apk add --no-cache build-base/);
  assert.ok(!/CGO_ENABLED=1/.test(build));
  assert.ok(!/AS fips-test/.test(stages[stages.length - 1]), 'the last stage is the default target and must be the shipped image');
  assert.match(stages[stages.length - 1], /^alpine:3\.21/);
});

test('Dockerfile: LATCH_FIPS accepts only 0 or 1 and any other value fails the build (T2-2)', () => {
  const text = read('meet-signal/Dockerfile');
  const build = text.split(/^FROM /m).slice(1).find((s) => /^\S+ AS build\b/.test(s));
  assert.ok(build);
  const m = build.match(/case "\$LATCH_FIPS" in([\s\S]*?)\besac\b/);
  assert.ok(m, 'the build stage switches on LATCH_FIPS with case, not a bare equality test');
  assert.ok(!/\[ "\$LATCH_FIPS" = /.test(build), 'no if-equality test on LATCH_FIPS');
  const arms = m[1].replace(/\\\n/g, ' ');
  assert.match(arms, /\b1\)[^;]*export GOFIPS140=v1\.0\.0;[^;]*FIPS_LDFLAGS="-X main\.fipsBuild=1";;/);
  assert.match(arms, /\b0\)\s*;;/);
  assert.match(arms, /\*\)[^;]*echo "LATCH_FIPS must be 0 or 1" >&2; exit 1;;/);
  // the refusing default is the last arm, so nothing after it can catch other values
  assert.ok(arms.lastIndexOf('*)') > arms.lastIndexOf('0)') && arms.lastIndexOf('0)') > arms.lastIndexOf('1)'));
});

test('STEPS: go-fips runs the script, counts packages, and follows go-race', () => {
  const names = STEPS.map((s) => s.name);
  assert.ok(names.indexOf('go-fips') === names.indexOf('go-race') + 1);
  const step = STEPS.find((s) => s.name === 'go-fips');
  assert.equal(step.cmd, 'node');
  assert.deepEqual(step.args, ['scripts/fips-gate.cjs']);
  assert.equal(step.count, true);
});
