// PadCoding tray app (Windows). Runs the PadCoding server in the background, sits in
// the notification area, and shows a window with pairing QR codes, the second-factor
// setup, signed-in devices and settings.

import {
  app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, dialog, Notification,
  powerSaveBlocker, safeStorage, shell, clipboard,
} from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = app.isPackaged ? path.join(process.resourcesPath, 'server') : path.join(HERE, '..', 'server');
const CONFIG_DIR = path.join(os.homedir(), '.padcoding');
const SETTINGS_FILE = path.join(CONFIG_DIR, 'desktop.json');
const asset = (name) => path.join(HERE, 'assets', name);

const QRCode = createRequire(path.join(SERVER_DIR, 'package.json'))('qrcode');

// Must match build.appId (the installer gives its Start-menu shortcut this ID, and Windows
// shows notifications under that shortcut's name). Dev runs use their own ID so Windows
// never associates the real one with electron.exe.
app.setAppUserModelId(app.isPackaged ? 'com.padcoding.desktop' : 'com.padcoding.desktop.dev');

// One copy only: launching again just opens the window.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(main);
}

// ---------- settings ----------
const defaults = { port: 7681, internet: false, preventSleep: true, namedTokenEnc: '', publicUrl: '' };
let settings = { ...defaults };

function loadSettings() {
  try { settings = { ...defaults, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) }; } catch {}
}

function saveSettings() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), { mode: 0o600 });
}

// The named-tunnel token is a secret: keep it encrypted with Windows DPAPI.
function namedToken() {
  if (!settings.namedTokenEnc) return '';
  try { return safeStorage.decryptString(Buffer.from(settings.namedTokenEnc, 'base64')); } catch { return ''; }
}

function setNamedToken(value) {
  settings.namedTokenEnc = value ? safeStorage.encryptString(value).toString('base64') : '';
}

// ---------- state ----------
let pad = null;
let tray = null;
let win = null;
let quitting = false;
let sleepBlocker = null;

async function main() {
  loadSettings();
  Menu.setApplicationMenu(null);

  const { createPadServer } = await import(pathToFileURL(path.join(SERVER_DIR, 'lib', 'core.js')).href);
  try {
    pad = createPadServer({
      port: settings.port,
      configDir: CONFIG_DIR,
      tunnel: { namedToken: namedToken(), publicUrl: settings.publicUrl },
    });
    await pad.start();
  } catch (e) {
    const busy = e.code === 'EADDRINUSE';
    dialog.showErrorBox('PadCoding를 시작할 수 없습니다', busy
      ? `${settings.port} 포트를 다른 프로그램이 쓰고 있습니다.\nstart-pc.bat 서버 창이 켜져 있다면 닫고 다시 실행하세요.`
      : e.message);
    app.exit(1);
    return;
  }

  pad.events.on('change', pushState);
  pad.events.on('sessions', () => { pushState(); updateSleepBlocker(); });
  pad.events.on('tunnel', () => { pushState(); updateTray(); });
  pad.events.on('device', ({ name, ip, mfa }) => {
    toast('새 기기가 로그인했습니다', `${name} · ${ip}${mfa ? ' · 인터넷(2단계 인증)' : ''}\n모르는 기기라면 PadCoding 창에서 해제하세요.`);
    pushState();
  });
  pad.events.on('blocked', ({ ip, what }) => {
    toast('의심스러운 접속을 차단했습니다', `${ip} 에서 잘못된 ${what === 'otp' ? '인증 코드' : '토큰'}가 반복되어 15분간 차단했습니다.`);
  });

  if (settings.internet) pad.tunnel.start();
  setInterval(updateSleepBlocker, 30 * 1000);

  createTray();
  registerIpc();
  // First run (nobody paired yet): open the window so the QR code is right there.
  if (!process.argv.includes('--hidden') || pad.auth.listDevices().length === 0) showWindow();
}

function toast(title, body) {
  if (Notification.isSupported()) new Notification({ title, body, icon: asset('icon.png') }).show();
}

// Keep the PC awake while a session is working or someone is watching it.
function updateSleepBlocker() {
  const want = settings.preventSleep && pad?.isBusy();
  if (want && sleepBlocker === null) sleepBlocker = powerSaveBlocker.start('prevent-app-suspension');
  if (!want && sleepBlocker !== null) {
    powerSaveBlocker.stop(sleepBlocker);
    sleepBlocker = null;
  }
  updateTray();
}

// ---------- tray ----------
function createTray() {
  tray = new Tray(nativeImage.createFromPath(asset('tray.png')));
  tray.on('click', showWindow);
  updateTray();
}

function updateTray() {
  if (!tray || !pad) return;
  const online = pad.tunnel.state === 'running';
  tray.setImage(nativeImage.createFromPath(asset(online ? 'tray-online.png' : 'tray.png')));
  const sessions = pad.sessions().filter((s) => !s.exited).length;
  const net = { stopped: '꺼짐', starting: '연결 중…', running: '켜짐', error: '다시 연결 중…', missing: 'cloudflared 없음' }[pad.tunnel.state];
  tray.setToolTip(`PadCoding · 세션 ${sessions}개 · 인터넷 접속 ${net}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `PadCoding 실행 중 · 세션 ${sessions}개`, enabled: false },
    { label: `인터넷 접속: ${net}`, enabled: false },
    { type: 'separator' },
    { label: '열기 (접속 QR · 기기 관리)', click: showWindow },
    { label: '인터넷 접속 켜기', type: 'checkbox', checked: settings.internet, click: (i) => setInternet(i.checked) },
    { label: '작업 중에는 PC 절전 막기', type: 'checkbox', checked: settings.preventSleep, click: (i) => setPreventSleep(i.checked) },
    {
      label: 'Windows 시작 시 자동 실행', type: 'checkbox', checked: autoStartEnabled(), enabled: app.isPackaged,
      click: (i) => setAutoStart(i.checked),
    },
    { type: 'separator' },
    { label: '종료', click: quit },
  ]));
}

function showWindow() {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return;
  }
  win = new BrowserWindow({
    width: 980,
    height: 760,
    minWidth: 720,
    minHeight: 560,
    title: 'PadCoding',
    icon: asset('icon.png'),
    backgroundColor: '#16161a',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(HERE, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(HERE, 'ui', 'index.html'));
  // Links (README, Cloudflare dashboard) open in the browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  // Closing the window keeps the server running in the tray.
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
  });
  win.on('closed', () => { win = null; });
}

// ---------- actions ----------
function setInternet(on) {
  settings.internet = on;
  saveSettings();
  if (on) pad.tunnel.start(); else pad.tunnel.stop();
  updateTray();
  pushState();
}

function setPreventSleep(on) {
  settings.preventSleep = on;
  saveSettings();
  updateSleepBlocker();
  pushState();
}

// Windows matches the startup entry by path + args, so query with the same args we set.
const LOGIN_ARGS = ['--hidden'];

function autoStartEnabled() {
  return app.isPackaged && app.getLoginItemSettings({ args: LOGIN_ARGS }).openAtLogin;
}

function setAutoStart(on) {
  if (!app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: on, args: LOGIN_ARGS });
  updateTray();
  pushState();
}

async function quit() {
  const running = pad.sessions().filter((s) => !s.exited).length;
  if (running) {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['종료', '취소'],
      defaultId: 1,
      cancelId: 1,
      title: 'PadCoding 종료',
      message: `실행 중인 세션 ${running}개가 함께 종료됩니다.`,
      detail: '창만 닫으면 서버는 트레이에서 계속 실행됩니다.',
    });
    if (response !== 0) return;
  }
  quitting = true;
  pad.stop();
  tray?.destroy();
  app.exit(0);
}

async function confirm(message, detail, ok) {
  const { response } = await dialog.showMessageBox(win ?? undefined, {
    type: 'warning', buttons: [ok, '취소'], defaultId: 1, cancelId: 1, title: 'PadCoding', message, detail,
  });
  return response === 0;
}

// ---------- window <-> main ----------
const qr = (text) => QRCode.toDataURL(text, { margin: 1, width: 320, color: { dark: '#16161aff', light: '#ffffffff' } });

async function getState() {
  const lan = await Promise.all(pad.lanUrls().map(async (l) => ({ ...l, login: pad.loginUrl(l.url), qr: await qr(pad.loginUrl(l.url)) })));
  const t = pad.totp();
  const url = pad.tunnel.url;
  return {
    token: pad.token,
    lan,
    internet: {
      enabled: settings.internet,
      state: pad.tunnel.state,
      url,
      login: url ? pad.loginUrl(url) : '',
      qr: url ? await qr(pad.loginUrl(url)) : '',
      named: !!namedToken(),
      publicUrl: settings.publicUrl,
    },
    totp: { used: t.used, secret: t.secret, qr: await qr(t.uri) },
    devices: pad.auth.listDevices().sort((a, b) => b.lastSeen - a.lastSeen),
    sessions: pad.sessions().filter((s) => !s.exited).length,
    settings: {
      preventSleep: settings.preventSleep,
      autoStart: autoStartEnabled(),
      canAutoStart: app.isPackaged,
      sleepBlocked: sleepBlocker !== null,
    },
  };
}

let pushTimer = null;
function pushState() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => win?.webContents.send('changed'), 150);
}

function registerIpc() {
  ipcMain.handle('state', getState);
  ipcMain.handle('set-internet', (_e, on) => setInternet(!!on));
  ipcMain.handle('set-prevent-sleep', (_e, on) => setPreventSleep(!!on));
  ipcMain.handle('set-auto-start', (_e, on) => setAutoStart(!!on));
  ipcMain.handle('copy', (_e, text) => clipboard.writeText(String(text)));
  ipcMain.handle('revoke-device', (_e, id) => pad.auth.revokeDevice(String(id)));

  ipcMain.handle('rotate-token', async () => {
    if (!(await confirm('토큰을 재발급할까요?', '모든 기기가 로그아웃되고, 태블릿 앱에서 새 QR을 찍어 다시 추가해야 합니다.', '재발급'))) return false;
    pad.auth.rotateToken();
    return true;
  });

  ipcMain.handle('reset-totp', async () => {
    if (!(await confirm('2단계 인증을 다시 설정할까요?', '인증 앱에 새 항목을 등록해야 하고, 인터넷으로 로그인한 기기는 모두 로그아웃됩니다.', '다시 설정'))) return false;
    pad.auth.resetTotp();
    return true;
  });

  ipcMain.handle('save-tunnel', (_e, { namedToken: tok, publicUrl }) => {
    const url = String(publicUrl || '').trim();
    if (url && !/^https:\/\/[^\s/]+/.test(url)) throw new Error('고정 주소는 https:// 로 시작해야 합니다.');
    if (typeof tok === 'string') setNamedToken(tok.trim());
    // Both fields empty: back to the temporary (quick) tunnel.
    if (!url && !tok) setNamedToken('');
    settings.publicUrl = url;
    saveSettings();
    pad.tunnel.configure({ namedToken: namedToken(), publicUrl: settings.publicUrl });
    pushState();
  });

  // cloudflared is not bundled: install it with winget in a visible console window.
  ipcMain.handle('install-cloudflared', () => {
    spawn('cmd.exe', ['/c', 'start', '"cloudflared 설치"', 'cmd', '/k',
      'winget install --id Cloudflare.cloudflared -e --accept-package-agreements --accept-source-agreements && echo. && echo 설치가 끝났습니다. 이 창을 닫고 PadCoding에서 인터넷 접속을 다시 켜세요.'],
    { detached: true, stdio: 'ignore', windowsHide: false }).unref();
  });
}
