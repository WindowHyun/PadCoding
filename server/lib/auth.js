// Authentication state for one PadCoding server:
//  - the access token (pairing secret, kept in <configDir>/token)
//  - per-device login sessions (cookie pc_sid = "<id>.<secret>", revocable)
//  - the TOTP secret used as a second factor for internet (tunnel) logins
//  - brute-force protection per client IP

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { generateSecret, verifyTotp } from './totp.js';

const MIN_TOKEN_LENGTH = 16;
const MAX_FAILURES = 10;
const FAILURE_WINDOW = 15 * 60 * 1000;
const BLOCK_TIME = 15 * 60 * 1000;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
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
    this.cleanup = setInterval(() => this.#pruneFailures(), 60 * 1000);
    this.cleanup.unref();
  }

  // ---------- storage ----------
  #file(name) { return path.join(this.dir, name); }

  #load(name, fallback) {
    try { return JSON.parse(fs.readFileSync(this.#file(name), 'utf8')); } catch { return fallback; }
  }

  #save(name, value) {
    fs.writeFileSync(this.#file(name), JSON.stringify(value, null, 2), { mode: 0o600 });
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

  /** New token; every device has to pair again. */
  rotateToken() {
    if (this.fixedToken) throw new Error('PADCODING_TOKEN으로 지정한 토큰은 여기서 바꿀 수 없습니다.');
    this.token = this.#newToken();
    this.devices = [];
    this.#save('devices.json', this.devices);
    this.emit('change');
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
    this.#save('devices.json', this.devices);
    const t = this.ensureTotp();
    this.emit('change');
    return t;
  }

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

  findDevice(cookie) {
    if (typeof cookie !== 'string') return null;
    const dot = cookie.indexOf('.');
    if (dot <= 0) return null;
    const d = this.devices.find((x) => x.id === cookie.slice(0, dot));
    return d && safeEqual(d.hash, sha256(cookie.slice(dot + 1))) ? d : null;
  }

  touch(device, ip) {
    const now = Date.now();
    if (now - device.lastSeen < 60 * 1000 && device.lastIp === ip) return;
    device.lastSeen = now;
    device.lastIp = ip;
    this.#save('devices.json', this.devices);
  }

  listDevices() {
    return this.devices.map(({ hash, ...d }) => d);
  }

  revokeDevice(id) {
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => d.id !== id);
    if (this.devices.length === before) return false;
    this.#save('devices.json', this.devices);
    this.emit('change');
    return true;
  }

  // ---------- brute-force protection ----------
  isBlocked(ip) {
    const f = this.failures.get(ip);
    return !!f && f.blockedUntil > Date.now();
  }

  noteFailure(ip, what) {
    const now = Date.now();
    let f = this.failures.get(ip);
    if (!f || now - f.first > FAILURE_WINDOW) f = { count: 0, first: now, blockedUntil: 0 };
    f.count++;
    this.failures.set(ip, f);
    if (f.count === MAX_FAILURES) {
      f.blockedUntil = now + BLOCK_TIME;
      this.emit('blocked', { ip, count: f.count, what });
    }
  }

  #pruneFailures() {
    const now = Date.now();
    for (const [ip, f] of this.failures) {
      if (f.blockedUntil < now && now - f.first > FAILURE_WINDOW) this.failures.delete(ip);
    }
  }

  close() {
    clearInterval(this.cleanup);
  }
}
