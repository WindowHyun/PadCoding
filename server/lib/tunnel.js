// Cloudflare Tunnel (cloudflared) for internet access.
//  - quick tunnel: free, no account, new https://*.trycloudflare.com URL on every start
//  - named tunnel: token from the Cloudflare dashboard, fixed URL on your own domain
//
// Events: 'state' (stopped|starting|running|error|missing), 'url' (public base URL), 'log' (line)

import fs from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';

const IS_WIN = process.platform === 'win32';

export function findCloudflared(explicit) {
  if (explicit) return explicit;
  const known = IS_WIN
    ? [
        'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
        'C:\\Program Files\\cloudflared\\cloudflared.exe',
        `${process.env.LOCALAPPDATA}\\Microsoft\\WinGet\\Links\\cloudflared.exe`,
      ]
    : ['/usr/local/bin/cloudflared', '/usr/bin/cloudflared'];
  return known.find((p) => p && fs.existsSync(p)) || 'cloudflared';
}

/**
 * If PadCoding was killed hard last time, its cloudflared may still be running.
 * Stop it, but only if that PID still belongs to a cloudflared process.
 */
function killLeftover(pidFile) {
  let pid;
  try { pid = Number(fs.readFileSync(pidFile, 'utf8').trim()); } catch { return; }
  try { fs.unlinkSync(pidFile); } catch {}
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (IS_WIN) {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
      if (!/^"cloudflared\.exe"/i.test(out.trim())) return;
    } else {
      const comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
      if (comm !== 'cloudflared') return;
    }
    process.kill(pid);
  } catch {}
}

export class Tunnel extends EventEmitter {
  constructor({ port, namedToken = '', publicUrl = '', cloudflared, pidFile = '' } = {}) {
    super();
    this.pidFile = pidFile;
    if (pidFile) killLeftover(pidFile);
    this.port = port;
    this.namedToken = namedToken;
    this.fixedUrl = publicUrl.replace(/\/+$/, '');
    this.bin = findCloudflared(cloudflared);
    this.proc = null;
    this.wanted = false;
    this.state = 'stopped';
    this.url = '';
    this.retryTimer = null;
  }

  get isNamed() { return !!this.namedToken; }

  /** Switch between quick and named tunnel; restarts it if it is running. */
  configure({ namedToken = '', publicUrl = '' } = {}) {
    const changed = namedToken !== this.namedToken || publicUrl.replace(/\/+$/, '') !== this.fixedUrl;
    this.namedToken = namedToken;
    this.fixedUrl = publicUrl.replace(/\/+$/, '');
    if (changed && this.wanted) {
      this.stop();
      this.start();
    }
  }

  #setState(state) {
    if (this.state === state) return;
    this.state = state;
    this.emit('state', state);
  }

  start() {
    this.wanted = true;
    if (this.proc) return;
    clearTimeout(this.retryTimer);
    this.#spawn();
  }

  stop() {
    this.wanted = false;
    clearTimeout(this.retryTimer);
    if (this.proc) try { this.proc.kill(); } catch {}
    if (this.pidFile) try { fs.unlinkSync(this.pidFile); } catch {}
    this.proc = null;
    this.url = '';
    this.#setState('stopped');
  }

  #spawn() {
    const args = this.isNamed
      ? ['tunnel', '--no-autoupdate', 'run']
      : ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${this.port}`];
    // The tunnel token goes through the environment so it doesn't show in the process list.
    const env = { ...process.env, TUNNEL_TOKEN: this.namedToken };
    delete env.PADCODING_TOKEN;
    delete env.PADCODING_TUNNEL_TOKEN;

    this.#setState('starting');
    this.url = '';
    const proc = spawn(this.bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.proc = proc;
    if (this.pidFile && proc.pid) try { fs.writeFileSync(this.pidFile, String(proc.pid)); } catch {}
    const recent = [];

    const onData = (buf) => {
      const text = buf.toString();
      for (const raw of text.split('\n')) {
        const line = raw.trim().replace(/^\S+Z\s+/, '');
        if (!line) continue;
        recent.push(line);
        if (recent.length > 4) recent.shift();
        if (/\bERR\b/.test(line) && !/Cannot determine default/.test(line)) this.emit('log', line);
      }
      const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m && !this.url) this.#announce(m[0]);
      if (this.isNamed && !this.url && /Registered tunnel connection/.test(text)) this.#announce(this.fixedUrl || 'connected');
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);

    proc.on('error', (e) => {
      if (this.proc !== proc) return;
      this.proc = null;
      if (e.code === 'ENOENT') {
        this.wanted = false;
        this.#setState('missing');
      } else {
        this.emit('log', `cloudflared 실행 실패: ${e.message}`);
        this.#setState('error');
      }
    });

    proc.on('exit', (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.url = '';
      if (!this.wanted) return this.#setState('stopped');
      this.#setState('error');
      this.emit('log', `터널이 종료되었습니다 (코드 ${code}). 10초 뒤 다시 연결합니다.`);
      for (const line of recent) this.emit('log', `  ${line}`);
      this.retryTimer = setTimeout(() => { if (this.wanted && !this.proc) this.#spawn(); }, 10000);
    });
  }

  #announce(url) {
    this.url = url === 'connected' ? '' : url;
    this.#setState('running');
    this.emit('url', this.url);
  }
}
