#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { run } = require('node:test');
const { spec } = require('node:test/reporters');

const argv = process.argv.slice(2);

function printHelp() {
  console.log(`
INV-01 E2E Test Suite Runner
============================

Usage:
  node tests/e2e/runner.cjs [options]

Options:
  --oracle          Run against embedded in-process Reference Oracle Server (default)
  --live            Run against live server at LATCH_TEST_URL (default: http://127.0.0.1:18089)
  --tier=<1,2,3,4>  Run specific test tier(s), e.g. --tier=1,2
  --filter=<regex>  Filter tests by name pattern
  --help            Show this help message

Environment Variables:
  LATCH_TEST_URL    Target signaling server base URL (e.g. http://127.0.0.1:18089)
`);
}

if (argv.includes('--help') || argv.includes('-h')) {
  printHelp();
  process.exit(0);
}

const isLive = argv.includes('--live');
const targetUrl = isLive
  ? (process.env.LATCH_TEST_URL || 'http://127.0.0.1:18089')
  : null;

if (targetUrl) {
  process.env.LATCH_TEST_URL = targetUrl;
  if (!process.env.LATCH_TEST_RUN_ID) {
    process.env.LATCH_TEST_RUN_ID = 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }
}

let selectedTiers = [1, 2, 3, 4];
const tierArg = argv.find(a => a.startsWith('--tier='));
if (tierArg) {
  const parts = tierArg.split('=')[1].split(',').map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n));
  if (parts.length > 0) selectedTiers = parts;
}

let filterPattern = null;
const filterArg = argv.find(a => a.startsWith('--filter='));
if (filterArg) {
  filterPattern = new RegExp(filterArg.split('=')[1], 'i');
}

const tierFiles = {
  1: path.join(__dirname, 'specs', 'tier1-features.test.cjs'),
  2: path.join(__dirname, 'specs', 'tier2-boundaries.test.cjs'),
  3: path.join(__dirname, 'specs', 'tier3-combinations.test.cjs'),
  4: path.join(__dirname, 'specs', 'tier4-scenarios.test.cjs'),
};

const filesToRun = selectedTiers
  .filter(t => tierFiles[t])
  .map(t => tierFiles[t]);

console.log('='.repeat(72));
console.log('  INV-01 REVOCABLE PER-INVITE KNOCK CREDENTIALS E2E TEST SUITE');
console.log('='.repeat(72));
console.log(`  Execution Mode: ${targetUrl ? `LIVE SERVER (${targetUrl})` : 'REFERENCE ORACLE SERVER (In-Process)'}`);
console.log(`  Selected Tiers: ${selectedTiers.join(', ')}`);
if (filterPattern) console.log(`  Name Filter:   ${filterPattern}`);
console.log(`  Files:         ${filesToRun.map(f => path.basename(f)).join(', ')}`);
console.log('='.repeat(72));

const testStream = run({
  files: filesToRun,
  testNamePatterns: filterPattern ? [filterPattern] : undefined,
  concurrency: 1,
});

testStream.compose(spec).pipe(process.stdout);

let hasFailures = false;

testStream.on('test:fail', () => {
  hasFailures = true;
});

testStream.on('end', () => {
  if (hasFailures) {
    console.error('\n❌ Test run failed.');
    process.exit(1);
  } else {
    console.log('\n✅ All tests passed successfully.');
    process.exit(0);
  }
});
