// Runs before `npm start` and `npm run dist`. The installer copies ../server/node_modules, so it has to be
// there. `--prod` (dist) always installs exactly what package-lock.json says, without dev tools; otherwise the
// install only happens when something is missing, so starting works offline.
// The install happens in a temporary folder and replaces server/node_modules only when it succeeded, so a failed
// or offline run never leaves the server without its dependencies.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const server = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server');
const needed = ['qrcode', 'ws', 'node-pty', '@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-web-links', '@kfonts/d2coding'];
const missing = () => needed.filter((m) => !fs.existsSync(path.join(server, 'node_modules', ...m.split('/'))));
const prod = process.argv.includes('--prod');

/** An install that cannot be done (offline, folder in use) only stops a release build, or a start with nothing installed. */
function giveUp(message) {
  if (prod || missing().length) { // a release build must not quietly ship whatever happens to be installed
    console.error(message);
    process.exit(1);
  }
  console.warn(`${message} 이미 설치된 server/node_modules를 그대로 씁니다.`);
}

function install() {
  const tmp = path.join(server, '.deps-tmp');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp);
  for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(server, f), path.join(tmp, f));
  const r = spawnSync('npm', ['ci', '--no-audit', '--no-fund', ...(prod ? ['--omit=dev'] : [])], { cwd: tmp, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) {
    fs.rmSync(tmp, { recursive: true, force: true });
    return giveUp('server 의존성을 설치하지 못했습니다.');
  }
  // Swap by renaming, so the old folder can be put back if something (a running server, a virus scanner) holds it.
  const live = path.join(server, 'node_modules');
  const aside = path.join(tmp, 'old-node_modules');
  try {
    if (fs.existsSync(live)) fs.renameSync(live, aside);
    try {
      fs.renameSync(path.join(tmp, 'node_modules'), live);
    } catch (e) {
      if (fs.existsSync(aside)) fs.renameSync(aside, live);
      throw e;
    }
  } catch (e) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    return giveUp(`server/node_modules를 바꾸지 못했습니다. 실행 중인 PadCoding 서버를 끄고 다시 시도하세요. (${e.code || e.message})`);
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {
    console.warn(`임시 폴더(${tmp})를 지우지 못했습니다. 다음 실행 때 지워집니다. (${e.code || e.message})`);
  }
}

if (prod || missing().length) install();
const still = missing();
if (still.length) {
  console.error(`server/node_modules에 ${still.join(', ')}이(가) 없습니다.`);
  process.exit(1);
}
console.log('server 의존성 확인 완료');
