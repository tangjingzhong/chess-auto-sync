'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const g = require('./lib/gdchess.cjs');
const e = require('./lib/events.cjs');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fresh = (value, now, age) => Number.isFinite(Date.parse(value)) && +now >= Date.parse(value) && +now - Date.parse(value) < age;
async function retry(fn) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (error) {
      if (i >= 2 || !/timeout|timed out|超时|ECONN|ETIMEDOUT|EAI_AGAIN|HTTP 50[234]/i.test(error.message)) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** i));
    }
  }
}
async function load(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function gameInput(value) {
  return Object.fromEntries(['sourceId', 'sourceUrl', 'sourceTitle', 'eventName', 'sourceDate', 'listMeta'].map(key => [key, value[key]]));
}
// A fixed minute maps to a small packet. A full hour covers the whole current
// catalog, while changed entries are repeated in spare slots when possible.
function packets(kind, records, now) {
  const selected = records.filter(row => fresh(row.checkedAt, now, 3 * 86400000));
  if (!selected.length) return [];
  const limit = kind === 'master' ? 60 : 120;
  if (selected.length > limit) throw Error(kind + ' catalog exceeds bounded packet capacity');
  const buckets = Array.from({ length: 60 }, () => []);
  selected.forEach((row, i) => buckets[i % 60].push(row.command));
  // Empty minutes repeat the newest entries instead of fetching an empty file.
  buckets.forEach((items, i) => { if (!items.length) items.push(selected[i % selected.length].command); });
  return buckets.map((items, slot) => ({ schema: 1, kind, generatedAt: now.toISOString(), slot,
    checkedAt: items.map(item => selected.find(row => row.command === item).checkedAt), items }));
}
async function collect({ directory = path.join(__dirname, 'docs'), now = new Date(),
  fetchMaster = g.fetchPage, fetchEvent = e.fetchPage } = {}) {
  const stateFile = path.join(directory, 'state.json');
  const old = await load(stateFile) || { master: {}, event: {} };
  const state = structuredClone(old), reports = { master: { errors: [], discovered: 0, refreshed: 0 }, event: { errors: [], discovered: 0, refreshed: 0 } };
  let games = [];
  for (let page = 1; page <= 2; page++) {
    try {
      const html = await retry(() => fetchMaster(g.RECENT + '&page=' + page));
      games.push(...g.parseRecentPage(html));
      if (page >= g.recentPageCount(html)) break;
    } catch (error) { reports.master.errors.push('page ' + page + ': ' + error.message); }
  }
  games = [...new Map(games.map(row => [row.sourceId, gameInput(row)])).values()];
  reports.master.discovered = games.length;
  for (const game of games) {
    const previous = old.master[game.sourceId], metadata = hash(game);
    if (previous?.metadata === metadata && fresh(previous.checkedAt, now, 86400000)) continue;
    try {
      const body = await retry(() => fetchMaster(g.detailUrl(game)));
      if (Buffer.byteLength(body) > 120000) throw Error('game body exceeds import limit');
      g.parseDetail(body, game, now.toISOString());
      state.master[game.sourceId] = { command: { action: 'ingest', game, body }, metadata, checkedAt: now.toISOString() };
      reports.master.refreshed++;
    } catch (error) { reports.master.errors.push(game.sourceId + ': ' + error.message); }
  }
  let summaries = [];
  try { summaries = await e.crawlCatalog({ fetcher: url => retry(() => fetchEvent(url)), now }); }
  catch (error) { reports.event.errors.push(error.message); }
  reports.event.discovered = summaries.length;
  const details = [];
  for (const summary of summaries) {
    const previous = old.event[summary.tourId], metadata = hash(summary);
    const unchanged = previous?.metadata === metadata;
    state.event[summary.tourId] = { command: { action: 'ingest', summary,
      ...(unchanged && previous.command.body ? { body: previous.command.body } : {}) }, metadata,
      checkedAt: now.toISOString(), detailsCheckedAt: previous?.detailsCheckedAt || '' };
    if (!unchanged || !fresh(previous?.detailsCheckedAt, now, 3600000)) details.push(summary);
  }
  details.sort((a, b) => (state.event[a.tourId].detailsCheckedAt || '').localeCompare(state.event[b.tourId].detailsCheckedAt || '') || b.tourId - a.tourId);
  for (const summary of details.slice(0, 12)) {
    try {
      const body = await retry(() => fetchEvent(summary.url));
      if (!e.parseDetail(body, summary)) throw Error('not a Chinese-chess event');
      if (Buffer.byteLength(body) > 600000) throw Error('event body exceeds import limit');
      state.event[summary.tourId].command.body = body;
      state.event[summary.tourId].detailsCheckedAt = now.toISOString();
      reports.event.refreshed++;
    } catch (error) { reports.event.errors.push(summary.tourId + ': ' + error.message); }
  }
  // Retain previous valid records on partial source failures; do not publish
  // a failed fetch as an empty catalog. Keep a bounded recent working set.
  for (const kind of ['master', 'event']) {
    const ids = kind === 'master' ? games.map(row => row.sourceId) : summaries.map(row => row.tourId);
    const retainPrevious = !ids.length || reports[kind].errors.length;
    const candidates = [...ids.map(id => [String(id), state[kind][id]]), ...(retainPrevious ? Object.entries(state[kind]) : [])];
    const rows = [...new Map(candidates).entries()]
      .filter(([, row]) => row && fresh(row.checkedAt, now, 3 * 86400000))
      .slice(0, kind === 'master' ? 60 : 120);
    state[kind] = Object.fromEntries(rows);
    const output = packets(kind, rows.map(([, row]) => row), now);
    await fs.mkdir(path.join(directory, kind), { recursive: true });
    for (const packet of output) {
      const body = JSON.stringify(packet);
      if (Buffer.byteLength(body) > 1250000) throw Error('packet exceeds bounded cloud read size');
      await fs.writeFile(path.join(directory, kind, String(packet.slot).padStart(2, '0') + '.json'), body + '\n');
    }
  }
  const result = { schema: 1, generatedAt: now.toISOString(), status: Object.values(reports).every(r => !r.errors.length && r.discovered) ? 'success' : 'partial', reports,
    cached: { master: Object.keys(state.master).length, event: Object.keys(state.event).length } };
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(stateFile, JSON.stringify(state) + '\n');
  await fs.writeFile(path.join(directory, 'status.json'), JSON.stringify(result, null, 2) + '\n');
  await fs.writeFile(path.join(directory, 'index.html'), '<!doctype html><meta charset="utf-8"><title>象棋公开采集缓存</title><h1>象棋公开采集缓存</h1><p>公开棋谱与赛事缓存，不含用户数据。</p><p><a href="status.json">最近采集状态</a></p>');
  await fs.writeFile(path.join(directory, '.nojekyll'), '');
  return result;
}
if (require.main === module) collect().then(result => {
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== 'success') process.exitCode = 1;
}).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { collect, packets, fresh, hash };
