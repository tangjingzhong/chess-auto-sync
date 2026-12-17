'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { collect, packets } = require('../collect.cjs');
const now = new Date('2026-12-17T05:00:00Z');
const summary = { tourId: 12345, name: '测试象棋赛', place: '福建', startDate: '2026-12-17', endDate: '2026-12-18', url: 'http://www.dpxq.com/hldcg/tour_12345.html', source: '东萍象棋网' };
const row = (id, year = '2026') => `<div><p class="tname"><a href="tour_${id}.html">测试象棋赛</a></p><p class="tplace">福建</p><p class="tdate">${year}-12-17</p><p class="tdate">${year}-12-18</p></div>`;
test('packets cover every record within an hour and reject stale data or oversized catalogs', () => {
  const records = Array.from({ length: 99 }, (_, i) => ({ command: { action: 'ingest', summary: { tourId: i + 1 } }, checkedAt: now.toISOString() }));
  const output = packets('event', records, now);
  assert.equal(output.length, 60);
  assert.equal(new Set(output.flatMap(p => p.items.map(v => v.summary.tourId))).size, 99);
  assert.ok(output.every(p => p.items.length <= 2));
  assert.deepEqual(packets('event', [{ ...records[0], checkedAt: '2025-01-01' }], now), []);
  assert.throws(() => packets('master', Array(61).fill(records[0]), now), /capacity/);
});
test('failed sources retain valid cache without renewing its verification time', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chess-collect-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const checkedAt = '2026-12-16T12:00:00.000Z';
  await fs.writeFile(path.join(directory, 'state.json'), JSON.stringify({ master: { A: { command: { action: 'ingest', game: { sourceId: 'A' }, body: '{}' }, checkedAt } }, event: {} }));
  const offline = async () => { throw Error('source offline'); };
  const report = await collect({ directory, now, fetchMaster: offline, fetchEvent: offline });
  assert.equal(report.status, 'partial');
  const packet = JSON.parse(await fs.readFile(path.join(directory, 'master/00.json')));
  assert.deepEqual(packet.checkedAt, [checkedAt]);
  assert.equal(packet.items[0].game.sourceId, 'A');
});
test('mixed home entries stay out of chess catalog; detail failure preserves the summary', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chess-collect-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const report = await collect({ directory, now,
    fetchMaster: async () => { throw Error('offline'); },
    fetchEvent: async url => {
      if (url.includes('tour_')) throw Error('detail offline');
      return '<title>象棋赛事</title>' + (url.includes('index_') ? row(12345) + row(12344, '2025') : row(12345) + row(99999));
    } });
  assert.equal(report.cached.event, 1);
  const packet = JSON.parse(await fs.readFile(path.join(directory, 'event/00.json')));
  assert.equal(packet.items[0].summary.tourId, summary.tourId);
  assert.equal(packet.items[0].body, undefined);
  assert.match(report.reports.event.errors[0], /detail offline/);
});
test('one successful master page cannot discard records from a failed page', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chess-collect-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const checkedAt = '2026-12-16T12:00:00.000Z';
  await fs.writeFile(path.join(directory, 'state.json'), JSON.stringify({ master: { OLD: { command: { action: 'ingest', game: { sourceId: 'OLD' }, body: '{}' }, checkedAt } }, event: {} }));
  const report = await collect({ directory, now,
    fetchMaster: async url => {
      if (!url.includes('page=1')) throw Error('offline');
      return '<div class="xg-row"><a href="/xqgame/gview.asp?id=NEW">棋谱</a><div class="xg-game">红 先胜 黑</div><div class="xg-match">测试赛</div><div class="xg-meta">2026-12-17</div><div class="xg-pages"><a href="?tab=new&page=2">2</a></div>';
    }, fetchEvent: async () => { throw Error('offline'); } });
  assert.equal(report.reports.master.discovered, 1);
  assert.equal(report.cached.master, 1);
  const packet = JSON.parse(await fs.readFile(path.join(directory, 'master/00.json')));
  assert.equal(packet.items[0].game.sourceId, 'OLD');
  assert.deepEqual(packet.checkedAt, [checkedAt]);
});
