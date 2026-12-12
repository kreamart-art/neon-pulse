// Neon Pulse server: static site, weekly highscores (SQLite) and live rooms (WebSocket).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT) || 3000;
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.join(ROOT, 'site');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');

// ---------------------------------------------------------------------------
// Static files: loaded once into memory (the site is small), with gzip + ETag.
// ---------------------------------------------------------------------------
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
};
const COMPRESS = new Set(['.html', '.js', '.css', '.json', '.webmanifest', '.svg', '.otf']);
const LONG_CACHE = new Set(['.png', '.webp', '.woff2', '.otf', '.mp3']);

const files = new Map();
function loadDir(dir, base = '') {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    const rel = `${base}/${ent.name}`;
    if (ent.isDirectory()) { loadDir(full, rel); continue; }
    const ext = path.extname(ent.name).toLowerCase();
    if (!TYPES[ext]) continue;
    const buf = fs.readFileSync(full);
    files.set(rel, {
      buf,
      gz: COMPRESS.has(ext) ? zlib.gzipSync(buf, { level: 9 }) : null,
      type: TYPES[ext],
      etag: `"${crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 16)}"`,
      cache: LONG_CACHE.has(ext) ? 'public, max-age=604800' : 'no-cache',
    });
  }
}
loadDir(SITE);

function serveStatic(req, res, pathname) {
  let f = files.get(pathname === '/' ? '/index.html' : pathname);
  if (!f && !path.extname(pathname)) f = files.get('/index.html');
  if (!f) return send(res, 404, { error: 'not found' });
  const headers = {
    'Content-Type': f.type,
    'Cache-Control': f.cache,
    ETag: f.etag,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    Vary: 'Accept-Encoding',
  };
  if (req.headers['if-none-match'] === f.etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  const gzip = f.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (gzip) headers['Content-Encoding'] = 'gzip';
  const body = gzip ? f.gz : f.buf;
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJson(req, limit = 2048) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  return (typeof fwd === 'string' && fwd.split(',')[0].trim()) || req.socket.remoteAddress || '?';
}

// Simple per-IP limiter for the HTTP API.
const hits = new Map();
function limited(ip, max) {
  const now = Date.now();
  let h = hits.get(ip);
  if (!h || now - h.t > 60_000) { h = { n: 0, t: now }; hits.set(ip, h); }
  return ++h.n > max;
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------
function cleanName(s) {
  const n = String(s ?? '')
    .normalize('NFC')
    .replace(/[^\p{L}\p{N} _.\-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 14);
  return n.length >= 2 ? n : null;
}
const validPlayer = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(s);
const toInt = (v, max) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 0 && n <= max ? n : null;
};

// ---------------------------------------------------------------------------
// Weeks: Monday 00:00 Europe/Amsterdam, ISO week numbers.
// ---------------------------------------------------------------------------
const DAY = 86_400_000;
const amsFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Amsterdam',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
function amsParts(ms) {
  const p = {};
  for (const x of amsFmt.formatToParts(new Date(ms))) p[x.type] = Number(x.value);
  return p;
}
function amsOffset(ms) {
  const p = amsParts(ms);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}
function weekInfo(now = Date.now()) {
  const p = amsParts(now);
  const day = Date.UTC(p.year, p.month - 1, p.day);
  const dow = (new Date(day).getUTCDay() + 6) % 7;
  const monday = day - dow * DAY;
  const isoYear = new Date(monday + 3 * DAY).getUTCFullYear();
  const jan4 = Date.UTC(isoYear, 0, 4);
  const week1 = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY;
  const week = 1 + Math.round((monday - week1) / (7 * DAY));
  const nextMonday = monday + 7 * DAY;
  const resetsAt = nextMonday - amsOffset(nextMonday - amsOffset(now));
  return { key: `${isoYear}-W${String(week).padStart(2, '0')}`, resetsAt };
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'neon-pulse.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS weekly_best (
    week   TEXT    NOT NULL,
    player TEXT    NOT NULL,
    name   TEXT    NOT NULL,
    score  INTEGER NOT NULL,
    at     INTEGER NOT NULL,
    PRIMARY KEY (week, player)
  );
  CREATE INDEX IF NOT EXISTS weekly_rank ON weekly_best (week, score DESC, at ASC);
`);
const q = {
  top: db.prepare('SELECT player, name, score FROM weekly_best WHERE week = ? ORDER BY score DESC, at ASC LIMIT ?'),
  count: db.prepare('SELECT COUNT(*) AS n FROM weekly_best WHERE week = ?'),
  mine: db.prepare('SELECT score, at FROM weekly_best WHERE week = ? AND player = ?'),
  rank: db.prepare('SELECT COUNT(*) + 1 AS r FROM weekly_best WHERE week = ? AND (score > ? OR (score = ? AND at < ?))'),
  upsert: db.prepare(`
    INSERT INTO weekly_best (week, player, name, score, at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (week, player) DO UPDATE SET score = excluded.score, name = excluded.name, at = excluded.at
    WHERE excluded.score > weekly_best.score`),
  rename: db.prepare('UPDATE weekly_best SET name = ? WHERE week = ? AND player = ?'),
};

function board(player) {
  const { key, resetsAt } = weekInfo();
  const last = weekInfo(Date.now() - 7 * DAY).key;
  const top = q.top.all(key, 10).map((r) => ({ name: r.name, score: r.score, me: r.player === player }));
  const champ = q.top.all(last, 1)[0];
  let me = null;
  if (validPlayer(player)) {
    const m = q.mine.get(key, player);
    if (m) me = { score: m.score, rank: q.rank.get(key, m.score, m.score, m.at).r };
  }
  return {
    week: key,
    resetsAt,
    now: Date.now(),
    players: q.count.get(key).n,
    top,
    me,
    lastWeek: champ ? { name: champ.name, score: champ.score } : null,
  };
}

// Run tokens: a score only counts for a run the server saw start.
const runs = new Map();
function newRun() {
  const id = crypto.randomBytes(12).toString('base64url');
  runs.set(id, Date.now());
  if (runs.size > 20_000) runs.delete(runs.keys().next().value);
  return id;
}

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------
async function api(req, res, url) {
  const ip = clientIp(req);
  const p = url.pathname;

  if (p === '/api/health') return send(res, 200, { ok: true, rooms: rooms.size });

  if (p === '/api/board' && req.method === 'GET') {
    if (limited(ip, 240)) return send(res, 429, { error: 'slow down' });
    return send(res, 200, board(url.searchParams.get('player')));
  }

  if (req.method !== 'POST') return send(res, 405, { error: 'method' });
  if (limited(ip, 90)) return send(res, 429, { error: 'slow down' });

  let body;
  try { body = await readJson(req); } catch { return send(res, 400, { error: 'bad body' }); }

  if (p === '/api/run') return send(res, 200, { run: newRun() });

  if (p === '/api/score') {
    const started = runs.get(body.run);
    if (!started) return send(res, 400, { error: 'run' });
    runs.delete(body.run);
    const name = cleanName(body.name);
    const score = toInt(body.score, 1_000_000);
    const gates = toInt(body.gates, 100_000);
    if (!validPlayer(body.player) || !name || score === null || gates === null) {
      return send(res, 400, { error: 'invalid' });
    }
    // Plausibility: at most ~2.6 gates per second, and every gate is worth at most combo + 1.
    const seconds = (Date.now() - started) / 1000;
    if (gates > seconds * 2.8 + 3 || score > ((gates + 1) * (gates + 4)) / 2) {
      return send(res, 400, { error: 'implausible' });
    }
    const { key } = weekInfo();
    const before = q.mine.get(key, body.player);
    q.upsert.run(key, body.player, name, score, Date.now());
    if (before && before.score >= score) q.rename.run(name, key, body.player);
    return send(res, 200, { ...board(body.player), improved: !before || score > before.score });
  }

  if (p === '/api/name') {
    const name = cleanName(body.name);
    if (!validPlayer(body.player) || !name) return send(res, 400, { error: 'invalid' });
    q.rename.run(name, weekInfo().key, body.player);
    renameInRooms(body.player, name);
    return send(res, 200, { ok: true, name });
  }

  return send(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) {
    api(req, res, url).catch((e) => {
      console.error(e);
      if (!res.headersSent) send(res, 500, { error: 'server' });
    });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method' });
  serveStatic(req, res, url.pathname);
});

// ---------------------------------------------------------------------------
// Rooms (live 1v1 / 2v2)
// ---------------------------------------------------------------------------
const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_PLAYERS = 4;
const TEAM_SIZE = 2;

function newCode() {
  for (let tries = 0; tries < 50; tries++) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}

function publicRoom(room) {
  return {
    code: room.code,
    host: room.host,
    phase: room.phase,
    round: room.round,
    seed: room.seed,
    startAt: room.startAt,
    wins: room.wins,
    result: room.result,
    players: [...room.players.values()].map((p) => ({
      id: p.id, name: p.name, team: p.team, connected: p.connected,
      inRound: p.inRound, alive: p.alive, score: p.score,
    })),
  };
}

function sendWs(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}
function broadcast(room, msg, exceptId) {
  const data = JSON.stringify(msg);
  for (const p of room.players.values()) {
    if (p.id !== exceptId && p.ws && p.ws.readyState === 1) p.ws.send(data);
  }
}
const syncRoom = (room) => broadcast(room, { t: 'room', room: publicRoom(room) });

function teamCounts(room, onlyConnected = false) {
  const c = [0, 0];
  for (const p of room.players.values()) if (!onlyConnected || p.connected) c[p.team]++;
  return c;
}

function firstConnected(room, exceptId) {
  for (const p of room.players.values()) if (p.connected && p.id !== exceptId) return p.id;
  return null;
}

function joinRoom(ws, code) {
  const room = rooms.get(String(code || '').toUpperCase());
  if (!room) return sendWs(ws, { t: 'error', code: 'notfound' });
  if (ws.room && ws.room !== room.code) leaveRoom(ws);
  let p = room.players.get(ws.pid);
  if (!p) {
    if (room.phase !== 'lobby') return sendWs(ws, { t: 'error', code: 'busy' });
    if (room.players.size >= MAX_PLAYERS) return sendWs(ws, { t: 'error', code: 'full' });
    const c = teamCounts(room);
    p = { id: ws.pid, name: ws.name, team: c[0] <= c[1] ? 0 : 1, inRound: false, alive: false, score: 0 };
    room.players.set(p.id, p);
  }
  p.ws = ws;
  p.connected = true;
  p.name = ws.name;
  p.lastSeen = Date.now();
  ws.room = room.code;
  room.emptySince = null;
  if (!room.players.get(room.host)?.connected) room.hostGoneSince = room.hostGoneSince || Date.now();
  syncRoom(room);
}

function leaveRoom(ws) {
  const room = rooms.get(ws.room);
  ws.room = null;
  if (!room) return;
  const p = room.players.get(ws.pid);
  if (!p) return;
  if (room.phase === 'lobby') {
    room.players.delete(p.id);
  } else {
    p.left = true;
    p.connected = false;
    p.ws = null;
    if (p.alive) p.alive = false;
  }
  if (room.host === p.id) room.host = firstConnected(room, p.id) || room.host;
  checkRoundEnd(room);
  if (![...room.players.values()].some((x) => x.connected)) room.emptySince = Date.now();
  syncRoom(room);
}

function startRound(room) {
  for (const p of [...room.players.values()]) if (!p.connected) room.players.delete(p.id);
  const c = teamCounts(room, true);
  if (c[0] < 1 || c[1] < 1) return false;
  room.round += 1;
  room.seed = crypto.randomInt(1, 2 ** 31 - 1);
  room.startAt = Date.now() + 3600;
  room.phase = 'playing';
  room.result = null;
  for (const p of room.players.values()) {
    p.inRound = true;
    p.alive = true;
    p.score = 0;
  }
  syncRoom(room);
  return true;
}

function checkRoundEnd(room) {
  if (room.phase !== 'playing') return;
  for (const p of room.players.values()) if (p.inRound && p.alive) return;
  finishRound(room);
}

function finishRound(room) {
  const totals = [0, 0];
  const scores = [];
  for (const p of room.players.values()) {
    if (!p.inRound) continue;
    p.alive = false;
    totals[p.team] += p.score;
    scores.push({ id: p.id, name: p.name, team: p.team, score: p.score });
  }
  const winner = totals[0] > totals[1] ? 0 : totals[1] > totals[0] ? 1 : -1;
  if (winner >= 0) room.wins[winner] += 1;
  room.result = { totals, winner, scores };
  room.phase = 'result';
}

function renameInRooms(playerId, name) {
  for (const room of rooms.values()) {
    const p = room.players.get(playerId);
    if (p) { p.name = name; syncRoom(room); }
  }
}

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.pid = null;
  ws.name = 'Speler';
  ws.room = null;
  ws.budget = { n: 0, t: Date.now() };
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    const now = Date.now();
    if (now - ws.budget.t > 1000) ws.budget = { n: 0, t: now };
    if (++ws.budget.n > 80) return;

    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    if (!m || typeof m.t !== 'string') return;

    if (m.t === 'ping') return sendWs(ws, { t: 'pong', c: m.c, s: Date.now() });

    if (m.t === 'hello') {
      if (!validPlayer(m.player)) return sendWs(ws, { t: 'error', code: 'player' });
      ws.pid = m.player;
      ws.name = cleanName(m.name) || 'Speler';
      return sendWs(ws, { t: 'hello', you: ws.pid, now: Date.now() });
    }
    if (!ws.pid) return;

    if (m.t === 'create') {
      if (ws.room) leaveRoom(ws);
      const code = newCode();
      if (!code) return sendWs(ws, { t: 'error', code: 'server' });
      rooms.set(code, {
        code, host: ws.pid, phase: 'lobby', round: 0, seed: 0, startAt: 0,
        wins: [0, 0], result: null, players: new Map(), emptySince: null, hostGoneSince: null,
      });
      return joinRoom(ws, code);
    }
    if (m.t === 'join') return joinRoom(ws, m.code);
    if (m.t === 'leave') { leaveRoom(ws); return sendWs(ws, { t: 'left' }); }
    if (m.t === 'name') {
      const n = cleanName(m.name);
      if (n) { ws.name = n; renameInRooms(ws.pid, n); }
      return;
    }

    const room = rooms.get(ws.room);
    if (!room) return;
    const p = room.players.get(ws.pid);
    if (!p) return;

    switch (m.t) {
      case 'team': {
        const team = m.team === 1 ? 1 : 0;
        if (room.phase !== 'lobby' || p.team === team) return;
        if (teamCounts(room)[team] >= TEAM_SIZE) return;
        p.team = team;
        return syncRoom(room);
      }
      case 'start':
        if (room.host !== p.id || room.phase !== 'lobby') return;
        if (!startRound(room)) sendWs(ws, { t: 'error', code: 'teams' });
        return;
      case 'pos': {
        if (room.phase !== 'playing' || !p.alive) return;
        const s = toInt(m.s, 1_000_000);
        if (s !== null) p.score = s;
        const y = Number(m.y);
        return broadcast(room, {
          t: 'pos', id: p.id, y: Number.isFinite(y) ? Math.round(y * 1000) / 1000 : 0.5,
          s: p.score, f: toInt(m.f, 10_000_000) ?? 0,
        }, p.id);
      }
      case 'crash': {
        if (room.phase !== 'playing' || !p.alive) return;
        const s = toInt(m.score, 1_000_000);
        if (s !== null) p.score = s;
        p.alive = false;
        checkRoundEnd(room);
        return syncRoom(room);
      }
      case 'again':
        if (room.host !== p.id || room.phase !== 'result') return;
        for (const x of [...room.players.values()]) {
          if (x.left || !x.connected) room.players.delete(x.id);
          else { x.inRound = false; x.alive = false; x.score = 0; }
        }
        room.phase = 'lobby';
        room.result = null;
        return syncRoom(room);
      case 'kick': {
        if (room.host !== p.id || room.phase !== 'lobby' || m.id === p.id) return;
        const k = room.players.get(m.id);
        if (!k) return;
        room.players.delete(k.id);
        if (k.ws) { k.ws.room = null; sendWs(k.ws, { t: 'kicked' }); }
        return syncRoom(room);
      }
    }
  });

  ws.on('close', () => {
    const room = rooms.get(ws.room);
    if (!room) return;
    const p = room.players.get(ws.pid);
    if (!p || p.ws !== ws) return; // replaced by a newer connection
    p.connected = false;
    p.ws = null;
    p.lastSeen = Date.now();
    if (room.phase === 'playing' && p.alive) {
      p.alive = false;
      checkRoundEnd(room);
    }
    if (room.host === p.id) room.hostGoneSince = Date.now();
    if (![...room.players.values()].some((x) => x.connected)) room.emptySince = Date.now();
    syncRoom(room);
  });
});

// Heartbeat: drop half-open sockets.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* closing */ }
  }
}, 20_000).unref();

// Housekeeping: host hand-over, stale players, empty rooms, endless rounds.
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    let changed = false;
    const host = room.players.get(room.host);
    if (!host || !host.connected) {
      room.hostGoneSince = room.hostGoneSince || now;
      if (now - room.hostGoneSince > 15_000) {
        const next = firstConnected(room);
        if (next && next !== room.host) { room.host = next; changed = true; }
      }
    } else {
      room.hostGoneSince = null;
    }
    if (room.phase === 'lobby') {
      for (const p of [...room.players.values()]) {
        if (!p.connected && now - (p.lastSeen || 0) > 90_000) { room.players.delete(p.id); changed = true; }
      }
    }
    if (room.phase === 'playing' && now - room.startAt > 20 * 60_000) {
      finishRound(room);
      changed = true;
    }
    if (room.emptySince && now - room.emptySince > 10 * 60_000) { rooms.delete(code); continue; }
    if (room.players.size === 0) { rooms.delete(code); continue; }
    if (changed) syncRoom(room);
  }
  for (const [k, h] of hits) if (now - h.t > 60_000) hits.delete(k);
  for (const [k, t] of runs) if (now - t > 3 * 3_600_000) runs.delete(k);
}, 5_000).unref();

server.listen(PORT, () => {
  console.log(`Neon Pulse on :${PORT} (data in ${DATA_DIR}, ${files.size} files)`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try { db.close(); } catch { /* already closed */ }
    process.exit(0);
  });
}
