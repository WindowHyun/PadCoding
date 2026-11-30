// Runs before `npm start` and `npm run dist`. The installer copies ../server/node_modules, so it has to be
// there. `--prod` (dist) installs what the lockfile says, without dev tools;
// otherwise the install only happens when something is missing, so starting works offline.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const server = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server');
const needed = ['qrcode', 'ws', 'node-pty', '@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-web-links'];
const missing = () => needed.filter((m) => !fs.existsSync(path.join(server, 'node_modules', ...m.split('/'))));
const prod = process.argv.includes('--prod');

if (prod || missing().length) {
  // `install` (not `ci`): a failed or offline run must not wipe what is already in server/node_modules.
  const args = ['install', '--no-audit', '--no-fund', ...(prod ? ['--omit=dev'] : [])];
  const r = spawnSync('npm', args, { cwd: server, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) {
    console.error('server 의존성을 설치하지 못했습니다. server 폴더에서 npm install을 직접 실행해 보세요.');
    process.exit(1);
  }
}
const still = missing();
if (still.length) {
  console.error(`server/node_modules에 ${still.join(', ')}이(가) 없습니다.`);
  process.exit(1);
}
console.log('server 의존성 확인 완료');
