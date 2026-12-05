const { test } = require('node:test');
const assert = require('node:assert/strict');
const { advertiseIpProblem } = require('./advertise-ip.cjs');

// Shape of os.networkInterfaces().  Addresses are documentation-range (RFC 5737) so
// no real host address is committed.
const ifaces = {
  'Wi-Fi': [{ family: 'IPv4', address: '10.0.0.7' }, { family: 'IPv6', address: 'fe80::1' }],
  'vEthernet': [{ family: 'IPv4', address: '172.30.0.1' }],
};

test('an advertise IP this machine holds is accepted', () => {
  assert.equal(advertiseIpProblem('JVB_PORT=1\nJVB_ADVERTISE_IPS=10.0.0.7\n', ifaces), null);
});

test('a stale advertise IP is reported, naming the bad value', () => {
  assert.match(advertiseIpProblem('JVB_ADVERTISE_IPS=203.0.113.9', ifaces), /203\.0\.113\.9/);
});

test('an unset advertise IP is not this check\'s problem', () => {
  assert.equal(advertiseIpProblem('HTTP_PORT=1', ifaces), null);
});

// The setting is plural and JVB takes a comma-separated list.  Rejecting a valid list
// would be a false failure - the exact thing this check exists to prevent.
test('every address in a list may be local', () => {
  assert.equal(advertiseIpProblem('JVB_ADVERTISE_IPS=10.0.0.7, 172.30.0.1', ifaces), null);
});

test('a list reports only the entry that is stale', () => {
  const problem = advertiseIpProblem('JVB_ADVERTISE_IPS=10.0.0.7,203.0.113.9', ifaces);
  assert.match(problem, /203\.0\.113\.9/);
  assert.doesNotMatch(problem, /10\.0\.0\.7 is/);
});

test('a quoted value is unwrapped before it is compared', () => {
  assert.equal(advertiseIpProblem('JVB_ADVERTISE_IPS="10.0.0.7"', ifaces), null);
});
