// PadCoding terminal server
// Runs Claude Code (or a shell) inside pseudo-terminals and streams them over
// WebSocket to the PadCoding tablet app or any browser.
//
// Sessions keep running when the tablet disconnects; reconnecting re-attaches
// and replays the recent output.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import pty from 'node-pty';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';

// ---------- config ----------
function argValue(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const PORT = Number(argValue('port') ?? process.env.PADCODING_PORT ?? 7681);
const HOST = argValue('host') ?? process.env.PADCODING_HOST ?? '0.0.0.0';
const MAX_BUFFER = 512 * 1024; // replay buffer per session (characters)
const CONFIG_DIR = path.join(os.homedir(), '.padcoding');

function loadToken() {
  if (process.env.PADCODING_TOKEN) return process.env.PADCODING_TOKEN;
  const file = path.join(CONFIG_DIR, 'token');
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (t) return t;
  } catch {}
  const t = crypto.randomBytes(18).toString('base64url');
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(file, t + '\n', { mode: 0o600 });
  return t;
}
const TOKEN = loadToken();

function tokenOk(t) {
  if (typeof t !== 'string') return false;
  const a = Buffer.from(t);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function isAuthed(req, url) {
  return (
    tokenOk(parseCookies(req).pc_token) ||
    tokenOk(req.headers['x-padcoding-token']) ||
    tokenOk(url.searchParams.get('token'))
  );
}

// ---------- sessions ----------
const sessions = new Map();

function commandFor(kind) {
  if (IS_WIN) {
    const shell = process.env.PADCODING_SHELL || 'powershell.exe';
    if (kind === 'shell') return [shell, ['-NoLogo']];
    const cmd = kind === 'claude-continue' ? 'claude --continue' : 'claude';
    return [shell, ['-NoLogo', '-NoExit', '-Command', cmd]];
  }
  const shell = process.env.PADCODING_SHELL || process.env.SHELL || 'bash';
  if (kind === 'shell') return [shell, ['-l']];
  const cmd = kind === 'claude-continue' ? 'claude --continue' : 'claude';
  // When Claude Code exits, drop to a shell instead of closing the session.
  return [shell, ['-lc', `${cmd}; exec ${shell} -l`]];
}

function createSession({ cwd, kind = 'claude', cols = 100, rows = 30 }) {
  if (!['claude', 'claude-continue', 'shell'].includes(kind)) throw new Error('알 수 없는 실행 종류');
  cwd = path.resolve(cwd || os.homedir());
  if (!fs.statSync(cwd).isDirectory()) throw new Error('폴더가 아닙니다');

  const [file, args] = commandFor(kind);
  const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  if (!IS_WIN && !env.LANG) env.LANG = 'C.UTF-8';
  delete env.PADCODING_TOKEN;
  // If this server was itself started from inside Claude Code, don't let the
  // new sessions think they are its children.
  for (const k of [
    'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID',
    'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_CHILD_NOTES_DIR',
    'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH',
  ]) delete env[k];

  const p = pty.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd, env });
  const s = {
    id: crypto.randomBytes(6).toString('hex'),
    name: path.basename(cwd) || cwd,
    cwd,
    kind,
    pty: p,
    chunks: [],
    size: 0,
    clients: new Set(),
    createdAt: Date.now(),
    lastActivity: Date.now(),
    exited: false,
    exitCode: null,
  };

  p.onData((data) => {
    s.lastActivity = Date.now();
    s.chunks.push(data);
    s.size += data.length;
    while (s.size > MAX_BUFFER && s.chunks.length > 1) s.size -= s.chunks.shift().length;
    const msg = JSON.stringify({ t: 'o', d: data });
    for (const ws of s.clients) if (ws.readyState === 1) ws.send(msg);
  });
  p.onExit(({ exitCode }) => {
    s.exited = true;
    s.exitCode = exitCode;
    const msg = JSON.stringify({ t: 'x', code: exitCode });
    for (const ws of s.clients) if (ws.readyState === 1) ws.send(msg);
  });

  sessions.set(s.id, s);
  return s;
}

function sessionInfo(s) {
  return {
    id: s.id,
    name: s.name,
    cwd: s.cwd,
    kind: s.kind,
    createdAt: s.createdAt,
    lastActivity: s.lastActivity,
    exited: s.exited,
    exitCode: s.exitCode,
    clients: s.clients.size,
  };
}

function killSession(s) {
  try { s.pty.kill(); } catch {}
  for (const ws of s.clients) try { ws.close(4000, 'session closed'); } catch {}
  sessions.delete(s.id);
}

// ---------- folders ----------
function listRoots() {
  if (!IS_WIN) return ['/'];
  const roots = [];
  for (let c = 65; c <= 90; c++) {
    const d = String.fromCharCode(c) + ':\\';
    try { fs.accessSync(d); roots.push(d); } catch {}
  }
  return roots;
}

function listDirs(p) {
  const dir = path.resolve(p || os.homedir());
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const dirs = entries
    .filter((e) => {
      if (e.isDirectory()) return true;
      if (!e.isSymbolicLink()) return false;
      try { return fs.statSync(path.join(dir, e.name)).isDirectory(); } catch { return false; }
    })
    .map((e) => e.name)
    .filter((n) => !['$RECYCLE.BIN', 'System Volume Information'].includes(n))
    .sort((a, b) => (a.startsWith('.') - b.startsWith('.')) || a.localeCompare(b, undefined, { sensitivity: 'base' }));
  const parent = path.dirname(dir);
  return {
    path: dir,
    parent: parent !== dir ? parent : null,
    home: os.homedir(),
    sep: path.sep,
    roots: listRoots(),
    dirs,
  };
}

// ---------- http ----------
const STATIC = {
  '/': [path.join(__dirname, 'public', 'index.html'), 'text/html; charset=utf-8'],
  '/app.js': [path.join(__dirname, 'public', 'app.js'), 'text/javascript; charset=utf-8'],
  '/style.css': [path.join(__dirname, 'public', 'style.css'), 'text/css; charset=utf-8'],
  '/vendor/xterm.js': [path.join(__dirname, 'node_modules/@xterm/xterm/lib/xterm.js'), 'text/javascript; charset=utf-8'],
  '/vendor/xterm.css': [path.join(__dirname, 'node_modules/@xterm/xterm/css/xterm.css'), 'text/css; charset=utf-8'],
  '/vendor/addon-fit.js': [path.join(__dirname, 'node_modules/@xterm/addon-fit/lib/addon-fit.js'), 'text/javascript; charset=utf-8'],
  '/vendor/addon-web-links.js': [path.join(__dirname, 'node_modules/@xterm/addon-web-links/lib/addon-web-links.js'), 'text/javascript; charset=utf-8'],
};

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e5) reject(new Error('too large'));
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (!isAuthed(req, url)) {
      if (url.pathname === '/') {
        return send(res, 401, LOGIN_PAGE, 'text/html; charset=utf-8');
      }
      return send(res, 401, { error: '인증이 필요합니다' });
    }

    // A token in the URL becomes a cookie, then the URL is cleaned.
    if (url.searchParams.has('token') && req.method === 'GET' && url.pathname === '/') {
      res.writeHead(302, {
        'Set-Cookie': `pc_token=${encodeURIComponent(TOKEN)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`,
        Location: '/',
      });
      return res.end();
    }

    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      return send(res, 200, fs.readFileSync(file), type);
    }

    if (url.pathname === '/api/info' && req.method === 'GET') {
      return send(res, 200, { hostname: os.hostname(), platform: process.platform, home: os.homedir() });
    }

    if (url.pathname === '/api/dirs' && req.method === 'GET') {
      try {
        return send(res, 200, listDirs(url.searchParams.get('path')));
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
    }

    if (url.pathname === '/api/sessions' && req.method === 'GET') {
      const list = [...sessions.values()].map(sessionInfo).sort((a, b) => b.lastActivity - a.lastActivity);
      return send(res, 200, list);
    }

    if (url.pathname === '/api/sessions' && req.method === 'POST') {
      try {
        const body = await readJson(req);
        return send(res, 200, sessionInfo(createSession(body)));
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
    }

    const m = url.pathname.match(/^\/api\/sessions\/([0-9a-f]+)$/);
    if (m && req.method === 'DELETE') {
      const s = sessions.get(m[1]);
      if (!s) return send(res, 404, { error: '세션이 없습니다' });
      killSession(s);
      return send(res, 200, { ok: true });
    }

    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: String(e.message || e) });
  }
});

// ---------- websocket ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  const origin = req.headers.origin;
  // Block other websites from driving the terminal through the browser.
  const sameOrigin = !origin || origin === 'null' || new URL(origin).host === req.headers.host;
  const s = sessions.get(url.searchParams.get('session'));
  if (url.pathname !== '/ws' || !isAuthed(req, url) || !sameOrigin || !s) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => attach(ws, s));
});

function attach(ws, s) {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  s.clients.add(ws);

  ws.send(JSON.stringify({ t: 'o', d: s.chunks.join('') }));
  if (s.exited) ws.send(JSON.stringify({ t: 'x', code: s.exitCode }));

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (s.exited) return;
    if (msg.t === 'i' && typeof msg.d === 'string') {
      s.pty.write(msg.d);
    } else if (msg.t === 'r') {
      const cols = Math.max(10, Math.min(500, msg.c | 0));
      const rows = Math.max(5, Math.min(200, msg.r | 0));
      try { s.pty.resize(cols, rows); } catch {}
    }
  });
  ws.on('close', () => s.clients.delete(ws));
}

// Drop dead connections (tablet went to sleep, Wi-Fi switched...).
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

const LOGIN_PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PadCoding</title><body style="font-family:sans-serif;background:#111;color:#eee;display:grid;place-items:center;height:100vh;margin:0">
<form method="get" action="/" style="display:grid;gap:12px;width:min(360px,90vw)">
<h2 style="margin:0">PadCoding</h2><label>접속 토큰</label>
<input name="token" autofocus style="padding:12px;font-size:16px;border-radius:8px;border:1px solid #444;background:#222;color:#eee">
<button style="padding:12px;font-size:16px;border-radius:8px;border:0;background:#d97757;color:#fff">접속</button>
<small style="color:#999">토큰은 PC 서버 창이나 ~/.padcoding/token 파일에 있습니다.</small></form></body>`;

// ---------- start ----------
server.listen(PORT, HOST, () => {
  const addrs = [];
  if (HOST === '0.0.0.0' || HOST === '::') {
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      for (const a of list || []) {
        if (a.family === 'IPv4' && !a.internal) addrs.push([name, a.address]);
      }
    }
  } else {
    addrs.push(['', HOST]);
  }
  console.log('\nPadCoding 서버가 실행 중입니다.\n');
  console.log(`토큰: ${TOKEN}\n`);
  console.log('태블릿 앱에 아래 주소 중 하나를 붙여 넣으세요:');
  for (const [name, ip] of addrs) {
    const hint = ip.startsWith('100.') ? '  (Tailscale: 외부에서 접속)' : name ? `  (${name})` : '';
    console.log(`  http://${ip}:${PORT}/?token=${TOKEN}${hint}`);
  }
  console.log('\n종료하려면 Ctrl+C를 누르세요.\n');
});

function shutdown() {
  for (const s of sessions.values()) try { s.pty.kill(); } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
