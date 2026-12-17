'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPageFetcher, RECENT } = require('../lib/gdchess.cjs');

test('temporary HTTPS source failure falls back to the original HTTP endpoint', async () => {
  const calls = [];
  const fetchPage = createPageFetcher(async url => {
    calls.push(url);
    if (url.startsWith('https:')) throw Error('广象网 HTTP 522');
    return 'public chess data';
  });
  assert.equal(await fetchPage(RECENT + '&page=2'), 'public chess data');
  assert.deepEqual(calls, [RECENT + '&page=2', RECENT.replace('https:', 'http:') + '&page=2']);
});

test('successful HTTPS requests do not need fallback and denied requests stay denied', async () => {
  const calls = [];
  const success = createPageFetcher(async url => { calls.push(url); return 'ok'; });
  assert.equal(await success(RECENT), 'ok');
  assert.deepEqual(calls, [RECENT]);
  const deniedCalls = [];
  const denied = createPageFetcher(async url => { deniedCalls.push(url); throw Error('广象网 HTTP 403'); });
  await assert.rejects(denied(RECENT), /403/);
  assert.deepEqual(deniedCalls, [RECENT]);
});

test('source validation rejects unrelated hosts, credentials and custom ports before requesting', async () => {
  let calls = 0;
  const fetchPage = createPageFetcher(async () => { calls++; return 'unexpected'; });
  for (const url of ['https://example.com/', 'https://user:pass@www.gdchess.com/', 'http://www.gdchess.com:8080/']) {
    await assert.rejects(fetchPage(url), /不支持/);
  }
  assert.equal(calls, 0);
});
