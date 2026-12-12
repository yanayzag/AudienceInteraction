// Audience voting server: serves the phone voting page and the stats dashboard,
// stores votes per room, and pushes new votes to dashboards over Server-Sent Events.
const http = require('http');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'votes.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

// rooms: { [room]: [{ t, voter, v }] }  v = 1 (good) | -1 (bad)
let rooms = {};
try { rooms = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { rooms = {}; }

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFile(DATA_FILE, JSON.stringify(rooms), () => {});
  }, 500);
}

const clients = new Map(); // room -> Set(res)
function broadcast(room, event, data) {
  const set = clients.get(room);
  if (!set) return;
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of set) res.write(msg);
}

const cleanRoom = (r) => String(r || 'main').replace(/[^\w-]/g, '').slice(0, 40) || 'main';
const lastVoteAt = new Map(); // voter -> ms, simple anti-spam

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e4) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); } });
  });
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
const ROUTES = { '/': 'vote.html', '/vote': 'vote.html', '/dashboard': 'dashboard.html' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  const room = cleanRoom(url.searchParams.get('room'));

  if (p === '/api/vote' && req.method === 'POST') {
    const b = await readBody(req);
    const voter = String(b.voter || '').slice(0, 64);
    const v = b.value === 'good' ? 1 : b.value === 'bad' ? -1 : 0;
    if (!voter || !v) return json(res, 400, { error: 'bad vote' });
    const now = Date.now();
    if (now - (lastVoteAt.get(voter) || 0) < 400) return json(res, 429, { error: 'too fast' });
    lastVoteAt.set(voter, now);
    const r = cleanRoom(b.room);
    const vote = { t: now, voter, v };
    (rooms[r] ||= []).push(vote);
    save();
    broadcast(r, 'vote', vote);
    return json(res, 200, { ok: true });
  }

  if (p === '/api/votes') return json(res, 200, { room, votes: rooms[room] || [] });

  if (p === '/api/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(`event: init\ndata: ${JSON.stringify(rooms[room] || [])}\n\n`);
    if (!clients.has(room)) clients.set(room, new Set());
    clients.get(room).add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(ping); clients.get(room).delete(res); });
    return;
  }

  if (p === '/api/reset' && req.method === 'POST') {
    const b = await readBody(req);
    if (ADMIN_KEY && b.key !== ADMIN_KEY) return json(res, 403, { error: 'wrong key' });
    const r = cleanRoom(b.room);
    rooms[r] = [];
    save();
    broadcast(r, 'init', []);
    return json(res, 200, { ok: true });
  }

  if (p === '/api/qr.svg') {
    const target = url.searchParams.get('url') || `${url.protocol}//${req.headers.host}/?room=${room}`;
    const svg = await QRCode.toString(target, { type: 'svg', margin: 1, color: { dark: '#1C1A4A', light: '#FFFFFF' } });
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
    return res.end(svg);
  }

  const file = ROUTES[p] || p.slice(1);
  const full = path.join(PUBLIC_DIR, path.normalize(file));
  if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    // No X-Frame-Options so the dashboard can be embedded in presentations.
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
});

server.listen(PORT, () => {
  console.log(`Voting page:  http://localhost:${PORT}/`);
  console.log(`Dashboard:    http://localhost:${PORT}/dashboard`);
});
