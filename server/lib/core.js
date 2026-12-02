// PadCoding server core: terminal sessions (node-pty), the web UI, login, and the
// WebSocket / Server-Sent-Events streams. Used by the CLI (server.js) and the
// Windows tray app (desktop/).

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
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
const MAX_SESSIONS = 20;
const MAX_ENDED = 20;
const EXITED_KEEP = 60 * 60 * 1000; // an ended session stays listed this long
const EXITED_LIMIT = 24 * 60 * 60 * 1000; // ...and is dropped after this even if a screen still shows it
const MAX_INPUT = 256 * 1024;       // largest WebSocket message (typing and pasting only)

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
const CSP = [
  "default-src 'self'", "script-src 'self'", "connect-src 'self' ws: wss:", "img-src 'self' data:",
  "style-src 'self' 'unsafe-inline'", "font-src 'self' data:", "object-src 'none'", "base-uri 'none'",
  "form-action 'self'", "frame-ancestors 'none'",
].join('; ');
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': CSP,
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
  // A monospace font whose Hangul is exactly two cells wide: tablets have none, and Korean drifts apart without it.
  '/vendor/d2coding.woff2': ['node_modules/@kfonts/d2coding/D2Coding.woff2', 'font/woff2'],
  '/vendor/d2coding-bold.woff2': ['node_modules/@kfonts/d2coding/D2CodingBold.woff2', 'font/woff2'],
};

// ---------- small helpers ----------
const isLoopback = (a = '') => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';

// Headers a reverse proxy (cloudflared, ngrok, Tailscale Funnel, nginx ...) adds. A direct connection from
// the home network or from this device never has them.
const CF_HEADERS = ['cf-connecting-ip', 'cf-ray', 'cf-visitor'];
const PROXY_HEADERS = ['cf-connecting-ip', 'cf-ray', 'cf-visitor', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded', 'via', 'true-client-ip'];

/**
 * Came in through a tunnel or proxy (the internet) instead of straight from the home network.
 * Fails closed: while the tunnel is switched on, every connection from this PC counts, and so does any
 * connection from this PC that carries a proxy header, whichever proxy it is.
 */
function isExternal(req, tunnel) {
  // Cloudflare headers count from any address (a tunnel may point at this PC's LAN address). Someone on the
  // home network who fakes them only makes their own login stricter.
  if (CF_HEADERS.some((h) => req.headers[h] !== undefined)) return true;
  if (!isLoopback(req.socket.remoteAddress)) return false;
  if (tunnel?.active) return true;
  return PROXY_HEADERS.some((h) => req.headers[h] !== undefined);
}


function clientIp(req, tunnel) {
  // The forwarded address is only believed from a proxy on this PC; from anyone else it could be made up
  // to dodge the lockout.
  // A tunnel pointed at this PC's LAN address arrives from a non-loopback peer: believe its address header only
  // while the tunnel is on. (Faking it can only dodge the per-address lockout; the overall code limit still holds.)
  if (!isExternal(req, tunnel) || (!isLoopback(req.socket.remoteAddress) && !tunnel?.active)) return req.socket.remoteAddress || '';
  const cf = req.headers['cf-connecting-ip'];
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
  const ip = typeof cf === 'string' && cf.trim() ? cf.trim() : xff;
  return net.isIP(ip) ? ip : req.socket.remoteAddress || '';
}

function isHttps(req) {
  // Same rule as isExternal: Cloudflare's header is believed from any peer. A client that fakes it only gets a
  // Secure cookie its own browser refuses over http, which hurts nobody else.
  if (/https/.test(String(req.headers['cf-visitor'] || ''))) return true;
  return isLoopback(req.socket.remoteAddress) && req.headers['x-forwarded-proto'] === 'https';
}

// How long a device stays signed in without being used (the cookie is renewed while it is in use).
const COOKIE_DAYS = { home: 90, internet: 14 };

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

function readBody(req, limit = 1e5, res = null) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        req.removeAllListeners('data');
        if (!res) { req.destroy(); reject(new Error('too large')); return; }
        // Answer first, and keep reading (and dropping) what the client is still sending for a moment: cutting the
        // connection while it uploads makes it see a reset instead of the error. A client that keeps sending past
        // that is cut off.
        res.setHeader('Connection', 'close');
        let drained = 0;
        const cut = setTimeout(() => req.destroy(), 2000);
        cut.unref();
        req.on('data', (d) => { drained += d.length; if (drained > 4 * 1024 * 1024) req.destroy(); });
        req.once('end', () => clearTimeout(cut));
        req.once('close', () => clearTimeout(cut));
        req.resume();
        reject(new Error('too large'));
        return;
      }
      chunks.push(c);
    });
    // decoded once at the end: a multi-byte character (a Korean folder name) may be split across chunks
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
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
<small style="color:#999">인터넷으로 접속할 때, 또는 이 PC에서 인터넷 접속을 켜 둔 동안에는 2단계 인증이 필요합니다. PC의 PadCoding에서 인증 앱을 설정하세요.</small>`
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
  allowHeaderToken = false,
  tunnel: tunnelOpts = {},
} = {}) {
  const events = new EventEmitter();
  const auth = new Auth(configDir, { envToken });
  const tunnel = new Tunnel({ port, target: ['0.0.0.0', '::', '127.0.0.1', '::1', 'localhost', ''].includes(host) ? '127.0.0.1' : host, pidFile: path.join(configDir, `tunnel-${port}.pid`), ...tunnelOpts });
  const external = (req) => isExternal(req, tunnel);
  const ipOf = (req) => clientIp(req, tunnel);
  const peerOf = (req) => req.socket.remoteAddress;
  let lastCrossLog = 0; // the refusal is logged at most once a minute
  // One cookie name per port: two PadCoding servers on one host (browsers share cookies across ports) never clear each other's login.
  const SID = `pc_sid_${port}`;
  const renewed = new Map(); // device id -> when its cookie was last renewed
  const sessions = new Map();
  const eventClients = new Set(); // SSE responses
  let httpServer = null;
  let wss = null;
  const timers = [];

  /** Who did what, one line each (never tokens or codes). Rotated at 512 KB. */
  const auditFile = path.join(configDir, 'audit.log');
  function audit(kind, text = '') {
    const line = `${new Date().toISOString()} ${kind} ${String(text).replace(/[\r\n]+/g, ' ').slice(0, 300)}\n`;
    try {
      if (fs.existsSync(auditFile) && fs.statSync(auditFile).size > 512 * 1024) fs.renameSync(auditFile, auditFile + '.1');
      fs.appendFileSync(auditFile, line, { mode: 0o600 });
    } catch {}
  }

  auth.on('device', (e) => { audit(e.type === 'header-token' ? 'header-token' : 'login', `${e.name} ${e.ip}${e.mfa ? ' internet+2fa' : ''}`); events.emit('device', e); });
  auth.on('blocked', (e) => { audit('blocked', `${e.ip} ${e.what}`); events.emit('blocked', e); });
  auth.on('damaged', ({ file }) => { audit('damaged-file', `${file} (copy kept as ${file}.bad)`); events.emit('log', `${file} 파일이 손상되어 새로 시작합니다. 원본은 ${file}.bad로 남겨 두었습니다.`); });
  auth.on('change', () => events.emit('change'));

  /** Signing a device out must also end what it already has open. */
  function dropConnections(match) {
    for (const ws of wss?.clients ?? []) if (match(ws)) ws.terminate();
    for (const res of [...eventClients]) {
      if (!match(res)) continue;
      eventClients.delete(res);
      try { res.end(); } catch {}
    }
  }
  auth.on('revoked', ({ id }) => { renewed.delete(id); audit('revoked', id); dropConnections((c) => c.deviceId === id); });
  auth.on('revoked-all', () => { renewed.clear(); audit('token-rotated'); dropConnections(() => true); });
  auth.on('revoked-mfa', () => { audit('2fa-reset'); dropConnections((c) => c.mfa); });
  tunnel.on('state', (s) => {
    if (s !== 'running') try { fs.unlinkSync(path.join(configDir, 'public-url')); } catch {} // it would point at a dead address
    events.emit('tunnel', { state: s, url: tunnel.url });
  });
  tunnel.on('url', (u) => {
    if (u) try { fs.writeFileSync(path.join(configDir, 'public-url'), u + '\n'); } catch {}
    else try { fs.unlinkSync(path.join(configDir, 'public-url')); } catch {}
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
    return [sh, ['-lc', `${cmd}; exec "$0" -l`, sh]]; // the shell is passed as $0, so a path with spaces stays one word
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
    if ([...sessions.values()].filter((x) => !x.exited).length >= MAX_SESSIONS) throw new Error(`세션은 동시에 ${MAX_SESSIONS}개까지 만들 수 있습니다`);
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

      // Explicit terminal notifications: OSC 9 / OSC 777, or a bare bell. A sequence cut in two by the read
      // boundary is put back together first (and its terminating BEL is not a bell of its own).
      const text0 = (s.oscTail || '') + data;
      const open = text0.match(/\x1b\](?:[^\x07\x1b]|\x1b(?!\\))*$/);
      s.oscTail = open && open[0].length < 1024 ? open[0] : '';
      let notified = false;
      for (const m of text0.matchAll(/\x1b\](9|777;notify);([^\x07\x1b]*)(?:\x07|\x1b\\)/g)) {
        // OSC 9;<number>;... are ConEmu/Windows Terminal commands (progress "9;4;1;50", current folder "9;9;C:\\proj" on every
        // prompt ...), not messages for a person. Free text is.

        if (m[1] === '9' && /^\d+(;|$)/.test(m[2])) continue;
        // Text from the terminal can be anything: strip control characters, cut it short, and say where it came from.
        const body = m[1] === '9' ? m[2] : m[2].replace(/^[^;]*;/, ''); // OSC 777 is "title;body"
        const text = body.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120);
        notify(s, text ? `[터미널] ${text}` : 'Claude Code 알림');
        notified = true;
        break;
      }
      if (!notified && text0.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\].*$/s, '').includes('\x07')) {
        notify(s, s.kind === 'shell' ? '터미널에서 알림이 왔어요' : 'Claude Code가 확인을 기다리고 있어요');
      }
    });
    p.onExit(({ exitCode }) => {
      s.exited = true;
      s.exitedAt = Date.now();
      s.exitCode = exitCode;
      const msg = JSON.stringify({ t: 'x', code: exitCode });
      for (const ws of s.clients) if (ws.readyState === 1) ws.send(msg);
      broadcastEvent('sessions', {});
    });

    // Ended sessions are only kept for looking back: the oldest ones go first once there are too many.
    const ended = [...sessions.values()].filter((x) => x.exited).sort((a, b) => (a.exitedAt || 0) - (b.exitedAt || 0));
    for (const old of ended.slice(0, Math.max(0, ended.length - MAX_ENDED + 1))) {
      for (const ws of old.clients) try { ws.close(4000, 'session closed'); } catch {}
      sessions.delete(old.id);
    }
    if (ended.length > MAX_ENDED - 1) broadcastEvent('sessions', {});
    sessions.set(s.id, s);
    broadcastEvent('sessions', {});
    return s;
  }

  // Ended sessions are listed for a while, then dropped.
  timers.push(setInterval(() => {
    const now = Date.now();
    for (const s of [...sessions.values()]) {
      const gone = s.exited && ((s.clients.size === 0 && now - (s.exitedAt || 0) > EXITED_KEEP) || now - (s.exitedAt || 0) > EXITED_LIMIT);
      if (gone) {
        for (const ws of s.clients) try { ws.close(4000, 'session closed'); } catch {}
        sessions.delete(s.id);
        broadcastEvent('sessions', {});
      }
    }
  }, 60 * 1000));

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
    // A shell that already ended has nothing to kill (on Windows, node-pty would print an AttachConsole error).
    if (!s.exited) try { s.pty.kill(); } catch {}
    for (const ws of s.clients) try { ws.close(4000, 'session closed'); } catch {}
    sessions.delete(s.id);
    broadcastEvent('sessions', {});
  }

  // ---------- folders ----------
  let rootsCache = { at: 0, list: [] };
  function listRoots() {
    if (!IS_WIN) return ['/'];
    // asking an unreachable network drive can take seconds and the server waits for it: ask at most every 30 s
    if (Date.now() - rootsCache.at < 30000) return rootsCache.list;
    const roots = [];
    for (let c = 65; c <= 90; c++) {
      const d = String.fromCharCode(c) + ':\\';
      try { fs.accessSync(d); roots.push(d); } catch {}
    }
    rootsCache = { at: Date.now(), list: roots };
    return roots;
  }

  function listDirs(p) {
    const dir = path.resolve(p || os.homedir());
    const dirs = fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => {
        if (e.isDirectory()) return true;
        if (!e.isSymbolicLink()) return false;
        // Links must also be openable: Windows keeps old-name junctions (Cookies, My Documents, 시작 메뉴 ...)
        // that point at real folders but refuse to be listed, so they would only lead to an error.
        try {
          const full = path.join(dir, e.name);
          if (!fs.statSync(full).isDirectory()) return false;
          fs.opendirSync(full).closeSync();
          return true;
        } catch { return false; }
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
    const d = auth.findDevice(parseCookies(req)[SID]);
    if (!d) return null;
    if (external(req) && !d.mfa) return null;
    try { auth.touch(d, ipOf(req)); } catch {} // a full disk must not stop a signed-in device from working
    return d;
  }

  /** Scripts on the home network may use the X-PadCoding-Token header, but only when switched on (PADCODING_ALLOW_HEADER_TOKEN=1). */
  const headerSeen = new Set();
  function headerTokenOk(req) {
    const t = req.headers['x-padcoding-token'];
    if (!allowHeaderToken || typeof t !== 'string' || !t) return false;
    const ip = ipOf(req);
    if (!external(req) && auth.tokenOk(t)) {
      // This path leaves no device behind, so say so the first time an address uses it.
      if (!headerSeen.has(ip)) {
        headerSeen.add(ip);
        if (headerSeen.size > 200) headerSeen.delete(headerSeen.values().next().value);
        auth.emit('device', { type: 'header-token', name: '스크립트 (토큰 헤더)', ip, mfa: false });
      }
      return true;
    }
    if (!auth.tokenOk(t)) auth.noteFailure(ip, 'token', peerOf(req)); // a right token that is refused only for being external is not a guess
    return false;
  }

  /** A state-changing request from another site (browser fetch/form) is refused. */
  function crossSite(req) {
    if (req.method === 'GET' || req.method === 'HEAD') return false;
    const sfs = req.headers['sec-fetch-site'];
    if (sfs && sfs !== 'same-origin' && sfs !== 'none') return true;
    const origin = req.headers.origin;
    // The login form is a page navigation, and with "Referrer-Policy: no-referrer" browsers send "Origin: null" for
    // those. It carries the token itself, so a forged one gets an attacker nothing.
    if (origin === 'null' && req.url.split('?')[0] === '/login') return false;
    // Sec-Fetch-Site cannot be set by a web page, so "same-origin" settles it even if a tunnel rewrote the Host header.
    return origin !== undefined && sfs !== 'same-origin' && !originMatches(req, origin);
  }

  function sessionCookie(req, value, maxAgeDays) {
    const secure = isHttps(req) ? '; Secure' : '';
    return `${SID}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeDays * 86400}${secure}`;
  }

  /** Signed-in devices get a fresh cookie about once a day, so "unused for N days" is what ends a login. */
  /** The Set-Cookie value that renews this device's login, or null if it was renewed within the last day. */
  function renewal(req, device) {
    const now = Date.now();
    if (now - (renewed.get(device.id) || 0) < 24 * 60 * 60 * 1000) return null;
    renewed.set(device.id, now);
    return sessionCookie(req, parseCookies(req)[SID], device.mfa ? COOKIE_DAYS.internet : COOKIE_DAYS.home);
  }

  const clearCookies = [`${SID}=; Path=/; Max-Age=0`, 'pc_token=; Path=/; Max-Age=0'];

  /** Token (+ OTP from the internet) -> new device session. */
  function tryLogin(req, res, { token, otp }) {
    const ip = ipOf(req);
    const outside = external(req);
    if (!auth.tokenOk(token)) {
      auth.noteFailure(ip, 'token', peerOf(req));
      return send(res, 401, loginPage({ error: '토큰이 올바르지 않습니다.', needOtp: outside }), 'text/html; charset=utf-8');
    }
    // Only someone who knows the token gets this far, so the message can say why the code is not even tried.
    if (outside && auth.otpLocked()) {
      return send(res, 429, loginPage({ error: '인증 코드가 너무 많이 틀려 인터넷 로그인을 잠시 막았습니다. 15분 뒤에 다시 시도하세요.', needOtp: true }), 'text/html; charset=utf-8');
    }
    if (outside) {
      if (!otp) return send(res, 200, loginPage({ needOtp: true, token }), 'text/html; charset=utf-8');
      const ok = auth.checkOtp(otp);
      if (!ok && auth.isReplayedOtp(otp)) {
        auth.noteFailure(ip, 'replay', peerOf(req)); // not a wrong guess for the overall limit, but not free either
        return send(res, 401, loginPage({ error: '방금 쓴 코드입니다. 인증 앱에 다음 코드가 나올 때까지 기다린 뒤 입력하세요.', needOtp: true, token }), 'text/html; charset=utf-8');
      }
      if (!ok) {
        auth.noteFailure(ip, 'otp', peerOf(req));
        return send(res, 401, loginPage({ error: '인증 코드가 올바르지 않습니다.', needOtp: true, token }), 'text/html; charset=utf-8');
      }
    }
    const cookie = auth.createDevice({ name: deviceName(req.headers['user-agent']), ip, mfa: outside });
    res.writeHead(303, { ...SECURITY_HEADERS, 'Set-Cookie': sessionCookie(req, cookie, outside ? COOKIE_DAYS.internet : COOKIE_DAYS.home), Location: '/' });
    res.end();
  }

  // ---------- http ----------
  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const ip = ipOf(req);
    if (crossSite(req)) {
      if (Date.now() - lastCrossLog > 60000) {
        lastCrossLog = Date.now();
        events.emit('log', `다른 출처 요청을 거부했습니다: Origin=${String(req.headers.origin).slice(0, 80)} Host=${String(req.headers.host).slice(0, 80)} Sec-Fetch-Site=${req.headers['sec-fetch-site'] || '-'}`);
      }
      return send(res, 403, { error: '다른 사이트에서 보낸 요청은 받지 않습니다' });
    }
    // Someone who is already signed in is never locked out by what others do from the same address.
    const device = currentDevice(req);
    const fresh = device && renewal(req, device);
    if (fresh) res.setHeader('Set-Cookie', fresh);
    if (!device && auth.isBlocked(ip, peerOf(req))) {
      return send(res, 429, '잘못된 토큰이나 인증 코드가 너무 많이 입력되어 잠시 차단되었습니다. 15분 뒤에 다시 시도하세요.', 'text/plain; charset=utf-8');
    }

    // Login: GET /?token=... (what the app opens) or the login form (POST /login).
    // The authenticator code is only taken from the form, so it never ends up in a URL.
    if (url.pathname === '/login' && req.method === 'POST') {
      let body;
      try { body = await readBody(req, 4096, res); } catch { return send(res, 413, { error: '요청이 너무 큽니다' }); }
      const form = new URLSearchParams(body);
      return tryLogin(req, res, { token: form.get('token') || '', otp: form.get('otp') || '' });
    }
    if (url.pathname === '/' && req.method === 'GET' && url.searchParams.has('token')) {
      if (device) { res.writeHead(303, { ...SECURITY_HEADERS, Location: '/' }); return res.end(); }
      return tryLogin(req, res, { token: url.searchParams.get('token'), otp: '' });
    }

    if (!device && !headerTokenOk(req)) {
      const sent = req.headers['x-padcoding-token'];
      if (sent !== undefined && !allowHeaderToken) {
        return send(res, 401, { error: '토큰 헤더 접속은 꺼져 있습니다. 서버를 PADCODING_ALLOW_HEADER_TOKEN=1 로 시작하세요.' });
      }
      if (typeof sent === 'string' && external(req) && auth.tokenOk(sent)) {
        return send(res, 401, { error: '인터넷 접속(터널)이 켜져 있는 동안에는 토큰 헤더 접속을 쓸 수 없습니다.' });
      }
      // Only a cookie that is really invalid is cleared. A valid home-network cookie that is refused just
      // because this request looks like internet traffic must survive for when it is used at home again.
      const c = parseCookies(req);
      const stale = (c[SID] && !auth.findDevice(c[SID])) || c.pc_token ? { 'Set-Cookie': clearCookies } : {};
      if (url.pathname === '/') {
        return send(res, 401, loginPage({ needOtp: external(req) }), 'text/html; charset=utf-8', stale);
      }
      return send(res, 401, { error: '로그인이 필요합니다' }, undefined, stale);
    }

    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      let body;
      try { body = fs.readFileSync(path.join(ROOT, file)); } catch { return send(res, 500, { error: '화면 파일을 읽을 수 없습니다. 설치가 온전한지 확인하세요.' }); } // no file paths in the answer
      // Fonts are large and never change, so the browser may keep them (only for this signed-in user).
      return send(res, 200, body, type, type.startsWith('font/') ? { 'Cache-Control': 'private, max-age=2592000' } : {});
    }

    if (url.pathname === '/api/info' && req.method === 'GET') {
      return send(res, 200, { hostname: os.hostname(), platform: process.platform, home: os.homedir(), external: external(req), now: Date.now() });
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
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'JSON으로 보내야 합니다' });
      try {
        let body;
        try { body = await readBody(req, 1e5, res); } catch { return send(res, 413, { error: '요청이 너무 큽니다' }); }
        const spec = JSON.parse(body || '{}');
        if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('올바른 요청이 아닙니다');
        const s = createSession(spec);
        audit('session', `${device?.name || 'script'} ${s.kind} ${s.cwd}`);
        return send(res, 200, sessionInfo(s));
      } catch (e) { return send(res, 400, { error: e.message }); }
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
      res.deviceId = device?.id ?? null;
      res.mfa = !!device?.mfa;
      eventClients.add(res);
      req.on('close', () => eventClients.delete(res));
      return;
    }

    send(res, 404, { error: 'not found' });
  }

  // Keep event streams alive through proxies (Cloudflare drops idle connections after ~100s).
  timers.push(setInterval(() => {
    for (const res of eventClients) {
      res.write(': ping\n\n');
      if (res.deviceId) try { auth.keepAlive(res.deviceId); } catch {}
    }
  }, 25000));

  // ---------- websocket ----------
  /** Origin header of a browser request against our own address. "null" (sandboxed pages, files) never matches. */
  function originMatches(req, origin) {
    let h;
    try { h = new URL(origin).host; } catch { return false; }
    if (h === req.headers.host) return true;
    // A named tunnel may rewrite the Host header: its own public address is still this server.
    try { if (tunnel.isNamed && tunnel.fixedUrl && new URL(tunnel.fixedUrl).host === h) return true; } catch {}
    const fwd = req.headers['x-forwarded-host'];
    return isLoopback(req.socket.remoteAddress) && typeof fwd === 'string' && h === fwd;
  }

  /** Browsers always send Origin on WebSockets; scripts and the app's own clients may send none. */
  function sameOrigin(req) {
    const origin = req.headers.origin;
    return origin === undefined || req.headers['sec-fetch-site'] === 'same-origin' || originMatches(req, origin);
  }

  function attach(ws, s, device) {
    ws.deviceId = device?.id ?? null;
    ws.mfa = !!device?.mfa;
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));
    ws.on('error', () => {}); // a bad frame must end that connection, never the server
    s.clients.add(ws);
    ws.send(JSON.stringify({ t: 'o', d: s.chunks.join('') }));
    if (s.exited) ws.send(JSON.stringify({ t: 'x', code: s.exitCode }));

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!msg || typeof msg !== 'object' || s.exited) return;
      if (msg.t === 'i' && typeof msg.d === 'string') {
        s.busySince = null; // typing is not "work"
        try { s.pty.write(msg.d); } catch {} // the shell may have just ended
      } else if (msg.t === 'r') {
        try { s.pty.resize(Math.max(10, Math.min(500, msg.c | 0)), Math.max(5, Math.min(200, msg.r | 0))); } catch {}
      }
    });
    ws.on('close', () => s.clients.delete(ws));
  }

  timers.push(setInterval(() => {
    if (!wss) return;
    for (const ws of wss.clients) {
      if (ws.deviceId && !auth.hasDevice(ws.deviceId)) { ws.terminate(); continue; }
      if (ws.deviceId) try { auth.keepAlive(ws.deviceId); } catch {}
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
    httpServer.on('clientError', (_e, socket) => {
      try { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); else socket.destroy(); } catch {}
    });
    wss = new WebSocketServer({ noServer: true, maxPayload: MAX_INPUT });
    // A terminal that stays on one WebSocket for weeks still gets its login renewed.
    wss.on('headers', (headers, req) => { if (req.freshCookie) headers.push(`Set-Cookie: ${req.freshCookie}`); });
    httpServer.on('upgrade', (req, socket, head) => {
      let url;
      try { url = new URL(req.url, 'http://localhost'); } catch {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        return socket.destroy();
      }
      const device = currentDevice(req);
      if (!device && auth.isBlocked(ipOf(req), peerOf(req))) {
        socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
        return socket.destroy();
      }
      const s = sessions.get(url.searchParams.get('session'));
      if (url.pathname !== '/ws' || !(device || headerTokenOk(req)) || !sameOrigin(req) || !s) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        return socket.destroy();
      }
      req.freshCookie = device && renewal(req, device);
      wss.handleUpgrade(req, socket, head, (ws) => attach(ws, s, device));
    });
    return new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(port, host, () => {
        tunnel.cleanLeftover(); // we hold the port now: a cloudflared left by a crashed run of ours is stale
        resolve();
      });
    });
  }

  function stop() {
    tunnel.stop();
    dropConnections(() => true);
    for (const t of timers) clearInterval(t);
    for (const s of sessions.values()) if (!s.exited) try { s.pty.kill(); } catch {}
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
    loginUrl: (base) => `${base}/?token=${encodeURIComponent(auth.token)}`,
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
