// PadCoding server core: terminal sessions (node-pty), the web UI, login, and the
// WebSocket / Server-Sent-Events streams. Used by the CLI (server.js) and the
// Windows tray app (desktop/).

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';
import pty from 'node-pty';
import { Auth } from './auth.js';
import { Tunnel } from './tunnel.js';
import { otpauthUri } from './totp.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const IS_WIN = process.platform === 'win32';
const MAX_BUFFER = 512 * 1024; // replay buffer per session (characters)

// Claude Code is "working" while its spinner keeps redrawing. When output stops
// for IDLE_AFTER after at least BUSY_MIN of work, it finished or wants input.
const IDLE_AFTER = 4000;
const BUSY_MIN = 8000;

const STRIP_ENV = [
  'PADCODING_TOKEN', 'PADCODING_TUNNEL_TOKEN',
  // If the server itself runs inside Claude Code, new sessions must not think they are its children.
  'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH',
];

// No framing by other sites (clickjacking), and never leak the URL (it may hold the token).
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

const STATIC = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['public/app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['public/style.css', 'text/css; charset=utf-8'],
  '/vendor/xterm.js': ['node_modules/@xterm/xterm/lib/xterm.js', 'text/javascript; charset=utf-8'],
  '/vendor/xterm.css': ['node_modules/@xterm/xterm/css/xterm.css', 'text/css; charset=utf-8'],
  '/vendor/addon-fit.js': ['node_modules/@xterm/addon-fit/lib/addon-fit.js', 'text/javascript; charset=utf-8'],
  '/vendor/addon-web-links.js': ['node_modules/@xterm/addon-web-links/lib/addon-web-links.js', 'text/javascript; charset=utf-8'],
};

// ---------- small helpers ----------
const isLoopback = (a = '') => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';

/** Came in through cloudflared (the internet), not from the home network. */
function isExternal(req) {
  return isLoopback(req.socket.remoteAddress) && typeof req.headers['cf-connecting-ip'] === 'string';
}

function clientIp(req) {
  return isExternal(req) ? req.headers['cf-connecting-ip'] : req.socket.remoteAddress || '';
}

function isHttps(req) {
  if (!isLoopback(req.socket.remoteAddress)) return false;
  return req.headers['x-forwarded-proto'] === 'https' || /https/.test(String(req.headers['cf-visitor'] || ''));
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch {}
  }
  return out;
}

function deviceName(ua = '') {
  const os_ = /Android/.test(ua) ? 'Android' : /iPad|iPhone/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows'
    : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '알 수 없는 기기';
  if (/PadCoding/.test(ua) || (/Android/.test(ua) && /\bwv\b/.test(ua))) return `${os_} PadCoding 앱`;
  const browser = /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Edg\//.test(ua) ? 'Edge'
    : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '브라우저';
  return `${os_} ${browser}`;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req, limit = 1e5) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > limit) { reject(new Error('too large')); req.destroy(); }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function loginPage({ error = '', needOtp = false, token = '' } = {}) {
  const field = 'padding:12px;font-size:16px;border-radius:8px;border:1px solid #444;background:#222;color:#eee';
  return `<!doctype html><html lang="ko"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>PadCoding 로그인</title>
<body style="font-family:system-ui,sans-serif;background:#16161a;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0">
<form method="post" action="/login" autocomplete="off" style="display:grid;gap:12px;width:min(380px,90vw)">
<h2 style="margin:0">PadCoding</h2>
${error ? `<div style="background:#4a1f1f;color:#ffb4b4;padding:10px 12px;border-radius:8px">${esc(error)}</div>` : ''}
${token
    ? `<input type="hidden" name="token" value="${esc(token)}">`
    : `<label for="token">접속 토큰</label><input id="token" name="token" ${needOtp ? '' : 'autofocus'} style="${field}">`}
${needOtp
    ? `<label for="otp">인증 앱의 6자리 코드</label>
<input id="otp" name="otp" inputmode="numeric" pattern="[0-9 ]*" maxlength="7" autofocus autocomplete="one-time-code" style="${field};letter-spacing:4px;font-size:22px">
<small style="color:#999">인터넷으로 접속할 때는 2단계 인증이 필요합니다. PC의 PadCoding에서 인증 앱을 설정하세요.</small>`
    : ''}
<button style="padding:12px;font-size:16px;border-radius:8px;border:0;background:#d97757;color:#fff">접속</button>
${token ? '' : '<small style="color:#999">토큰은 PC의 PadCoding 창(또는 ~/.padcoding/token)에 있습니다.</small>'}
</form></body></html>`;
}

// ---------- server ----------
export function createPadServer({
  port = 7681,
  host = '0.0.0.0',
  configDir = path.join(os.homedir(), '.padcoding'),
  envToken = '',
  shell = '',
  tunnel: tunnelOpts = {},
} = {}) {
  const events = new EventEmitter();
  const auth = new Auth(configDir, { envToken });
  const tunnel = new Tunnel({ port, pidFile: path.join(configDir, 'tunnel.pid'), ...tunnelOpts });
  const sessions = new Map();
  const eventClients = new Set(); // SSE responses
  let httpServer = null;
  let wss = null;
  const timers = [];

  auth.on('device', (e) => events.emit('device', e));
  auth.on('blocked', (e) => events.emit('blocked', e));
  auth.on('change', () => events.emit('change'));
  tunnel.on('state', (s) => events.emit('tunnel', { state: s, url: tunnel.url }));
  tunnel.on('url', (u) => {
    if (u) try { fs.writeFileSync(path.join(configDir, 'public-url'), u + '\n'); } catch {}
    events.emit('tunnel', { state: tunnel.state, url: u });
  });
  tunnel.on('log', (line) => events.emit('log', `[터널] ${line}`));

  // ---------- terminal sessions ----------
  function commandFor(kind) {
    if (IS_WIN) {
      const sh = shell || 'powershell.exe';
      if (kind === 'shell') return [sh, ['-NoLogo']];
      const cmd = kind === 'claude-continue' ? 'claude --continue' : 'claude';
      return [sh, ['-NoLogo', '-NoExit', '-Command', cmd]];
    }
    const sh = shell || process.env.SHELL || 'bash';
    if (kind === 'shell') return [sh, ['-l']];
    const cmd = kind === 'claude-continue' ? 'claude --continue' : 'claude';
    // When Claude Code exits, drop to a shell instead of closing the session.
    return [sh, ['-lc', `${cmd}; exec ${sh} -l`]];
  }

  function broadcastEvent(type, data) {
    const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of eventClients) res.write(payload);
    events.emit(type, data);
  }

  function notify(s, message) {
    const now = Date.now();
    if (now - (s.lastNotify || 0) < 5000) return;
    s.lastNotify = now;
    broadcastEvent('notify', { session: s.id, name: s.name, message });
  }

  function createSession({ cwd, kind = 'claude', cols = 100, rows = 30 }) {
    if (!['claude', 'claude-continue', 'shell'].includes(kind)) throw new Error('알 수 없는 실행 종류');
    cwd = path.resolve(cwd || os.homedir());
    if (!fs.statSync(cwd).isDirectory()) throw new Error('폴더가 아닙니다');

    const [file, args] = commandFor(kind);
    const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
    if (!IS_WIN && !env.LANG) env.LANG = 'C.UTF-8';
    for (const k of STRIP_ENV) delete env[k];

    const p = pty.spawn(file, args, {
      name: 'xterm-256color',
      cols: Math.max(10, Math.min(500, cols | 0)),
      rows: Math.max(5, Math.min(200, rows | 0)),
      cwd,
      env,
    });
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
      busySince: null,
      exited: false,
      exitCode: null,
    };

    p.onData((data) => {
      const now = Date.now();
      if (s.busySince === null || now - s.lastActivity > IDLE_AFTER) s.busySince = now;
      s.lastActivity = now;
      s.chunks.push(data);
      s.size += data.length;
      while (s.size > MAX_BUFFER && s.chunks.length > 1) s.size -= s.chunks.shift().length;
      const msg = JSON.stringify({ t: 'o', d: data });
      for (const ws of s.clients) if (ws.readyState === 1) ws.send(msg);

      // Explicit terminal notifications: OSC 9 / OSC 777, or a bare bell.
      const osc = data.match(/\x1b\](?:9|777;notify);([^\x07\x1b]*)(?:\x07|\x1b\\)/);
      if (osc) notify(s, osc[1].replace(/^[^;]*;/, '') || 'Claude Code 알림');
      else if (data.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').includes('\x07')) {
        notify(s, s.kind === 'shell' ? '터미널에서 알림이 왔어요' : 'Claude Code가 확인을 기다리고 있어요');
      }
    });
    p.onExit(({ exitCode }) => {
      s.exited = true;
      s.exitCode = exitCode;
      const msg = JSON.stringify({ t: 'x', code: exitCode });
      for (const ws of s.clients) if (ws.readyState === 1) ws.send(msg);
      broadcastEvent('sessions', {});
    });

    sessions.set(s.id, s);
    broadcastEvent('sessions', {});
    return s;
  }

  // Spinner stopped after real work -> finished or waiting for input.
  timers.push(setInterval(() => {
    const now = Date.now();
    for (const s of sessions.values()) {
      if (s.exited || !s.kind.startsWith('claude') || s.busySince === null) continue;
      if (now - s.lastActivity >= IDLE_AFTER) {
        if (s.lastActivity - s.busySince >= BUSY_MIN) notify(s, '작업이 끝났거나 입력을 기다리고 있어요');
        s.busySince = null;
      }
    }
  }, 1000));

  const sessionInfo = (s) => ({
    id: s.id, name: s.name, cwd: s.cwd, kind: s.kind, createdAt: s.createdAt,
    lastActivity: s.lastActivity, exited: s.exited, exitCode: s.exitCode, clients: s.clients.size,
  });

  function killSession(s) {
    try { s.pty.kill(); } catch {}
    for (const ws of s.clients) try { ws.close(4000, 'session closed'); } catch {}
    sessions.delete(s.id);
    broadcastEvent('sessions', {});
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
    const dirs = fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => {
        if (e.isDirectory()) return true;
        if (!e.isSymbolicLink()) return false;
        try { return fs.statSync(path.join(dir, e.name)).isDirectory(); } catch { return false; }
      })
      .map((e) => e.name)
      .filter((n) => !['$RECYCLE.BIN', 'System Volume Information'].includes(n))
      .sort((a, b) => (a.startsWith('.') - b.startsWith('.')) || a.localeCompare(b, undefined, { sensitivity: 'base' }));
    const parent = path.dirname(dir);
    return { path: dir, parent: parent !== dir ? parent : null, home: os.homedir(), sep: path.sep, roots: listRoots(), dirs };
  }

  // ---------- auth glue ----------
  /** The signed-in device for this request, or null. Internet requests need a 2FA device. */
  function currentDevice(req) {
    const d = auth.findDevice(parseCookies(req).pc_sid);
    if (!d) return null;
    if (isExternal(req) && !d.mfa) return null;
    auth.touch(d, clientIp(req));
    return d;
  }

  /** Scripts/tests on the home network may use the X-PadCoding-Token header. */
  function headerTokenOk(req) {
    const t = req.headers['x-padcoding-token'];
    if (typeof t !== 'string' || !t) return false;
    if (!isExternal(req) && auth.tokenOk(t)) return true;
    auth.noteFailure(clientIp(req), 'token');
    return false;
  }

  function sessionCookie(req, value, maxAgeDays) {
    const secure = isHttps(req) ? '; Secure' : '';
    return `pc_sid=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeDays * 86400}${secure}`;
  }

  const clearCookies = ['pc_sid=; Path=/; Max-Age=0', 'pc_token=; Path=/; Max-Age=0'];

  /** Token (+ OTP from the internet) -> new device session. */
  function tryLogin(req, res, { token, otp }) {
    const ip = clientIp(req);
    const external = isExternal(req);
    if (!auth.tokenOk(token)) {
      auth.noteFailure(ip, 'token');
      return send(res, 401, loginPage({ error: '토큰이 올바르지 않습니다.', needOtp: external }), 'text/html; charset=utf-8');
    }
    if (external) {
      if (!otp) return send(res, 200, loginPage({ needOtp: true, token }), 'text/html; charset=utf-8');
      if (!auth.checkOtp(otp)) {
        auth.noteFailure(ip, 'otp');
        return send(res, 401, loginPage({ error: '인증 코드가 올바르지 않습니다.', needOtp: true, token }), 'text/html; charset=utf-8');
      }
    }
    const cookie = auth.createDevice({ name: deviceName(req.headers['user-agent']), ip, mfa: external });
    res.writeHead(303, { ...SECURITY_HEADERS, 'Set-Cookie': sessionCookie(req, cookie, external ? 30 : 180), Location: '/' });
    res.end();
  }

  // ---------- http ----------
  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const ip = clientIp(req);
    if (auth.isBlocked(ip)) {
      return send(res, 429, '잘못된 토큰이나 인증 코드가 너무 많이 입력되어 잠시 차단되었습니다. 15분 뒤에 다시 시도하세요.', 'text/plain; charset=utf-8');
    }

    // Login: GET /?token=... (what the app opens) or the login form (POST /login).
    if (url.pathname === '/login' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req, 4096));
      return tryLogin(req, res, { token: form.get('token') || '', otp: form.get('otp') || '' });
    }
    const device = currentDevice(req);
    if (url.pathname === '/' && req.method === 'GET' && url.searchParams.has('token')) {
      if (device) { res.writeHead(303, { ...SECURITY_HEADERS, Location: '/' }); return res.end(); }
      return tryLogin(req, res, { token: url.searchParams.get('token'), otp: url.searchParams.get('otp') });
    }

    if (!device && !headerTokenOk(req)) {
      const stale = parseCookies(req).pc_sid || parseCookies(req).pc_token ? { 'Set-Cookie': clearCookies } : {};
      if (url.pathname === '/') {
        return send(res, 401, loginPage({ needOtp: isExternal(req) }), 'text/html; charset=utf-8', stale);
      }
      return send(res, 401, { error: '로그인이 필요합니다' }, undefined, stale);
    }

    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      return send(res, 200, fs.readFileSync(path.join(ROOT, file)), type);
    }

    if (url.pathname === '/api/info' && req.method === 'GET') {
      return send(res, 200, { hostname: os.hostname(), platform: process.platform, home: os.homedir(), external: isExternal(req), now: Date.now() });
    }

    if (url.pathname === '/api/dirs' && req.method === 'GET') {
      try { return send(res, 200, listDirs(url.searchParams.get('path'))); }
      catch (e) { return send(res, 400, { error: e.message }); }
    }

    if (url.pathname === '/api/sessions' && req.method === 'GET') {
      const list = [...sessions.values()].map(sessionInfo).sort((a, b) => b.lastActivity - a.lastActivity);
      return send(res, 200, list);
    }

    if (url.pathname === '/api/sessions' && req.method === 'POST') {
      try { return send(res, 200, sessionInfo(createSession(JSON.parse((await readBody(req)) || '{}')))); }
      catch (e) { return send(res, 400, { error: e.message }); }
    }

    let m = url.pathname.match(/^\/api\/sessions\/([0-9a-f]+)$/);
    if (m && req.method === 'DELETE') {
      const s = sessions.get(m[1]);
      if (!s) return send(res, 404, { error: '세션이 없습니다' });
      killSession(s);
      return send(res, 200, { ok: true });
    }

    if (url.pathname === '/api/devices' && req.method === 'GET') {
      return send(res, 200, auth.listDevices().map((d) => ({ ...d, current: d.id === device?.id })));
    }

    m = url.pathname.match(/^\/api\/devices\/([0-9a-f]+)$/);
    if (m && req.method === 'DELETE') {
      if (!auth.revokeDevice(m[1])) return send(res, 404, { error: '기기가 없습니다' });
      return send(res, 200, { ok: true }, undefined, m[1] === device?.id ? { 'Set-Cookie': clearCookies } : {});
    }

    if (url.pathname === '/api/logout' && req.method === 'POST') {
      if (device) auth.revokeDevice(device.id);
      return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': clearCookies });
    }

    // Server-Sent Events: notifications and session-list changes for every open page.
    if (url.pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(': connected\n\n');
      eventClients.add(res);
      req.on('close', () => eventClients.delete(res));
      return;
    }

    send(res, 404, { error: 'not found' });
  }

  // Keep event streams alive through proxies (Cloudflare drops idle connections after ~100s).
  timers.push(setInterval(() => { for (const res of eventClients) res.write(': ping\n\n'); }, 25000));

  // ---------- websocket ----------
  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin || origin === 'null') return true;
    let h;
    try { h = new URL(origin).host; } catch { return false; }
    if (h === req.headers.host) return true;
    const fwd = req.headers['x-forwarded-host'];
    return isLoopback(req.socket.remoteAddress) && typeof fwd === 'string' && h === fwd;
  }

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
        s.busySince = null; // typing is not "work"
        s.pty.write(msg.d);
      } else if (msg.t === 'r') {
        try { s.pty.resize(Math.max(10, Math.min(500, msg.c | 0)), Math.max(5, Math.min(200, msg.r | 0))); } catch {}
      }
    });
    ws.on('close', () => s.clients.delete(ws));
  }

  timers.push(setInterval(() => {
    if (!wss) return;
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000));

  // ---------- lifecycle ----------
  function start() {
    httpServer = http.createServer((req, res) => {
      handle(req, res).catch((e) => {
        events.emit('log', `요청 처리 오류: ${e.message}`);
        if (!res.headersSent) send(res, 500, { error: String(e.message || e) });
      });
    });
    wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
    httpServer.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url, 'http://localhost');
      if (auth.isBlocked(clientIp(req))) {
        socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
        return socket.destroy();
      }
      const s = sessions.get(url.searchParams.get('session'));
      if (url.pathname !== '/ws' || !(currentDevice(req) || headerTokenOk(req)) || !sameOrigin(req) || !s) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        return socket.destroy();
      }
      wss.handleUpgrade(req, socket, head, (ws) => attach(ws, s));
    });
    return new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(port, host, () => resolve());
    });
  }

  function stop() {
    tunnel.stop();
    for (const t of timers) clearInterval(t);
    for (const s of sessions.values()) try { s.pty.kill(); } catch {}
    for (const res of eventClients) try { res.end(); } catch {}
    auth.close();
    httpServer?.close();
  }

  function lanUrls() {
    const out = [];
    const any = host === '0.0.0.0' || host === '::';
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      for (const a of list || []) {
        if (a.family !== 'IPv4' || a.internal) continue;
        if (!any && a.address !== host) continue;
        out.push({ name, url: `http://${a.address}:${port}`, tailscale: a.address.startsWith('100.') });
      }
    }
    if (!any && !out.length) out.push({ name: '', url: `http://${host}:${port}`, tailscale: false });
    return out;
  }

  return {
    events,
    auth,
    tunnel,
    start,
    stop,
    port,
    get token() { return auth.token; },
    lanUrls,
    loginUrl: (base) => `${base}/?token=${auth.token}`,
    totp() {
      const t = auth.ensureTotp();
      return { secret: t.secret, used: t.used, uri: otpauthUri(t.secret, os.hostname()) };
    },
    sessions: () => [...sessions.values()].map(sessionInfo),
    /** Something is going on: a session produced output recently, or someone is watching. */
    isBusy(windowMs = 10 * 60 * 1000) {
      const now = Date.now();
      for (const s of sessions.values()) {
        if (s.exited) continue;
        if (s.clients.size > 0 || now - s.lastActivity < windowMs) return true;
      }
      return false;
    },
  };
}
