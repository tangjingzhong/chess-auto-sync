const http = require('http');
const https = require('https');
const { TextDecoder } = require('util');
const cheerio = require('cheerio');
const { chinaDate, validDate } = require('./event-model');
const BASE = 'http://www.dpxq.com/hldcg/';

function fetchPage(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    if (!['www.dpxq.com', 'dpxq.com'].includes(parsed.hostname) || !['http:', 'https:'].includes(parsed.protocol)) {
      reject(new Error('Unsupported source URL')); return;
    }
    const req = (parsed.protocol === 'https:' ? https : http).get(parsed, {
      headers: { 'User-Agent': 'ChessEventsSync/1.0', 'Accept-Encoding': 'identity' }
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 3) {
        res.resume(); resolve(fetchPage(new URL(res.headers.location, url).href, redirects + 1)); return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error('Source HTTP ' + res.statusCode)); return; }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 3 * 1024 * 1024) { req.destroy(new Error('Source page too large')); return; }
        chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        const header = buffer.subarray(0, 2048).toString('ascii') + (res.headers['content-type'] || '');
        resolve(new TextDecoder(/utf-8/i.test(header) ? 'utf-8' : 'gb18030').decode(buffer));
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('Source request timed out')), 10000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
  });
}

async function fetchRetry(url, fetcher = fetchPage) {
  try { return await fetcher(url); } catch (_) {
    if (fetcher === fetchPage) await new Promise(resolve => setTimeout(resolve, 1500));
    return fetcher(url);
  }
}

function parseList(html) {
  const $ = cheerio.load(html);
  const events = new Map();
  let sourceStatus = '';
  $('p.tcomm, p.tname').each((_, element) => {
    const node = $(element);
    if (node.hasClass('tcomm')) {
      const text = node.text();
      sourceStatus = /即将/.test(text) ? 'upcoming' : /正在/.test(text) ? 'ongoing' : /已经结束/.test(text) ? 'finished' : '';
      return;
    }
    const link = node.find('a[href*="tour_"]').first();
    const match = (link.attr('href') || '').match(/tour_(\d+)\.html/);
    if (!match) return;
    const row = node.parent();
    const dates = row.find('p.tdate').map((_, date) => $(date).text().trim()).get();
    const event = { tourId: Number(match[1]), name: link.text().trim(), place: row.find('p.tplace').text().trim(),
      startDate: dates[0] || '', endDate: dates[1] || '', url: new URL(link.attr('href'), BASE).href, source: '东萍象棋网' };
    if (sourceStatus) event.sourceStatus = sourceStatus;
    if (event.name) events.set(event.tourId, event);
  });
  if (events.size < 1 || !/赛事|比赛/.test($('title').text())) throw new Error('赛事目录格式变化，保留旧数据');
  return [...events.values()];
}

function multiline($, node) {
  const copy = $(node).clone();
  copy.find('script,style,iframe').remove();
  copy.find('br').replaceWith('\n');
  copy.find('p,div,tr').append('\n');
  return copy.text().replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function parseDetail(html, event) {
  const $ = cheerio.load(html);
  const title = $('#tourTitle').text().trim();
  if (!title || !$('#bisaixinxi').length) throw new Error('赛事详情格式变化：' + event.tourId);
  const info = multiline($, $('#bisaixinxi'));
  const field = label => (info.match(new RegExp(label + '[：:]([^\\n]*)')) || [])[1]?.trim() || '';
  if (!/^象棋(?:\s|$)/.test(field('比赛项目'))) return null;
  const tables = [];
  const rules = $('#dpxq_info').clone();
  rules.find('table').filter((_, table) => !$(table).parents('table').length).each((_, table) => {
    const rows = $(table).find('tr').map((_, row) => [$(row).children('td,th').map((_, cell) => multiline($, cell)).get()]).get();
    $(table).replaceWith('\n&lt;&lt;TABLE_' + tables.length + '&gt;&gt;\n');
    tables.push(rows);
  });
  const newsLinks = [];
  $('a[href]').each((_, a) => {
    const href = $(a).attr('href');
    if (!/^(?:\/hldcg\/)?news_\d+\.html$/.test(href)) return;
    const url = new URL(href, BASE).href;
    if (!newsLinks.some(link => link.url === url)) newsLinks.push({ title: $(a).text().trim(), url });
  });
  const result = { ...event, name: title, place: field('比赛地点') || event.place,
    startDate: field('开始日期') || event.startDate, endDate: field('结束日期') || event.endDate,
    rounds: field('比赛轮次'), newsLinks, detailsSyncedAt: new Date().toISOString() };
  // An absent regulation block is not evidence that existing regulations were removed.
  if (rules.length && multiline($, rules)) {
    result.regulation = multiline($, rules);
    result.regulationTables = tables;
  }
  return result;
}

async function crawlCatalog({ fetcher = fetchPage, now = new Date(), maxPages = 10 } = {}) {
  const cutoff = chinaDate(new Date(new Date(now).getTime() - 90 * 86400000));
  const home = parseList(await fetchRetry(BASE, fetcher));
  const homeById = new Map(home.map(row => [row.tourId, row]));
  const events = new Map();
  for (let page = 1; page <= maxPages; page++) {
    const rows = parseList(await fetchRetry(BASE + 'index_0_' + page + '_0_xm_u8C61_u68CB.html', fetcher));
    let crossedCutoff = false;
    for (const row of rows) {
      if (validDate(row.endDate) && row.endDate < cutoff) { crossedCutoff = true; continue; }
      const section = homeById.get(row.tourId)?.sourceStatus;
      events.set(row.tourId, { ...row, ...(section ? { sourceStatus: section } : {}) });
    }
    if (crossedCutoff) return [...events.values()];
  }
  throw new Error('赛事目录超过抓取页数限制，本次不覆盖旧数据');
}
module.exports = { BASE, fetchPage, fetchRetry, parseList, parseDetail, crawlCatalog };
