'use strict';
// Optional server-to-server transport. Credentials are supplied only through
// environment variables; source HTML, API URLs and raw errors never enter logs.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { fresh } = require('./collect.cjs');
const API = 'https://api.weixin.qq.com';
const FUNCTIONS = { master: 'masterSync', event: 'eventSync' };
const AGE = 3 * 86400000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
class SyncError extends Error {
  constructor(code, message, retryable = false) {
    super(message); this.code = code; this.retryable = retryable;
  }
}
const errorText = error => error instanceof SyncError ? error.message : '未分类错误；原始错误内容已隐藏';
function apiError(code) {
  const messages = {
    40164: '微信拒绝当前出口 IP（40164）；请检查 IP 白名单，GitHub 托管节点没有固定出口 IP',
    89503: '微信要求管理员确认服务端调用（89503）',
    89506: '微信管理员拒绝当前 IP（89506）',
    89507: '微信管理员拒绝当前 IP（89507）',
    40013: '微信 AppID 无效（40013）',
    40125: '微信 AppSecret 无效（40125）',
    40014: '微信调用凭证无效（40014）',
    42001: '微信调用凭证已过期（42001）',
    85088: '当前微信账号未开通云开发（85088）'
  };
  return new SyncError(code, messages[code] || (Number.isSafeInteger(code) ? '微信接口返回错误码 ' + code : '微信接口返回无效错误码'),
    [-1, -1000, -504003].includes(code));
}
async function retry(fn, { wait = sleep, attempts = 3 } = {}) {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (error) {
      if (!(error instanceof SyncError) || !error.retryable || i + 1 >= attempts) throw error;
      await wait(1000 * 2 ** i);
    }
  }
}
async function readJSON(response) {
  if (Number(response.headers?.get('content-length')) > 2000000) throw new SyncError('response', '微信响应过大');
  const chunks = []; let size = 0;
  for await (const part of response.body || []) {
    size += part.byteLength;
    if (size > 2000000) throw new SyncError('response', '微信响应过大');
    chunks.push(Buffer.from(part));
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch (_) { throw new SyncError('response', '微信响应不是有效 JSON'); }
}
async function postJSON(url, body, fetcher) {
  try {
    const response = await fetcher(url, { method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new SyncError('http', '微信接口 HTTP ' + response.status,
      [429, 500, 502, 503, 504].includes(response.status));
    const data = await readJSON(response);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SyncError('response', '微信响应格式无效');
    if (data.errcode !== undefined && data.errcode !== 0) throw apiError(data.errcode);
    return data;
  } catch (error) {
    if (error instanceof SyncError) throw error;
    // Native fetch errors may contain the query token or request body.
    throw new SyncError('network', '微信请求失败或超时；敏感请求信息已隐藏', true);
  }
}
function config(env) {
  if (!/^[a-z][a-z0-9-]{0,99}$/.test(env.WX_CLOUD_ENV || '')) throw new SyncError('config', '请配置 WX_CLOUD_ENV');
  const appId = env.WX_APP_ID || '', secret = env.WX_APP_SECRET || '';
  if (!/^wx[a-f0-9]{16}$/.test(appId) || !/^[A-Za-z0-9_-]{16,256}$/.test(secret)) {
    throw new SyncError('config', '请在 GitHub Secrets 配置有效 WX_APP_ID 和 WX_APP_SECRET');
  }
  return { appId, secret, cloudEnv: env.WX_CLOUD_ENV };
}
function createClient({ env = process.env, fetcher = fetch, clock = Date.now, wait = sleep, mask = () => {} } = {}) {
  const settings = config(env); let cached = null;
  async function token() {
    if (cached && cached.until > clock() + 60000) return cached.value;
    const result = await retry(() => postJSON(API + '/cgi-bin/stable_token', {
      grant_type: 'client_credential', appid: settings.appId, secret: settings.secret, force_refresh: false
    }, fetcher), { wait });
    if (typeof result.access_token !== 'string' || !/^[A-Za-z0-9._~-]{16,2048}$/.test(result.access_token) ||
        !Number.isSafeInteger(result.expires_in) || result.expires_in < 120) throw new SyncError('token', '微信未返回有效调用凭证');
    mask(result.access_token);
    cached = { value: result.access_token, until: clock() + result.expires_in * 1000 };
    return cached.value;
  }
  return async (name, command) => {
    if (!Object.values(FUNCTIONS).includes(name) || !['inspect', 'ingest', 'complete'].includes(command?.action)) {
      throw new SyncError('command', '仅允许指定同步函数的 inspect、ingest、complete 操作');
    }
    let renewed = false;
    return retry(async () => {
      for (;;) {
        const url = new URL(API + '/tcb/invokecloudfunction');
        url.search = new URLSearchParams({ access_token: await token(), env: settings.cloudEnv, name }).toString();
        let envelope;
        try { envelope = await postJSON(url, command, fetcher); }
        catch (error) {
          if ([40014, 42001].includes(error.code) && !renewed) { cached = null; renewed = true; continue; }
          throw error;
        }
        let result;
        try { result = JSON.parse(envelope.resp_data); }
        catch (_) { throw new SyncError('response', '云函数返回无效数据'); }
        if (!result || typeof result !== 'object' || Array.isArray(result)) throw new SyncError('response', '云函数返回格式无效');
        return result;
      }
    }, { wait });
  };
}
function commandInput(kind, id, row, now) {
  if (!row || !fresh(row.checkedAt, now, AGE)) return null;
  const value = row.command;
  if (value?.action !== 'ingest') throw new SyncError('cache', '缓存包含无效写入指令');
  if (kind === 'master') {
    const game = value.game;
    if (!/^[A-Za-z0-9]{1,64}$/.test(id) || game?.sourceId !== id ||
        ['sourceTitle', 'eventName', 'sourceDate', 'listMeta'].some(key => typeof game[key] !== 'string' || game[key].length > 1000) ||
        !game.sourceTitle || !game.eventName || !/^\d{4}-\d{2}-\d{2}$/.test(game.sourceDate) ||
        typeof value.body !== 'string' || Buffer.byteLength(value.body) > 120000) throw new SyncError('cache', '棋谱缓存字段无效');
    return { action: 'ingest', game: Object.fromEntries(['sourceId', 'sourceTitle', 'eventName', 'sourceDate', 'listMeta'].map(key => [key, game[key]])), body: value.body };
  }
  const summary = value.summary;
  if (!Number.isSafeInteger(summary?.tourId) || summary.tourId < 1 || summary.tourId > 99999999 || String(summary.tourId) !== id ||
      ['name', 'place', 'startDate', 'endDate'].some(key => typeof summary[key] !== 'string' || summary[key].length > 1000) || !summary.name) {
    throw new SyncError('cache', '赛事缓存字段无效');
  }
  const selected = Object.fromEntries(['tourId', 'name', 'place', 'startDate', 'endDate'].map(key => [key, summary[key]]));
  if (['upcoming', 'ongoing', 'finished'].includes(summary.sourceStatus)) selected.sourceStatus = summary.sourceStatus;
  const command = { action: 'ingest', summary: selected };
  // A fresh catalog cannot renew an old detail page. Fall back to its summary.
  if (value.body !== undefined && fresh(row.detailsCheckedAt, now, AGE)) {
    if (typeof value.body !== 'string' || Buffer.byteLength(value.body) > 600000) throw new SyncError('cache', '赛事详情缓存无效');
    command.body = value.body;
  }
  return command;
}
function report() {
  return { status: 'running', counts: { discovered: 0, inserted: 0, updated: 0, unchanged: 0, preserved: 0, deferred: 0, failed: 0 }, errors: [] };
}
function fail(report, error) {
  report.counts.failed++;
  if (report.errors.length < 20) report.errors.push(errorText(error));
}
const fatal = error => error instanceof SyncError && [40164, 89503, 89506, 89507, 40013, 40125, 40014, 42001, 85088].includes(error.code);
async function push({ state, sourceStatus, previous = {}, call, now = new Date(), runId = 'github_' + Date.now() } = {}) {
  if (!state || typeof state !== 'object' || !sourceStatus || !fresh(sourceStatus.generatedAt, now, AGE) ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(runId)) throw new SyncError('cache', '采集状态过期或运行编号无效');
  const checkpoint = { schema: 1, master: {}, event: {} }, reports = {};
  let blocked = false;
  for (const kind of ['master', 'event']) {
    const r = reports[kind] = report(), rows = Object.entries(state[kind] || {});
    r.counts.discovered = rows.length;
    if (rows.length > (kind === 'master' ? 60 : 120)) throw new SyncError('cache', '缓存目录超过容量限制');
    if (sourceStatus.reports?.[kind]?.errors?.length || !sourceStatus.reports?.[kind]?.discovered) {
      // Keep source errors visible without copying untrusted raw error messages.
      r.errors.push('本轮来源采集不完整；仅处理仍在有效期内的缓存');
    }
    for (const [id, row] of rows) {
      if (blocked) { r.counts.deferred++; continue; }
      try {
        const command = commandInput(kind, id, row, now);
        if (!command) { r.counts.deferred++; continue; }
        const contentHash = digest(command), old = previous[kind]?.[id];
        if (old?.digest === contentHash && fresh(old.sentAt, now, 86400000)) {
          checkpoint[kind][id] = old; r.counts.unchanged++; continue;
        }
        const result = await call(FUNCTIONS[kind], command);
        if (!['inserted', 'updated', 'unchanged', 'preserved'].includes(result?.status)) throw new SyncError('result', '云函数未确认写入成功');
        r.counts[result.status]++;
        checkpoint[kind][id] = { digest: contentHash, sentAt: now.toISOString() };
      } catch (error) { fail(r, error); if (fatal(error)) blocked = true; }
    }
    const success = r.counts.inserted + r.counts.updated + r.counts.unchanged + r.counts.preserved;
    r.status = r.errors.length || r.counts.deferred ? (success ? 'partial' : 'failed') : (success ? 'success' : 'failed');
    if (!blocked) {
      try {
        const saved = await call(FUNCTIONS[kind], { action: 'complete', runId, status: r.status, counts: r.counts, errors: r.errors });
        if (saved?.status !== 'success') throw new SyncError('result', '云函数未确认同步报告');
      } catch (error) { fail(r, error); r.status = 'failed'; if (fatal(error)) blocked = true; }
    }
  }
  const results = Object.values(reports);
  return { schema: 1, runId, startedAt: now.toISOString(),
    status: results.every(r => r.status === 'success') ? 'success' : results.every(r => r.status === 'failed') ? 'failed' : 'partial', reports, checkpoint };
}
async function main(env = process.env) {
  if (env.WX_PUSH_ENABLED !== 'true') { console.log('微信主动推送未启用；采集和 Pages 发布继续独立运行。'); return; }
  const call = createClient({ env, mask: value => {
    if (env.GITHUB_ACTIONS === 'true') process.stdout.write('::add-mask::' + value + '\n');
  } });
  const directory = path.join(__dirname, 'docs');
  const state = JSON.parse(await fs.readFile(path.join(directory, 'state.json'), 'utf8'));
  const sourceStatus = JSON.parse(await fs.readFile(path.join(directory, 'status.json'), 'utf8'));
  const checkpointFile = path.join(__dirname, '.sync-private', 'checkpoint.json');
  let previous = {};
  try { previous = JSON.parse(await fs.readFile(checkpointFile, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new SyncError('checkpoint', '推送检查点读取失败'); }
  const runId = 'github_' + (env.GITHUB_RUN_ID || Date.now()) + '_' + (env.GITHUB_RUN_ATTEMPT || 1);
  const { checkpoint, ...result } = await push({ state, sourceStatus, previous, call, runId });
  await fs.mkdir(path.dirname(checkpointFile), { recursive: true });
  await fs.writeFile(checkpointFile, JSON.stringify(checkpoint) + '\n', { mode: 0o600 });
  await fs.writeFile(path.join(path.dirname(checkpointFile), 'report.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== 'success') process.exitCode = 1;
}
if (require.main === module) main().catch(error => { console.error(errorText(error)); process.exitCode = 1; });
module.exports = { SyncError, errorText, apiError, retry, createClient, commandInput, push, main };
