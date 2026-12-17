'use strict';
const https = require('https');
const http = require('http');
const BASE = 'https://www.gdchess.com';
const RECENT = BASE + '/xqgame/index.asp?tab=new';
const INITIAL_FEN = 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1';

function sourceUrl(url) {
  const parsed = new URL(url);
  if (parsed.hostname !== 'www.gdchess.com' || !['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.port) {
    throw new Error('不支持的广象网地址');
  }
  return parsed;
}
function requestPage(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    const parsed = sourceUrl(url);
    const req = (parsed.protocol === 'https:' ? https : http).get(parsed, { headers: { 'User-Agent': 'ChineseChessLibrary/1.1', Accept: 'application/json,text/html' } }, response => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location && redirects < 3) {
        response.resume(); return resolve(requestPage(new URL(response.headers.location, url).href, redirects + 1));
      }
      if (response.statusCode !== 200) { response.resume(); return reject(new Error('广象网 HTTP ' + response.statusCode)); }
      const chunks = []; let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) req.destroy(new Error('广象网响应超过大小限制'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('aborted', () => reject(new Error('广象网响应中断')));
      response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '')));
    });
    const timer = setTimeout(() => req.destroy(new Error('广象网请求超时')), 12000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
  });
}
function createPageFetcher(request = requestPage) {
  return async function fetchPage(url) {
    const parsed = sourceUrl(url);
    try { return await request(parsed.href); }
    catch (error) {
      if (parsed.protocol !== 'https:' || !/HTTP 5\d\d|超时|timeout|ECONN|ETIMEDOUT|EAI_AGAIN|响应中断/i.test(error.message)) throw error;
      // The source's original public HTTP endpoint is a bounded fallback;
      // parsing and move validation still run before any cloud write.
      parsed.protocol = 'http:';
      return request(parsed.href);
    }
  };
}
const fetchPage = createPageFetcher();
function text(value) {
  return String(value || '').replace(/<br\s*\/?\s*>|<\/(?:div|p|li)>/gi, ' ').replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}
function toDate(value) {
  const raw = String(value || '').trim();
  const match = raw.match(/^(\d{4})-?(\d{2})-?(\d{2})(?:$|[^0-9])/);
  if (!match) return '';
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  const parsed = new Date(date + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : '';
}
function recentPageCount(html) {
  return Math.max(1, ...Array.from(String(html).matchAll(/(?:&amp;|&)page=(\d+)/g), m => Number(m[1])));
}
function parseRecentPage(html, page = 1) {
  const rows = [];
  const pattern = /<div\s+class="xg-row">([\s\S]*?)(?=<div\s+class="xg-row">|<div\s+class="xg-pages">|<\/body>)/gi;
  for (const match of String(html).matchAll(pattern)) {
    const row = match[1];
    const link = row.match(/href="\/xqgame\/gview\.asp\?id=([A-Za-z0-9]+)"/i);
    const title = row.match(/<div\s+class="xg-game">([\s\S]*?)<\/div>/i);
    const event = row.match(/<div\s+class="xg-match">([\s\S]*?)<\/div>/i);
    const meta = row.match(/<div\s+class="xg-meta">([\s\S]*?)<\/div>/i);
    if (!link || !event || !title || !meta) continue;
    const listMeta = text(meta[1]);
    const sourceDate = toDate(listMeta);
    const sourceTitle = text(title[1]);
    const eventName = text(event[1]);
    if (!sourceDate || !sourceTitle || !eventName) throw new Error('列表棋谱缺少真实日期、棋手或赛事');
    rows.push({ sourceId: link[1], sourceUrl: BASE + '/xqgame/gview.asp?id=' + link[1], sourceTitle, eventName, listMeta, sourceDate, page });
  }
  if (!rows.length) throw new Error('广象网列表未识别到棋谱，可能是页面改版或访问失败');
  return rows;
}
function detailUrl(game) {
  if (!/^[A-Za-z0-9]{1,64}$/.test(game.sourceId || '')) throw new Error('来源编号无效');
  return BASE + '/asp/api.asp?type=getGameData&cc=' + encodeURIComponent(game.sourceId);
}
function boardFromFen(fen) {
  const rows = String(fen).split(/\s+/)[0].split('/');
  const board = rows.map(row => { const cells = []; for (const ch of row) /[1-9]/.test(ch) ? cells.push(...Array(Number(ch)).fill('')) : cells.push(ch); return cells; });
  if (board.length !== 10 || board.some(row => row.length !== 9 || row.some(p => p && !/[rnbakcpRNBAKCP]/.test(p)))) throw new Error('初始棋盘无效');
  return board;
}
function validateMoves(moves, fen = INITIAL_FEN) {
  if (!Array.isArray(moves) || moves.length < 2 || moves.length > 500) throw new Error('棋步数量异常');
  const board = boardFromFen(fen); let redTurn = String(fen).split(/\s+/)[1] !== 'b';
  for (const move of moves) {
    if (!/^[a-i][0-9][a-i][0-9]$/.test(move)) throw new Error('棋步坐标无效');
    const x = move.charCodeAt(0) - 97, y = 9 - Number(move[1]);
    const tx = move.charCodeAt(2) - 97, ty = 9 - Number(move[3]);
    const piece = board[y][x], target = board[ty][tx];
    if (!piece || (piece === piece.toUpperCase()) !== redTurn) throw new Error('棋步轮次或起点无效');
    if ((x === tx && y === ty) || (target && (target === target.toUpperCase()) === redTurn)) throw new Error('棋步目标占有己方棋子');
    board[ty][tx] = piece; board[y][x] = ''; redTurn = !redTurn;
  }
  return true;
}
function decodeMoves(encoded, bottomOrigin = false) {
  if (!/^(?:[0-8][0-9][0-8][0-9]){2,500}$/.test(encoded || '')) throw new Error('棋步编码不完整或无效');
  const moves = [];
  const rank = y => bottomOrigin ? Number(y) : 9 - Number(y);
  for (let i = 0; i < encoded.length; i += 4) moves.push(String.fromCharCode(97 + Number(encoded[i])) + rank(encoded[i+1]) + String.fromCharCode(97 + Number(encoded[i+2])) + rank(encoded[i+3]));
  return moves;
}
function parseDetail(body, game, discoveredAt = new Date().toISOString()) {
  let red, black, result, date, eventName, encoded, bottomOrigin = false, initialFen = INITIAL_FEN;
  let roundName = text(game.listMeta || '').replace(/^\d{4}-\d{2}-\d{2}\s*/, '');
  const raw = String(body).replace(/^\uFEFF/, '').trim();
  if (raw.startsWith('{')) {
    const response = JSON.parse(raw), data = response.data;
    if (response.success !== true || !data) throw new Error('棋谱接口失败：' + text(response.errMsg || '未返回成功数据'));
    if (String(data.cCommId || '').toLowerCase() !== String(game.sourceId).toLowerCase()) throw new Error('接口返回的棋谱编号不符');
    red = text(data.RName); black = text(data.BName); date = toDate(data.MatchDate);
    const title = text(data.title);
    const verdict = title.match(/先\s*(胜|负|和)/);
    result = verdict && { 胜: '红胜', 负: '黑胜', 和: '和棋' }[verdict[1]];
    encoded = String(data.Contents || '').trim();
    // The public JSON API stores ranks from Red's side. Legacy MOVE_STR
    // stores ranks from the top of the board, so only that format is inverted.
    bottomOrigin = true;
    eventName = text(game.eventName);
    if (data.cInit) {
      if (!String(data.cInit).includes('/')) throw new Error('暂不支持该来源的非标准初始局面');
      initialFen = String(data.cInit).trim();
    }
    if (Number(data.moves) !== encoded.length / 4) throw new Error('接口棋步数量与完整棋步数据不一致');
  } else {
    const title = text((raw.match(/<title>([\s\S]*?)<\/title>/i) || [])[1]);
    const info = text((raw.match(/<div\s+class="title-meta">([\s\S]*?)<\/div>/i) || [])[1]);
    const players = title.match(/^(.+?)\s+先(胜|负|和)\s+(.+?)\s+(?=\d{4})/);
    if (!players) throw new Error('旧详情页棋手或结果无法识别');
    red = text(players[1]); black = text(players[3]); result = { 胜: '红胜', 负: '黑胜', 和: '和棋' }[players[2]];
    encoded = (raw.match(/MOVE_STR\s*=\s*"([0-9]+)"/i) || [])[1];
    date = toDate((info.match(/日期\s*[:：]\s*(\d{8})/) || [])[1]) || toDate(game.sourceDate);
    eventName = text(game.eventName) || text((info.match(/^(.*?)\s+第[^ ]+\s+日期/) || [])[1]);
  }
  if (!red || !black || !result || !date || !eventName) throw new Error('棋谱缺少棋手、结果、赛事或真实比赛日期');
  const moves = decodeMoves(encoded, bottomOrigin); validateMoves(moves, initialFen);
  return { title: red + ' vs ' + black, sourceTitle: game.sourceTitle, subtitle: eventName, eventName, roundName,
    type: 'master_game', category: '大师对局', redPlayer: { name: red }, blackPlayer: { name: black }, result,
    initialFen, moves, totalMoves: moves.length, tags: ['大师对局', '广象网'], source: 'gdchess.com',
    sourceId: game.sourceId, sourceUrl: game.sourceUrl, sourceDate: date, status: 'published', isSample: false,
    viewCount: 0, favoriteCount: 0, createTime: discoveredAt, lastSyncedAt: discoveredAt };
}
module.exports = { BASE, RECENT, INITIAL_FEN, fetchPage, createPageFetcher, text, toDate, recentPageCount, parseRecentPage, detailUrl, parseDetail, validateMoves };
