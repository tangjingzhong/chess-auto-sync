const STATUS_TEXT = { upcoming: '即将开赛', ongoing: '正在进行', finished: '已结束', unknown: '日期待定' };

function chinaDate(now = new Date()) {
  return new Date(new Date(now).getTime() + 8 * 3600000).toISOString().slice(0, 10);
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function eventStatus(event, now = new Date()) {
  const today = chinaDate(now);
  const start = validDate(event.startDate) ? event.startDate : '';
  const end = validDate(event.endDate) ? event.endDate : '';
  if (start && end && end < start) return 'unknown';
  if (end && end < today) return 'finished';
  if (start && start > today) return 'upcoming';
  if (start && end) return 'ongoing';
  // A source section can supply a status when the published schedule is incomplete.
  const age = new Date(now) - new Date(event.lastSyncedAt || event.crawledAt || 0);
  if (age >= 0 && age < 86400000 && STATUS_TEXT[event.sourceStatus]) return event.sourceStatus;
  return 'unknown';
}

function dateLabel(value) {
  if (validDate(value)) return value;
  const month = /^(\d{4})-(0[1-9]|1[0-2])-99$/.exec(value || '');
  return month ? month[1] + '-' + month[2] + '（日期待定）' : '待公布';
}

function normalizeEvent(event, now = new Date()) {
  const status = eventStatus(event, now);
  return { ...event, status, statusText: STATUS_TEXT[status],
    dateRange: dateLabel(event.startDate) + ' ～ ' + dateLabel(event.endDate) };
}

function selectEvents(events, options = {}, now = new Date()) {
  const list = events.filter(event => event.name && event.hidden !== true)
    .map(event => normalizeEvent(event, now));
  const counts = { upcoming: 0, ongoing: 0, finished: 0, unknown: 0 };
  list.forEach(event => counts[event.status]++);
  const selected = list.filter(event => !options.status || event.status === options.status);
  const rank = { ongoing: 0, upcoming: 1, finished: 2, unknown: 3 };
  selected.sort((a, b) => rank[a.status] - rank[b.status] ||
    (a.status === 'upcoming' ? (a.startDate || '').localeCompare(b.startDate || '') : (b.startDate || '').localeCompare(a.startDate || '')) ||
    String(b.tourId || b._id).localeCompare(String(a.tourId || a._id)));
  const page = Math.max(1, Math.trunc(Number(options.page)) || 1);
  const pageSize = Math.max(1, Math.min(100, Math.trunc(Number(options.pageSize)) || 10));
  return { total: selected.length, counts, page, pageSize, asOfDate: chinaDate(now),
    list: selected.slice((page - 1) * pageSize, page * pageSize) };
}

module.exports = { STATUS_TEXT, chinaDate, validDate, eventStatus, dateLabel, normalizeEvent, selectEvents };
