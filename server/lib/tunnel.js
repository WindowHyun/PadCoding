// Cloudflare Tunnel (cloudflared) for internet access.
//  - quick tunnel: free, no account, new https://*.trycloudflare.com URL on every start
//  - named tunnel: token from the Cloudflare dashboard, fixed URL on your own domain
//
// Events: 'state' (stopped|starting|running|error|missing), 'url' (public base URL), 'log' (line)

import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';

const IS_WIN = process.platform === 'win32';

export function findCloudflared(explicit) {
  if (explicit) return explicit;
  const known = IS_WIN
    ? [
        'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
        'C:\\Program Files\\cloudflared\\cloudflared.exe',
        process.env.LOCALAPPDATA && `${process.env.LOCALAPPDATA}\\Microsoft\\WinGet\\Links\\cloudflared.exe`,
      ]
    : ['/usr/local/bin/cloudflared', '/usr/bin/cloudflared'];
  return known.find((p) => p && fs.existsSync(p)) || 'cloudflared';
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

/**
 * A process whose parent is gone (or was replaced by something that is not PadCoding). Used for the pid file of
 * older versions, which was shared by every PadCoding on the PC: a live tunnel of another PadCoding is not ours to stop.
 * Anything unclear counts as "not an orphan".
 */
async function isOrphan(pid) {
  const run = (cmd, args, opts = {}) => new Promise((resolve, reject) =>
    execFile(cmd, args, { encoding: 'utf8', windowsHide: true, ...opts }, (e, out) => (e ? reject(e) : resolve(String(out).trim()))));
  try {
    if (IS_WIN) {
      const ppid = Number(await run('powershell.exe', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').ParentProcessId`], { timeout: 8000 }));
      if (!Number.isInteger(ppid) || ppid <= 0) return false;
      return !/^"(node|electron|padcoding)\.exe"/i.test(await run('tasklist', ['/FI', `PID eq ${ppid}`, '/FO', 'CSV', '/NH']));
    }
    const ppid = Number(await run('ps', ['-o', 'ppid=', '-p', String(pid)]));
    if (ppid <= 1) return true;
    // Re-parented to something that is not PadCoding (a subreaper in a container or proot): also an orphan.
    return !/(^|\/)(node|electron|padcoding)/i.test(await run('ps', ['-o', 'comm=', '-p', String(ppid)]));
  } catch { return false; }
}

/**
 * If PadCoding was killed hard last time, its cloudflared may still be running. The pid file belongs to one
 * server port, and only the process that holds that port gets here (after listen succeeded), so a leftover
 * in it can only be ours. It is only stopped if that PID still is a cloudflared.
 *
 * Without onlyOrphan nothing is awaited before the pid file is removed and the process stopped, so this runs to
 * completion before start() can spawn a new tunnel. Keep it that way (or await it in cleanLeftover).
 */
async function killLeftover(pidFile, { onlyOrphan = false } = {}) {
  let pid;
  try { pid = Number(fs.readFileSync(pidFile, 'utf8').trim().split(/\s+/)[0]); } catch { return; }
  if (!Number.isInteger(pid) || pid <= 0) { try { fs.unlinkSync(pidFile); } catch {} return; }
  if (onlyOrphan && alive(pid)) {
    if (!(await isOrphan(pid))) return; // someone still owns it: leave the file for them
    // The lookup took a while: the file may have been rewritten meanwhile.
    try { if (Number(fs.readFileSync(pidFile, 'utf8').trim().split(/\s+/)[0]) !== pid) return; } catch { return; }
  }
  try { fs.unlinkSync(pidFile); } catch {}
  try {
    if (IS_WIN) {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
      if (!/^"cloudflared\.exe"/i.test(out.trim())) return;
    } else {
      let comm;
      try { comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8'); } // Linux
      catch { comm = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' }); } // macOS and others
      if (!/(^|\/)cloudflared\s*$/.test(comm.trim())) return;
    }
    process.kill(pid);
  } catch {}
}

export class Tunnel extends EventEmitter {
  constructor({ port, target = '127.0.0.1', namedToken = '', publicUrl = '', cloudflared, pidFile = '' } = {}) {
    super();
    this.pidFile = pidFile;
    this.cleaned = false;
    this.port = port;
    this.target = target; // the address cloudflared forwards to: loopback unless the server listens on one specific address
    this.namedToken = namedToken;
    this.fixedUrl = publicUrl.replace(/\/+$/, '');
    this.explicitBin = cloudflared || '';
    this.proc = null;
    this.wanted = false;
    this.state = 'stopped';
    this.url = '';
    this.announced = false;
    this.retryTimer = null;
  }

  get isNamed() { return !!this.namedToken; }

  /** The tunnel is switched on (running, starting or retrying). Everything it carries counts as internet traffic. */
  get active() { return this.wanted; }

  /** Looked up on every start, so a cloudflared installed while PadCoding runs is found. */
  get bin() { return findCloudflared(this.explicitBin); }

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

  /** Once, after the server has its port: a cloudflared left over from a crashed run is stopped, even if the tunnel stays off. */
  cleanLeftover() {
    if (!this.pidFile || this.cleaned) return;
    this.cleaned = true;
    killLeftover(this.pidFile).catch(() => {});
    // Older versions kept one shared tunnel.pid: only a cloudflared that lost its PadCoding is stopped from it.
    // Looking that up can take a moment on Windows, so it waits until the server is up.
    const legacy = path.join(path.dirname(this.pidFile), 'tunnel.pid');
    if (fs.existsSync(legacy)) setTimeout(() => killLeftover(legacy, { onlyOrphan: true }).catch(() => {}), 3000).unref();
  }

  stop() {
    this.wanted = false;
    this.stopped = true;
    clearTimeout(this.retryTimer);
    if (this.proc) try { this.proc.kill(); } catch {}
    if (this.pidFile) try { fs.unlinkSync(this.pidFile); } catch {}
    this.proc = null;
    this.url = '';
    this.announced = false;
    this.#setState('stopped');
  }

  #spawn() {
    const args = this.isNamed
      ? ['tunnel', '--no-autoupdate', 'run']
      : ['tunnel', '--no-autoupdate', '--url', `http://${this.target}:${this.port}`];
    // The tunnel token goes through the environment so it doesn't show in the process list.
    const env = { ...process.env, TUNNEL_TOKEN: this.namedToken };
    delete env.PADCODING_TOKEN;
    delete env.PADCODING_TUNNEL_TOKEN;

    this.#setState('starting');
    this.url = '';
    this.announced = false;
    this.stopped = false;
    const proc = spawn(this.bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.proc = proc;
    if (this.pidFile && proc.pid) try { fs.writeFileSync(this.pidFile, String(proc.pid)); } catch {}
    const recent = [];

    // One parser per stream: a line can arrive split over two chunks, so the unfinished end is kept for the next one.
    const lineParser = () => {
      let carry = '';
      let timer = null;
      const flush = () => {
        clearTimeout(timer);
        if (!carry) return;
        const last = carry;
        carry = '';
        if (this.proc === proc) return onLines([last]);
        if (this.proc === null && !this.stopped) logErrors([last]);
      };
      const onChunk = (buf) => {
        if (this.proc !== null && this.proc !== proc) return; // output of a tunnel that was already replaced
        if (this.proc === null && this.stopped) return; // switched off on purpose: its last words are not news
        clearTimeout(timer);
        const lines = (carry + buf.toString()).split('\n');
        carry = lines.pop().slice(-4096);
        // After it exited its last words still arrive: they explain why, so errors are kept (nothing is announced).
        if (this.proc === proc) onLines(lines); else logErrors(lines);
        if (carry) timer = setTimeout(flush, 1000); // a last line without a newline is still a line
      };
      onChunk.flush = flush;
      return onChunk;
    };
    const logErrors = (lines) => {
      for (const raw of lines) {
        const line = raw.trim().replace(/^\S+Z\s+/, '');
        if (/\bERR\b/.test(line) && !/Cannot determine default/.test(line)) this.emit('log', line);
      }
    };
    const onLines = (lines) => {
      for (const raw of lines) {
        const line = raw.trim().replace(/^\S+Z\s+/, '');
        if (!line) continue;
        recent.push(line);
        if (recent.length > 4) recent.shift();
        const isError = /\bERR\b/.test(line);
        if (isError && !/Cannot determine default/.test(line)) this.emit('log', line);
        // The address only counts when it is announced, never when an error line mentions a cloudflare host.
        if (!isError && !this.isNamed && !this.announced) {
          const m = line.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/);
          if (m) this.#announce(m[0]);
        }
        if (!isError && this.isNamed && !this.announced && /Registered tunnel connection/.test(line)) this.#announce(this.fixedUrl || 'connected');
      }
    };
    for (const stream of [proc.stdout, proc.stderr]) {
      const parse = lineParser();
      stream.on('data', parse);
      stream.on('end', parse.flush);
    }

    proc.on('error', (e) => {
      if (this.proc !== proc) return;
      this.proc = null;
      if (e.code === 'ENOENT') {
        this.wanted = false;
        this.#setState('missing');
      } else {
        this.emit('log', `cloudflared 실행 실패: ${e.message}. 10초 뒤 다시 시도합니다.`);
        this.#setState('error');
        this.retryTimer = setTimeout(() => { if (this.wanted && !this.proc) this.#spawn(); }, 10000);
      }
    });

    proc.on('exit', (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.url = '';
      this.announced = false;
      if (this.pidFile) try { fs.unlinkSync(this.pidFile); } catch {} // it ended: nothing left to clean up after it
      if (!this.wanted) return this.#setState('stopped');
      this.#setState('error');
      this.emit('log', `터널이 종료되었습니다 (코드 ${code}). 10초 뒤 다시 연결합니다.`);
      for (const line of recent) if (!/\bERR\b/.test(line)) this.emit('log', `  ${line}`); // errors were already reported as they came
      this.retryTimer = setTimeout(() => { if (this.wanted && !this.proc) this.#spawn(); }, 10000);
    });
  }

  #announce(url) {
    this.announced = true; // cloudflared reports several connections: announce once per start
    this.url = url === 'connected' ? '' : url;
    this.#setState('running');
    this.emit('url', this.url);
  }
}
