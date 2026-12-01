// Authentication state for one PadCoding server:
//  - the access token (pairing secret, kept in <configDir>/token)
//  - per-device login sessions (cookie pc_sid = "<id>.<secret>", revocable)
//  - the TOTP secret used as a second factor for internet (tunnel) logins
//  - brute-force protection per client (IPv6 clients are grouped by /64) and for OTP overall
//
// Events: 'device' (login), 'blocked' (lockout), 'change' (anything the UI shows),
//         'revoked' {id}, 'revoked-all', 'revoked-mfa' (connections of those devices must be closed).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { generateSecret, verifyTotp } from './totp.js';

const MIN_TOKEN_LENGTH = 16;
const MAX_FAILURES = 10;          // per client
const MAX_PEER_FAILURES = 100;   // everything arriving over one connection address (a tunnel, or a LAN client faking addresses)
const MAX_OTP_FAILURES = 20;      // all clients together: stops spreading guesses over many addresses
const FAILURE_WINDOW = 15 * 60 * 1000;
const BLOCK_TIME = 15 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const IDLE_LIMIT = { home: 90 * DAY, internet: 14 * DAY }; // a device unused this long has to log in again

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Counting key for a client address: IPv6 clients can switch addresses freely inside their /64. */
export function rateKey(ip = '') {
  ip = String(ip ?? '').trim().replace(/%.*$/, '');
  if (!ip) return 'unknown';
  if (!ip.includes(':')) return ip;
  // An IPv4 tail (::ffff:1.2.3.4, 64:ff9b::1.2.3.4) is just the last 32 bits: write it as two hex groups first.
  ip = ip.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_m, a, b, c, d) =>
    ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16));
  const [head, tail] = ip.split('::');
  const a = head ? head.split(':') : [];
  const b = tail === undefined ? [] : tail ? tail.split(':') : [];
  const groups = [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b].map((g) => parseInt(g, 16) || 0);
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d) addresses are single IPv4 clients.
  const low = groups.slice(0, 6);
  const v4 = `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
  if (low.every((g, i) => g === (i === 5 ? 0xffff : 0))) return v4;
  if (low[0] === 0x64 && low[1] === 0xff9b && low.slice(2).every((g) => g === 0)) return v4;
  return groups.slice(0, 4).map((g) => g.toString(16).padStart(4, '0')).join(':') + '::/64';
}

export class Auth extends EventEmitter {
  constructor(configDir, { envToken } = {}) {
    super();
    this.dir = configDir;
    fs.mkdirSync(configDir, { recursive: true });
    this.fixedToken = !!envToken;
    this.token = this.#loadToken(envToken);
    this.devices = this.#load('devices.json', []);
    this.totp = this.#load('totp.json', null);
    this.failures = new Map();
    this.otpFailures = { count: 0, first: 0, lockedUntil: 0 };
    this.cleanup = setInterval(() => { this.#pruneFailures(); this.#pruneDevices(); }, 60 * 1000);
    this.cleanup.unref();
  }

  // ---------- storage ----------
  #file(name) { return path.join(this.dir, name); }

  #load(name, fallback) {
    const file = this.#file(name);
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      const ok = Array.isArray(fallback)
        ? Array.isArray(value) && value.every((d) => d && typeof d.id === 'string' && typeof d.hash === 'string' && typeof d.lastSeen === 'number')
        : value === null || (typeof value === 'object' && typeof value.secret === 'string' && typeof value.lastCounter === 'number');
      if (!ok) throw new Error('unexpected content'); // the wrong kind of JSON counts as damaged too
      return value;
    } catch (e) {
      if (e.code !== 'ENOENT') { // damaged, not just missing: keep a copy and say so, instead of silently starting over
        try { fs.copyFileSync(file, `${file}.bad`); } catch {}
        queueMicrotask(() => this.emit('damaged', { file: name }));
      }
      return fallback;
    }
  }

  /** Write to a temp file and rename, so a crash never leaves a half-written file. */
  #save(name, value) {
    const file = this.#file(name);
    const tmp = `${file}.${process.pid}.tmp`;
    const text = JSON.stringify(value, null, 2);
    try {
      fs.writeFileSync(tmp, text, { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch {} // never leave a half-written copy of a secret behind
      // Only when Windows refuses to replace a file a virus scanner is looking at: write in place instead.
      // Any other failure (disk full ...) must not touch the file that is still good.
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || !fs.existsSync(file)) throw e;
      fs.writeFileSync(file, text, { mode: 0o600 });
    }
  }

  // ---------- token ----------
  #loadToken(envToken) {
    if (envToken) {
      if (envToken.length < MIN_TOKEN_LENGTH) {
        throw new Error(`PADCODING_TOKEN은 ${MIN_TOKEN_LENGTH}자 이상이어야 합니다.`);
      }
      return envToken;
    }
    try {
      const t = fs.readFileSync(this.#file('token'), 'utf8').trim();
      if (t.length >= MIN_TOKEN_LENGTH) return t;
    } catch {}
    return this.#newToken();
  }

  #newToken() {
    const t = crypto.randomBytes(18).toString('base64url');
    fs.writeFileSync(this.#file('token'), t + '\n', { mode: 0o600 });
    return t;
  }

  tokenOk(t) {
    return typeof t === 'string' && t.length > 0 && safeEqual(t, this.token);
  }

  /** New token; every device has to pair again and every open connection is closed. */
  rotateToken() {
    if (this.fixedToken) throw new Error('PADCODING_TOKEN으로 지정한 토큰은 여기서 바꿀 수 없습니다.');
    this.token = this.#newToken();
    this.devices = [];
    try { this.#save('devices.json', this.devices); } finally {
      // Whatever happens to the disk, the connections of the old devices end now.
      this.emit('revoked-all');
      this.emit('change');
    }
    return this.token;
  }

  // ---------- second factor (TOTP) ----------
  ensureTotp() {
    if (!this.totp) {
      this.totp = { secret: generateSecret(), lastCounter: -1, used: false, createdAt: Date.now() };
      this.#save('totp.json', this.totp);
    }
    return this.totp;
  }

  /** New authenticator secret; devices signed in from the internet must sign in again. */
  resetTotp() {
    this.totp = null;
    this.devices = this.devices.filter((d) => !d.mfa);
    try {
      this.#save('devices.json', this.devices);
      return this.ensureTotp();
    } finally {
      this.emit('revoked-mfa');
      this.emit('change');
    }
  }

  /** A right code that was already used: refused by checkOtp, but not a wrong guess (it must not count towards the lockout). */
  isReplayedOtp(code) {
    const t = this.ensureTotp();
    return verifyTotp(t.secret, code, { lastCounter: -1 }) !== null;
  }

  /** True only for a fresh, correct code. */
  checkOtp(code) {
    const t = this.ensureTotp();
    const step = verifyTotp(t.secret, code, { lastCounter: t.lastCounter });
    if (step === null) return false;
    t.lastCounter = step;
    if (!t.used) { t.used = true; this.emit('change'); }
    this.#save('totp.json', t);
    return true;
  }

  // ---------- devices ----------
  createDevice({ name, ip, mfa }) {
    const id = crypto.randomBytes(8).toString('hex');
    const secret = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    this.devices.push({ id, hash: sha256(secret), name, createdAt: now, lastSeen: now, lastIp: ip, mfa: !!mfa });
    this.#save('devices.json', this.devices);
    this.emit('device', { type: 'login', name, ip, mfa: !!mfa });
    this.emit('change');
    return `${id}.${secret}`;
  }

  /** The device behind a session cookie. Devices unused for too long no longer count. */
  findDevice(cookie) {
    if (typeof cookie !== 'string') return null;
    const dot = cookie.indexOf('.');
    if (dot <= 0) return null;
    const d = this.devices.find((x) => x.id === cookie.slice(0, dot));
    if (!d || !safeEqual(d.hash, sha256(cookie.slice(dot + 1)))) return null;
    if (Date.now() - d.lastSeen > (d.mfa ? IDLE_LIMIT.internet : IDLE_LIMIT.home)) return null;
    return d;
  }

  touch(device, ip) {
    const now = Date.now();
    if (now - device.lastSeen < 60 * 1000 && device.lastIp === ip) return;
    device.lastSeen = now;
    device.lastIp = ip;
    try { this.#save('devices.json', this.devices); } catch {} // kept in memory; saved again on the next change
  }

  /** An open connection keeps its device "in use", so an attached tablet is never expired mid-session. */
  keepAlive(id) {
    const d = this.devices.find((x) => x.id === id);
    if (!d || Date.now() - d.lastSeen < 10 * 60 * 1000) return; // far below the idle limit, so a rare write is enough
    d.lastSeen = Date.now();
    try { this.#save('devices.json', this.devices); } catch {}
  }

  hasDevice(id) {
    return this.devices.some((d) => d.id === id);
  }

  listDevices() {
    return this.devices.map(({ hash, ...d }) => d);
  }

  revokeDevice(id) {
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => d.id !== id);
    if (this.devices.length === before) return false;
    try { this.#save('devices.json', this.devices); } finally {
      this.emit('revoked', { id });
      this.emit('change');
    }
    return true;
  }

  // ---------- brute-force protection ----------
  isBlocked(ip, peer = ip) {
    const now = Date.now();
    return this.#keys(ip, peer).some(([k]) => (this.failures.get(k)?.blockedUntil ?? 0) > now);
  }

  /**
   * What a failure is counted against: the client address, and the connection it came over. The connection of a
   * tunnel (or of this PC) is loopback and carries everybody, so one person must not be able to fill it for all.
   */
  #keys(ip, peer) {
    const keys = [[rateKey(ip), MAX_FAILURES, ip]];
    if (!/^(::1|127\.|::ffff:127\.)/.test(String(peer))) keys.push([`peer:${rateKey(peer)}`, MAX_PEER_FAILURES, peer]);
    return keys;
  }

  /** Too many wrong authenticator codes overall: internet logins wait, whoever asks. */
  otpLocked() {
    return this.otpFailures.lockedUntil > Date.now();
  }

  /**
   * `ip` is the client as far as we can tell (it can be a forwarded address); `peer` is who actually connected.
   * Counting both means a LAN client that invents addresses still runs into the limit of the connection it uses.
   */
  noteFailure(ip, what, peer = ip) {
    const now = Date.now();
    for (const [key, max, shown] of this.#keys(ip, peer)) {
      let f = this.failures.get(key);
      if (!f || now - f.first > FAILURE_WINDOW) f = { count: 0, first: now, blockedUntil: f && f.blockedUntil > now ? f.blockedUntil : 0 }; // a running block outlasts the counting window
      f.count++;
      this.failures.set(key, f);
      if (f.count >= max && f.blockedUntil <= now) {
        f.blockedUntil = now + BLOCK_TIME;
        this.emit('blocked', { ip: shown, count: f.count, what });
      }
    }

    if (what === 'otp') {
      const o = this.otpFailures;
      if (now - o.first > FAILURE_WINDOW) { o.count = 0; o.first = now; }
      o.count++;
      if (o.count >= MAX_OTP_FAILURES && o.lockedUntil <= now) {
        o.lockedUntil = now + BLOCK_TIME;
        this.emit('blocked', { ip: '여러 주소', count: o.count, what: 'otp' });
      }
    }
  }

  /** Devices unused past their limit can no longer log in; drop them from the file and the device list. */
  #pruneDevices() {
    const now = Date.now();
    const expired = this.devices.filter((d) => now - d.lastSeen > (d.mfa ? IDLE_LIMIT.internet : IDLE_LIMIT.home));
    if (!expired.length) return;
    this.devices = this.devices.filter((d) => !expired.includes(d));
    this.#save('devices.json', this.devices);
    for (const d of expired) this.emit('revoked', { id: d.id });
    this.emit('change');
  }

  #pruneFailures() {
    const now = Date.now();
    for (const [key, f] of this.failures) {
      if (f.blockedUntil < now && now - f.first > FAILURE_WINDOW) this.failures.delete(key);
    }
  }

  close() {
    clearInterval(this.cleanup);
  }
}
