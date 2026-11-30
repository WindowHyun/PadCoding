// Runs before `npm run dist`: the installer copies ../server/node_modules, so it has to be there
// (and only what the server needs, no dev tools).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const server = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server');
const r = spawnSync('npm', ['ci', '--omit=dev'], { cwd: server, stdio: 'inherit', shell: process.platform === 'win32' });
if (r.status !== 0) {
  console.error('server 의존성을 설치하지 못했습니다. server 폴더에서 npm ci를 직접 실행해 보세요.');
  process.exit(1);
}
for (const mod of ['qrcode', 'ws', 'node-pty', '@xterm/xterm']) {
  if (!fs.existsSync(path.join(server, 'node_modules', ...mod.split('/')))) {
    console.error(`server/node_modules에 ${mod}이(가) 없습니다.`);
    process.exit(1);
  }
}
console.log('server 의존성 확인 완료');
