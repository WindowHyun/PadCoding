// PadCoding server, command-line version.
//   node server.js [--port 7681] [--host 0.0.0.0] [--tunnel]
// The Windows tray app (desktop/) runs the same core without a console.

import os from 'node:os';
import path from 'node:path';
import QRCode from 'qrcode';
import { createPadServer } from './lib/core.js';

function argValue(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const namedToken = process.env.PADCODING_TUNNEL_TOKEN || '';
const wantTunnel = process.argv.includes('--tunnel') || process.env.PADCODING_TUNNEL === '1' || !!namedToken;

let pad;
try {
  pad = createPadServer({
    port: Number(argValue('port') ?? process.env.PADCODING_PORT ?? 7681),
    host: argValue('host') ?? process.env.PADCODING_HOST ?? '0.0.0.0',
    configDir: process.env.PADCODING_CONFIG_DIR || path.join(os.homedir(), '.padcoding'),
    envToken: process.env.PADCODING_TOKEN || '',
    shell: process.env.PADCODING_SHELL || '',
    allowHeaderToken: process.env.PADCODING_ALLOW_HEADER_TOKEN === '1',
    tunnel: {
      namedToken,
      publicUrl: process.env.PADCODING_PUBLIC_URL || '',
      cloudflared: process.env.PADCODING_CLOUDFLARED || '',
    },
  });
} catch (e) {
  console.error(`\n시작할 수 없습니다: ${e.message}\n`);
  process.exit(1);
}

const qr = (text) => QRCode.toString(text, { type: 'terminal', small: true });

pad.events.on('log', (line) => console.warn(line));
pad.events.on('blocked', ({ ip, what }) =>
  console.warn(`[보안] ${ip} 에서 잘못된 ${what === 'otp' || what === 'replay' ? '인증 코드' : '토큰'}가 반복되어 15분간 차단합니다.`));
pad.events.on('device', ({ type, name, ip, mfa }) => console.log(type === 'header-token'
  ? `[접속] 토큰 헤더로 접속: ${ip} (기기 목록에 남지 않습니다. 모르는 접속이면 토큰을 재발급하세요)`
  : `[접속] 새 기기 로그인: ${name} (${ip}${mfa ? ', 인터넷 + 2단계 인증' : ''})`));
pad.events.on('notify', ({ name, message }) => console.log(`[알림] ${name}: ${message}`));

// A bad request or socket must never take the sessions down with it.
// Sessions are worth keeping alive through one-off errors, but a loop of them means something is broken: stop.
const crashes = [];
process.on('uncaughtException', (e) => {
  console.error(`[오류] 처리되지 않은 예외: ${e.stack || e.message}`);
  const now = Date.now();
  crashes.push(now);
  while (crashes.length && now - crashes[0] > 10 * 60 * 1000) crashes.shift();
  if (crashes.length >= 5) {
    console.error('[오류] 10분 안에 5번 반복되어 서버를 종료합니다.');
    try { pad.stop(); } catch {} // sessions and the tunnel go down with it
    process.exit(1);
  }
});
process.on('unhandledRejection', (e) => console.error(`[오류] 처리되지 않은 거부: ${e?.stack || e}`));

let announced = false;
let announcedUrl = null;
pad.events.on('tunnel', async ({ state, url }) => {
  if (state === 'stopped') { announced = false; announcedUrl = null; } // switched off and on again: announce again
  if (state === 'starting') console.log('Cloudflare 터널을 여는 중...');
  if (state === 'missing') {
    console.error('\n[터널] cloudflared를 찾을 수 없습니다. 설치 후 다시 실행하세요:');
    console.error('  winget install --id Cloudflare.cloudflared\n');
  }
  if (state !== 'running') return;
  if (announced && url === announcedUrl) return; // an empty url (named tunnel without a public address) is announced once too
  announced = true;
  announcedUrl = url;
  console.log('\n==================== 외부 접속 ====================');
  if (url) {
    console.log('인터넷 어디서든 아래 주소로 접속할 수 있습니다 (앱에서 QR을 찍어도 됩니다):');
    console.log(`  ${pad.loginUrl(url)}`);
    console.log(await qr(pad.loginUrl(url)));
    if (!pad.tunnel.isNamed) console.log('(임시 주소라서 서버를 다시 켜면 바뀝니다.)');
  } else {
    console.log('Cloudflare 터널이 연결되었습니다. Cloudflare에서 지정한 주소로 접속하세요.');
  }
  const t = pad.totp();
  if (!t.used) {
    console.log('\n인터넷 접속에는 2단계 인증이 필요합니다. 인증 앱(Google Authenticator 등)으로');
    console.log('아래 QR을 찍어 등록하세요. 등록 후 처음 로그인하면 이 안내는 더 나오지 않습니다.');
    console.log(await qr(t.uri));
    console.log(`  (직접 입력: ${t.secret})`);
  } else {
    console.log('2단계 인증: 사용 중');
  }
  console.log('===================================================\n');
});

try {
  await pad.start();
} catch (e) {
  console.error(`\n시작할 수 없습니다: ${e.code === 'EADDRINUSE' ? `${pad.port} 포트를 이미 다른 프로그램이 쓰고 있습니다` : e.message}\n`);
  process.exit(1);
}

console.log('\nPadCoding 서버가 실행 중입니다.\n');
console.log(`토큰: ${pad.token}\n`);
console.log('태블릿 앱에 아래 주소를 붙여 넣거나 QR을 찍으세요:');
const lans = pad.lanUrls();
for (const { name, url, tailscale } of lans) {
  console.log(`  ${pad.loginUrl(url)}  (${tailscale ? 'Tailscale' : name})`);
}
const primary = lans.find((l) => !l.tailscale) || lans[0];
if (primary) console.log(await qr(pad.loginUrl(primary.url)));
console.log('종료하려면 Ctrl+C를 누르세요.\n');

if (wantTunnel) pad.tunnel.start();

function shutdown() {
  pad.stop();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
