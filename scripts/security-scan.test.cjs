'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {
  ACCEPTED_GO, SECURITY_TXT, parseStream, reachable, securityTxtDaysLeft, securityTxtFields, shippedGo,
} = require('./security-scan.cjs');

test('parseStream splits concatenated, pretty-printed objects, braces inside strings included', () => {
  const text = '{\n  "config": {"a": "x{y}z"}\n}\n{\n  "finding": {"osv": "GO-1", "trace": [{"module": "m"}]}\n}\n{"s":"\\"}"}';
  const objects = parseStream(text);
  assert.equal(objects.length, 3);
  assert.equal(objects[0].config.a, 'x{y}z');
  assert.equal(objects[2].s, '"}');
});

test('reachable keeps only findings whose trace names a called function', () => {
  const objects = [
    { finding: { osv: 'GO-2', trace: [{ module: 'm', function: 'F' }] } },
    { finding: { osv: 'GO-1', trace: [{ module: 'm', package: 'p' }] } },
    { finding: { osv: 'GO-2', trace: [{ module: 'm', function: 'G' }] } },
    { osv: { id: 'GO-3' } },
  ];
  assert.deepEqual(reachable(objects), ['GO-2']);
});

test('every accepted finding says why, and when it was reviewed', () => {
  for (const [id, reason] of Object.entries(ACCEPTED_GO)) {
    assert.match(id, /^GO-\d{4}-\d+$/);
    assert.match(reason, /Reviewed \d{4}-\d{2}-\d{2}\.$/);
  }
});

test('the scan uses the Go release the shipped images build with', () => {
  assert.match(shippedGo(), /^go1\.\d+\.\d+$/);
});

test('security.txt names a contact, its own address and the policy, once each (RFC 9116)', () => {
  const f = securityTxtFields(fs.readFileSync(SECURITY_TXT, 'utf8'));
  assert.equal(f.contact.length, 1);
  assert.match(f.contact[0], /^mailto:[^@\s]+@getcloche\.app$/);
  assert.equal(f.expires.length, 1);
  assert.match(f.expires[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.deepEqual(f.canonical, ['https://getcloche.app/.well-known/security.txt']);
  assert.equal(f.policy.length, 1);
  assert.match(f.policy[0], /^https:\/\/.+\/SECURITY\.md$/);
});

test('security.txt days left counts down to Expires, and a missing Expires throws', () => {
  const text = 'Contact: mailto:a@b.c\nExpires: 2027-01-31T00:00:00Z\n';
  assert.equal(securityTxtDaysLeft(text, Date.parse('2027-01-01T00:00:00Z')), 30);
  assert.equal(securityTxtDaysLeft(text, Date.parse('2027-02-01T00:00:00Z')), -1);
  assert.throws(() => securityTxtDaysLeft('Contact: mailto:a@b.c\n'), /no valid Expires/);
});
