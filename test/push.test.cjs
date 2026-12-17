'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SyncError, errorText, createClient, commandInput, push, main } = require('../push.cjs');
const now = new Date('2026-12-17T06:00:00Z');
const env = { WX_APP_ID: 'wx0123456789abcdef', WX_APP_SECRET: 'synthetic_secret_for_unit_tests', WX_CLOUD_ENV: 'unit-test-env' };
const response = data => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
const token = n => ({ access_token: 'synthetic_access_token_' + n, expires_in: 7200 });
const game = { sourceId: 'A1', sourceTitle: '红 先胜 黑', eventName: '象棋公开赛', sourceDate: '2026-12-17', listMeta: '', sourceUrl: 'https://untrusted.invalid/not-used' };
const summary = { tourId: 123, name: '象棋赛', place: '福建', startDate: '2026-12-17', endDate: '2026-12-18' };
function fixture() {
  return { state: {
    master: { A1: { checkedAt: now.toISOString(), command: { action: 'ingest', game: { ...game }, body: 'validated upstream; validated again in cloud' } } },
    event: { 123: { checkedAt: now.toISOString(), detailsCheckedAt: now.toISOString(), command: { action: 'ingest', summary: { ...summary }, body: '<title>象棋赛事</title>' } } }
  }, sourceStatus: { generatedAt: now.toISOString(), reports: { master: { discovered: 1, errors: [] }, event: { discovered: 1, errors: [] } } }, now, runId: 'github_test_1' };
}
test('push stays off without explicit enablement and makes no credential request', async () => {
  await main({ WX_PUSH_ENABLED: 'false' });
  assert.throws(() => createClient({ env: {} }), /WX_CLOUD_ENV/);
});
test('official transport uses stable tokens, fixed functions and cached credentials', async () => {
  const requests = [], masks = [];
  const call = createClient({ env, clock: () => +now, mask: value => masks.push(value), fetcher: async (url, options) => {
    requests.push({ url: String(url), options });
    return response(String(url).endsWith('/stable_token') ? token(1) : { errcode: 0, resp_data: JSON.stringify({ status: 'unchanged' }) });
  } });
  await call('masterSync', { action: 'ingest', game, body: 'body' });
  await call('eventSync', { action: 'inspect', ids: [123] });
  assert.equal(requests.length, 3);
  assert.equal(JSON.parse(requests[0].options.body).force_refresh, false);
  assert.equal(requests[0].options.redirect, 'error');
  const url = new URL(requests[1].url);
  assert.equal(url.origin, 'https://api.weixin.qq.com');
  assert.equal(url.pathname, '/tcb/invokecloudfunction');
  assert.equal(url.searchParams.get('env'), env.WX_CLOUD_ENV);
  assert.equal(url.searchParams.get('name'), 'masterSync');
  assert.equal(masks.length, 1);
  await assert.rejects(call('api', { action: 'ingest' }), /仅允许/);
  await assert.rejects(call('masterSync', { action: 'delete' }), /仅允许/);
});
test('token expiry refreshes once using normal mode then retries the same command', async () => {
  let tokens = 0, invokes = 0;
  const call = createClient({ env, fetcher: async url => {
    if (String(url).endsWith('/stable_token')) return response(token(++tokens));
    invokes++;
    return response(invokes === 1 ? { errcode: 42001, errmsg: 'do not print this' } : { errcode: 0, resp_data: '{"status":"updated"}' });
  } });
  assert.equal((await call('masterSync', { action: 'ingest' })).status, 'updated');
  assert.equal(tokens, 2); assert.equal(invokes, 2);
});
test('cached token renews before local expiry', async () => {
  let time = +now, tokens = 0;
  const call = createClient({ env, clock: () => time, fetcher: async url => response(String(url).endsWith('/stable_token') ? token(++tokens) : { errcode: 0, resp_data: '{"status":"success"}' }) });
  await call('masterSync', { action: 'inspect' });
  time += 7190 * 1000;
  await call('masterSync', { action: 'inspect' });
  assert.equal(tokens, 2);
});
test('IP whitelist and admin denials stop immediately and hide server messages', async () => {
  for (const code of [40164, 89503, 89506, 89507, 40125]) {
    let requests = 0;
    const call = createClient({ env, fetcher: async () => { requests++; return response({ errcode: code, errmsg: 'sensitive-secret-must-not-appear' }); } });
    await assert.rejects(call('masterSync', { action: 'ingest' }), error => error.code === code && !error.message.includes('sensitive'));
    assert.equal(requests, 1);
  }
});
test('temporary invocation errors retry an identical body; raw network URLs never enter reports', async () => {
  const bodies = [], waits = []; let tries = 0;
  const call = createClient({ env, wait: async ms => waits.push(ms), fetcher: async (url, options) => {
    if (String(url).endsWith('/stable_token')) return response(token(1));
    bodies.push(options.body);
    if (++tries < 3) throw Error('https://api.weixin.qq.com/?access_token=must-not-leak');
    return response({ errcode: 0, resp_data: '{"status":"unchanged"}' });
  } });
  assert.equal((await call('masterSync', { action: 'ingest', body: 'same' })).status, 'unchanged');
  assert.equal(new Set(bodies).size, 1);
  assert.deepEqual(waits, [1000, 2000]);
  const offline = createClient({ env, wait: async () => {}, fetcher: async () => { throw Error('private-secret'); } });
  await assert.rejects(offline('masterSync', { action: 'ingest' }), error => !errorText(error).includes('private-secret'));
  assert.equal(errorText(Error('private-secret')), '未分类错误；原始错误内容已隐藏');
});
test('HTTP errors, invalid JSON and oversized responses cannot become successful writes', async () => {
  for (const data of [new Response('bad', { status: 403 }), new Response('<html>bad</html>'),
    new Response('x'.repeat(2000001)), response({ errcode: 0, resp_data: 'not-json' })]) {
    const call = createClient({ env, fetcher: async url => String(url).endsWith('/stable_token') ? response(token(1)) : data });
    await assert.rejects(call('masterSync', { action: 'ingest' }), SyncError);
  }
});
test('fresh cached records push independently, save complete reports and skip on replay', async () => {
  const calls = [];
  const call = async (name, command) => { calls.push({ name, command }); return { status: command.action === 'complete' ? 'success' : 'updated' }; };
  const first = await push({ ...fixture(), call });
  assert.equal(first.status, 'success');
  assert.equal(calls.filter(row => row.command.action === 'ingest').length, 2);
  assert.equal(calls[0].command.game.sourceUrl, undefined);
  calls.length = 0;
  const second = await push({ ...fixture(), call, previous: first.checkpoint });
  assert.equal(second.reports.master.counts.unchanged, 1);
  assert.ok(calls.every(row => row.command.action === 'complete'));
});
test('changed body is resent even if source metadata is unchanged', async () => {
  let writes = 0;
  const call = async (name, command) => ({ status: command.action === 'complete' ? 'success' : (++writes, 'unchanged') });
  const first = await push({ ...fixture(), call });
  const next = fixture(); next.state.master.A1.command.body += ' changed';
  await push({ ...next, call, previous: first.checkpoint });
  assert.equal(writes, 3);
});
test('expired records are deferred and a fresh catalog cannot renew old event details', async () => {
  const input = fixture(), calls = [];
  input.state.master.A1.checkedAt = '2026-12-01T00:00:00Z';
  input.state.event[123].detailsCheckedAt = '2026-12-01T00:00:00Z';
  const result = await push({ ...input, call: async (name, command) => { calls.push(command); return { status: command.action === 'complete' ? 'success' : 'unchanged' }; } });
  assert.equal(result.status, 'partial');
  assert.equal(result.reports.master.counts.deferred, 1);
  assert.equal(calls.find(command => command.action === 'ingest').body, undefined);
  await assert.rejects(push({ ...fixture(), sourceStatus: { generatedAt: '2026-01-01' } }), /过期/);
});
test('a malformed command never reaches cloud ingestion', () => {
  const input = fixture();
  input.state.master.A1.command.action = 'delete';
  assert.throws(() => commandInput('master', 'A1', input.state.master.A1, now), /无效写入/);
  input.state.event[123].command.summary.tourId = 999;
  assert.throws(() => commandInput('event', '123', input.state.event[123], now), /字段无效/);
});
test('one function failure preserves successes in the other; failed entries remain retryable', async () => {
  const result = await push({ ...fixture(), call: async (name, command) => {
    if (name === 'masterSync' && command.action === 'ingest') throw Error('private error');
    return { status: command.action === 'complete' ? 'success' : 'inserted' };
  } });
  assert.equal(result.status, 'partial');
  assert.equal(result.reports.master.counts.failed, 1);
  assert.equal(result.reports.event.counts.inserted, 1);
  assert.deepEqual(result.checkpoint.master, {});
  assert.ok(!JSON.stringify(result).includes('private error'));
});
test('permission rejection blocks later writes instead of flooding the API', async () => {
  let calls = 0;
  const result = await push({ ...fixture(), call: async () => { calls++; throw new SyncError(40164, 'IP 白名单拒绝'); } });
  assert.equal(calls, 1);
  assert.equal(result.status, 'failed');
  assert.equal(result.reports.event.counts.deferred, 1);
});
test('partial source failures stay visible even when cached writes succeed', async () => {
  const input = fixture(); input.sourceStatus.reports.master.errors.push('untrusted source failure');
  const result = await push({ ...input, call: async (name, command) => ({ status: command.action === 'complete' ? 'success' : 'unchanged' }) });
  assert.equal(result.status, 'partial');
  assert.equal(result.reports.master.counts.unchanged, 1);
  assert.ok(!JSON.stringify(result).includes('untrusted source failure'));
});
