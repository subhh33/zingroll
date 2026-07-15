const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { BQ_API_URL, BQ_TOKEN, PROJECT, DATASET, PORT } = require('./config');

const DS = `${PROJECT}.${DATASET}`;
const PUBLIC_DIR = path.join(__dirname, 'public');

const DEFAULT_MAX_RESULTS = 10000;

function bq(query, params, maxResults) {
  return new Promise((resolve, reject) => {
    // The proxy silently caps responses at 100 rows unless maxResults is set explicitly.
    const body = JSON.stringify({ query, params: params || {}, maxResults: maxResults || DEFAULT_MAX_RESULTS });
    const url = new URL(BQ_API_URL);
    const req = https.request(
      {
        hostname: url.hostname,
        path: url.pathname,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${BQ_TOKEN}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            if (!json.ok) return reject(new Error(json.error || `BigQuery error (HTTP ${res.statusCode})`));
            resolve(json.rows || []);
          } catch (e) {
            reject(new Error(`Bad response from BigQuery proxy: ${data.slice(0, 200)}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ---- table discovery (which dated tables actually exist right now) ----
let tableCache = { at: 0, today: null, finalized: [] };
async function getTables() {
  const now = Date.now();
  if (now - tableCache.at < 20000 && tableCache.today) return tableCache;
  const [intradayRows, finalizedRows] = await Promise.all([
    bq(
      `SELECT table_name FROM \`${DS}.INFORMATION_SCHEMA.TABLES\` WHERE table_name LIKE @pat ORDER BY table_name DESC LIMIT 1`,
      { pat: 'events\\_intraday\\_%' }
    ),
    bq(
      `SELECT table_name FROM \`${DS}.INFORMATION_SCHEMA.TABLES\` WHERE table_name LIKE @pat AND table_name NOT LIKE @pat2 ORDER BY table_name DESC LIMIT 30`,
      { pat: 'events\\_%', pat2: 'events\\_intraday\\_%' }
    ),
  ]);
  const today = intradayRows[0] ? intradayRows[0].table_name.replace('events_intraday_', '') : null;
  const finalized = finalizedRows.map((r) => r.table_name.replace('events_', ''));
  tableCache = { at: now, today, finalized };
  return tableCache;
}

function unionSql(selectCols, finalizedDates, today, extraWhere) {
  const parts = [];
  if (finalizedDates.length) {
    parts.push(`SELECT ${selectCols} FROM \`${DS}.events_*\` WHERE _TABLE_SUFFIX IN UNNEST(@dates) ${extraWhere || ''}`);
  }
  if (today) {
    parts.push(`SELECT ${selectCols} FROM \`${DS}.events_intraday_*\` WHERE _TABLE_SUFFIX = @today ${extraWhere || ''}`);
  }
  return parts.join('\nUNION ALL\n');
}

const DIM_COLUMNS = {
  platform: 'platform',
  device: 'device.category',
  country: 'geo.country',
};

async function handleKpis() {
  const { today, finalized } = await getTables();
  const last7Dates = finalized.slice(0, 6);
  const [todayStatsRows, topEventRows, last7Rows] = await Promise.all([
    today
      ? bq(`SELECT COUNT(*) total, COUNT(DISTINCT user_pseudo_id) users FROM \`${DS}.events_intraday_*\` WHERE _TABLE_SUFFIX = @today`, { today })
      : Promise.resolve([{ total: 0, users: 0 }]),
    today
      ? bq(`SELECT event_name, COUNT(*) c FROM \`${DS}.events_intraday_*\` WHERE _TABLE_SUFFIX = @today GROUP BY event_name ORDER BY c DESC LIMIT 1`, { today })
      : Promise.resolve([]),
    bq(`SELECT COUNT(*) c FROM \`${DS}.events_*\` WHERE _TABLE_SUFFIX IN UNNEST(@dates)`, { dates: last7Dates }),
  ]);
  const todayTotal = Number(todayStatsRows[0]?.total) || 0;
  const last7Total = (Number(last7Rows[0]?.c) || 0) + todayTotal;
  return {
    today,
    todayTotal,
    todayActiveUsers: Number(todayStatsRows[0]?.users) || 0,
    topEventToday: topEventRows[0]?.event_name || null,
    topEventTodayCount: Number(topEventRows[0]?.c) || 0,
    last7Total,
  };
}

async function handleTrend(days) {
  const { today, finalized } = await getTables();
  const dates = finalized.slice(0, Math.max(days - 1, 0));
  const rows = [];
  if (dates.length) {
    const r = await bq(`SELECT _TABLE_SUFFIX suffix, COUNT(*) c FROM \`${DS}.events_*\` WHERE _TABLE_SUFFIX IN UNNEST(@dates) GROUP BY suffix`, { dates });
    rows.push(...r);
  }
  if (today) {
    const r = await bq(`SELECT COUNT(*) c FROM \`${DS}.events_intraday_*\` WHERE _TABLE_SUFFIX = @today`, { today });
    rows.push({ suffix: today, c: r[0]?.c || 0 });
  }
  rows.sort((a, b) => a.suffix.localeCompare(b.suffix));
  return rows.map((r) => ({ date: r.suffix, count: Number(r.c), live: r.suffix === today }));
}

async function handleTopEvents(scope, limit) {
  const { today, finalized } = await getTables();
  if (scope === 'today') {
    if (!today) return [];
    const rows = await bq(
      `SELECT event_name, COUNT(*) c FROM \`${DS}.events_intraday_*\` WHERE _TABLE_SUFFIX = @today GROUP BY event_name ORDER BY c DESC LIMIT @limit`,
      { today, limit }
    );
    return rows.map((r) => ({ name: r.event_name, count: Number(r.c) }));
  }
  const dates = finalized.slice(0, 6);
  const inner = unionSql('event_name', dates, today);
  const rows = await bq(`SELECT event_name, COUNT(*) c FROM (${inner}) GROUP BY event_name ORDER BY c DESC LIMIT @limit`, { dates, today, limit });
  return rows.map((r) => ({ name: r.event_name, count: Number(r.c) }));
}

async function handleBreakdown(dim, scope, limit) {
  const col = DIM_COLUMNS[dim];
  if (!col) throw new Error(`invalid dim: ${dim}`);
  const { today, finalized } = await getTables();
  if (scope === 'today') {
    if (!today) return [];
    const rows = await bq(
      `SELECT ${col} dim, COUNT(*) c FROM \`${DS}.events_intraday_*\` WHERE _TABLE_SUFFIX = @today AND ${col} IS NOT NULL GROUP BY dim ORDER BY c DESC LIMIT @limit`,
      { today, limit }
    );
    return rows.map((r) => ({ name: r.dim, count: Number(r.c) }));
  }
  const dates = finalized.slice(0, 6);
  const inner = unionSql(`${col} AS dim`, dates, today, `AND ${col} IS NOT NULL`);
  const rows = await bq(`SELECT dim, COUNT(*) c FROM (${inner}) GROUP BY dim ORDER BY c DESC LIMIT @limit`, { dates, today, limit });
  return rows.map((r) => ({ name: r.dim, count: Number(r.c) }));
}

async function handleDates() {
  const { today, finalized } = await getTables();
  return { today, dates: today ? [today, ...finalized] : finalized };
}

async function handleLive(limit, platform, before, date, userFilter) {
  const { today, finalized } = await getTables();
  if (!today && !finalized.length) return { today: null, date: null, isLive: false, events: [], series: [] };

  const targetDate = date && (date === today || finalized.includes(date)) ? date : today;
  const isLive = targetDate === today;
  const fromTable = isLive ? `${DS}.events_intraday_*` : `${DS}.events_*`;

  const hasPlatform = platform && platform !== 'all';
  const hasUser = typeof userFilter === 'string' && userFilter.trim().length > 0;
  const userLike = hasUser ? `%${userFilter.trim()}%` : null;

  const feedParams = { date: targetDate, limit };
  let feedWhere = `_TABLE_SUFFIX = @date`;
  if (hasPlatform) {
    feedWhere += ` AND platform = @platform`;
    feedParams.platform = platform;
  }
  if (hasUser) {
    feedWhere += ` AND user_id LIKE @userLike`;
    feedParams.userLike = userLike;
  }
  if (before) {
    feedWhere += ` AND event_timestamp < @before`;
    feedParams.before = before;
  }

  const seriesParams = { date: targetDate };
  let seriesWhere = `_TABLE_SUFFIX = @date`;
  if (hasPlatform) {
    seriesWhere += ` AND platform = @platform`;
    seriesParams.platform = platform;
  }
  if (hasUser) {
    seriesWhere += ` AND user_id LIKE @userLike`;
    seriesParams.userLike = userLike;
  }
  const seriesSql = isLive
    ? `SELECT FORMAT_TIMESTAMP('%H:%M', TIMESTAMP_TRUNC(TIMESTAMP_MICROS(event_timestamp), MINUTE)) bucket, COUNT(*) c
       FROM \`${fromTable}\`
       WHERE ${seriesWhere} AND event_timestamp > UNIX_MICROS(TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 30 MINUTE))
       GROUP BY bucket ORDER BY bucket`
    : `SELECT FORMAT_TIMESTAMP('%H:00', TIMESTAMP_TRUNC(TIMESTAMP_MICROS(event_timestamp), HOUR)) bucket, COUNT(*) c
       FROM \`${fromTable}\`
       WHERE ${seriesWhere}
       GROUP BY bucket ORDER BY bucket`;

  const [rows, seriesRows, totalRows] = await Promise.all([
    bq(
      `SELECT event_timestamp, event_name, platform, device.category cat, geo.country country, geo.city city, user_pseudo_id, user_id
       FROM \`${fromTable}\` WHERE ${feedWhere} ORDER BY event_timestamp DESC LIMIT @limit`,
      feedParams
    ),
    bq(seriesSql, seriesParams),
    bq(`SELECT COUNT(*) c FROM \`${fromTable}\` WHERE ${seriesWhere}`, seriesParams),
  ]);
  return {
    today,
    date: targetDate,
    isLive,
    total: Number(totalRows[0]?.c) || 0,
    events: rows.map((r) => ({
      id: `${r.user_pseudo_id}_${r.event_timestamp}`,
      ts: Math.floor(Number(r.event_timestamp) / 1000),
      rawTs: Number(r.event_timestamp),
      name: r.event_name,
      platform: r.platform,
      device: r.cat,
      originalId: r.user_id || null,
      country: r.country,
      city: r.city,
      user: r.user_pseudo_id,
    })),
    series: seriesRows.map((r) => ({ bucket: r.bucket, count: Number(r.c) })),
  };
}

function assertSafeTableName(table) {
  if (typeof table !== 'string' || !/^[A-Za-z0-9_]+$/.test(table)) {
    throw new Error('invalid table name');
  }
}

async function handleDbTables() {
  const rows = await bq(
    `SELECT table_id, row_count, size_bytes, TIMESTAMP_MILLIS(last_modified_time) last_modified
     FROM \`${DS}.__TABLES__\` ORDER BY table_id DESC LIMIT 500`
  );
  return rows.map((r) => ({
    name: r.table_id,
    rowCount: Number(r.row_count) || 0,
    sizeBytes: Number(r.size_bytes) || 0,
    lastModified: r.last_modified ? r.last_modified.value : null,
  }));
}

async function handleDbSchema(table) {
  assertSafeTableName(table);
  const rows = await bq(
    `SELECT column_name, data_type, ordinal_position FROM \`${DS}.INFORMATION_SCHEMA.COLUMNS\`
     WHERE table_name = @table ORDER BY ordinal_position`,
    { table }
  );
  return rows.map((r) => ({ name: r.column_name, type: r.data_type, position: Number(r.ordinal_position) }));
}

async function handleDbRows(table, limit) {
  assertSafeTableName(table);
  const rows = await bq(`SELECT * FROM \`${DS}.${table}\` LIMIT @limit`, { limit });
  return rows;
}

function sendJson(res, obj, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
};

function serveStatic(pathname, res) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  try {
    if (u.pathname === '/api/kpis') return sendJson(res, await handleKpis());
    if (u.pathname === '/api/trend') return sendJson(res, await handleTrend(Number(u.searchParams.get('days')) || 14));
    if (u.pathname === '/api/top-events')
      return sendJson(res, await handleTopEvents(u.searchParams.get('scope') || 'today', Number(u.searchParams.get('limit')) || 10));
    if (u.pathname === '/api/breakdown')
      return sendJson(
        res,
        await handleBreakdown(u.searchParams.get('dim'), u.searchParams.get('scope') || 'today', Number(u.searchParams.get('limit')) || 8)
      );
    if (u.pathname === '/api/dates') return sendJson(res, await handleDates());
    if (u.pathname === '/api/live') {
      const limit = Number(u.searchParams.get('limit')) || 100;
      const platform = u.searchParams.get('platform') || 'all';
      const beforeParam = u.searchParams.get('before');
      const before = beforeParam ? Number(beforeParam) : null;
      const date = u.searchParams.get('date') || null;
      const user = u.searchParams.get('user') || null;
      return sendJson(res, await handleLive(limit, platform, before, date, user));
    }
    if (u.pathname === '/api/db/tables') return sendJson(res, await handleDbTables());
    if (u.pathname === '/api/db/schema') return sendJson(res, await handleDbSchema(u.searchParams.get('table')));
    if (u.pathname === '/api/db/rows')
      return sendJson(res, await handleDbRows(u.searchParams.get('table'), Math.min(Number(u.searchParams.get('limit')) || 25, 200)));
    return serveStatic(u.pathname, res);
  } catch (e) {
    console.error(e);
    sendJson(res, { error: e.message }, 500);
  }
});

server.listen(PORT, () => {
  console.log(`Dashboard running at http://localhost:${PORT}`);
});
