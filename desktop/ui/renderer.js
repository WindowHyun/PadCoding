'use strict';

const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };

let state = null;
let tokenShown = false;
let secretShown = false;

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2500);
}

function ago(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return '방금';
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  return `${Math.floor(s / 86400)}일 전`;
}

// ---------- tabs ----------
for (const b of document.querySelectorAll('nav button')) {
  b.onclick = () => {
    for (const x of document.querySelectorAll('nav button')) x.classList.toggle('on', x === b);
    for (const sec of document.querySelectorAll('main section')) sec.hidden = sec.id !== `tab-${b.dataset.tab}`;
  };
}

function qrCard(label, url, qr) {
  const copy = el('button', { className: 'ghost small', textContent: '주소 복사' });
  copy.onclick = async () => { await window.pad.copy(url); toast('토큰이 포함된 주소를 복사했습니다. 30초 뒤 클립보드에서 지워집니다'); };
  return el('div', { className: 'qr' },
    el('img', { src: qr, alt: `${label} 접속 QR` }),
    el('div', { className: 'label', textContent: label }),
    el('div', { className: 'url', textContent: url.replace(/token=.*/, 'token=••••') }),
    copy);
}

const NET_STATE = {
  stopped: '꺼져 있습니다.',
  starting: '터널을 여는 중입니다…',
  running: '켜져 있습니다. 아래 QR을 앱에서 찍으세요. (로그인할 때 인증 앱 코드가 필요합니다)',
  error: '연결이 끊겨 다시 연결하는 중입니다…',
  missing: 'cloudflared를 찾을 수 없습니다.',
};

// ---------- render ----------
function render() {
  if (!state) return; // the first state has not arrived yet
  const s = state;
  const online = s.internet.state === 'running';
  $('#status').replaceChildren(
    el('span', {}, el('span', { className: 'dot ok' }), '서버 실행 중'),
    el('span', {}, `세션 ${s.sessions}개`),
    el('span', {}, el('span', { className: `dot ${online ? 'ok' : s.internet.enabled ? 'warn' : ''}` }), `인터넷 ${online ? '켜짐' : s.internet.enabled && s.internet.state !== 'missing' ? '연결 중' : s.internet.state === 'missing' ? 'cloudflared 없음' : '꺼짐'}`),
    ...(s.settings.sleepBlocked ? [el('span', {}, '절전 막는 중')] : []),
  );

  // Home network
  const lan = s.lan.filter((l) => !l.tailscale);
  const tail = s.lan.filter((l) => l.tailscale);
  $('#lan').replaceChildren(
    ...lan.map((l) => qrCard(`집 네트워크 (${l.name})`, l.login, l.qr)),
    ...tail.map((l) => qrCard('Tailscale', l.login, l.qr)),
  );
  if (!s.lan.length) $('#lan').replaceChildren(el('p', { className: 'note', textContent: '네트워크에 연결되어 있지 않습니다.' }));
  $('#token').textContent = tokenShown ? s.token : '••••••••••••••••••••••••';
  $('#show-token').textContent = tokenShown ? '숨기기' : '보기';

  // Internet
  $('#internet-on').checked = s.internet.enabled && !s.internet.tokenLost && s.internet.state !== 'missing'; // nothing runs while the token cannot be read
  let msg = NET_STATE[s.internet.state] || '';
  if (s.internet.state === 'running' && !s.internet.url) msg = 'Cloudflare 터널이 연결되었습니다. 지정한 고정 주소로 접속하세요.';
  if (s.internet.state === 'running' && s.internet.url && !s.internet.named) msg += ' 임시 주소라서 PadCoding을 다시 켜면 바뀝니다. 바뀌면 앱에서 QR을 다시 찍으면 주소만 갱신됩니다.';
  $('#internet-state').textContent = msg;
  $('#missing').hidden = s.internet.state !== 'missing';
  $('#token-lost').hidden = !s.internet.tokenLost;
  const logs = s.internet.logs || [];
  $('#tunnel-log').hidden = logs.length === 0;
  $('#tunnel-log').textContent = logs.join('\n');
  $('#internet-qr').replaceChildren(...(s.internet.qr ? [qrCard('인터넷', s.internet.login, s.internet.qr)] : []));
  $('#totp-setup').hidden = s.totp.used;
  $('#totp-done').hidden = !s.totp.used;
  $('#totp-qr').src = s.totp.qr;
  $('#totp-secret').textContent = secretShown ? s.totp.secret : '••••••••••••••••';
  $('#show-secret').textContent = secretShown ? '숨기기' : '보기';
  if (document.activeElement !== $('#public-url')) $('#public-url').value = s.internet.publicUrl || '';
  $('#named-token').placeholder = s.internet.named ? '저장됨 (바꾸려면 새 토큰 입력)' : '터널 토큰';

  // Devices
  const list = $('#devices');
  list.replaceChildren();
  if (!s.devices.length) list.append(el('p', { className: 'note', textContent: '아직 로그인한 기기가 없습니다.' }));
  for (const d of s.devices) {
    const btn = el('button', { className: 'ghost', textContent: '해제' });
    btn.onclick = async () => { try { toast((await window.pad.revokeDevice(d.id)) ? `${d.name} 접속을 해제했습니다` : '이미 해제된 기기입니다'); refresh(); } catch (e) { toast(`해제하지 못했습니다: ${failMsg(e)}`); } };
    list.append(el('div', { className: 'device' },
      el('div', { className: 'info' },
        el('div', {}, d.name, ...(d.mfa ? [el('span', { className: 'tag', textContent: '인터넷' })] : [])),
        el('div', { className: 'sub', textContent: `${d.lastIp || ''} · 마지막 접속 ${ago(d.lastSeen)} · 처음 로그인 ${new Date(d.createdAt).toLocaleString()}` })),
      btn));
  }

  // Settings
  $('#auto-start').checked = s.settings.autoStart;
  $('#auto-start').disabled = !s.settings.canAutoStart;
  $('#auto-start-note').textContent = s.settings.canAutoStart
    ? '로그인하면 트레이에서 조용히 시작합니다.'
    : '설치된 PadCoding에서만 설정할 수 있습니다 (개발 실행 중).';
  $('#prevent-sleep').checked = s.settings.preventSleep;
  $('#sleep-note').textContent = `세션이 일하는 동안 PC가 잠들어 연결이 끊기지 않게 합니다.${s.settings.sleepBlocked ? ' (지금 절전을 막고 있습니다)' : ''}`;
}

let refreshSeq = 0;
async function refresh() {
  const mine = ++refreshSeq;
  try {
    const next = await window.pad.state();
    if (mine !== refreshSeq) return; // a newer refresh was started: do not let this older answer overwrite it
    state = next;
    render();
  } catch (e) {
    toast('상태를 불러오지 못했습니다. 잠시 뒤 다시 시도합니다.');
  }
}

// ---------- actions ----------
$('#show-token').onclick = () => { tokenShown = !tokenShown; render(); };
$('#copy-token').onclick = async () => { if (!state) return; await window.pad.copy(state.token); toast('토큰을 복사했습니다. 30초 뒤 클립보드에서 지워집니다'); };
$('#show-secret').onclick = () => { secretShown = !secretShown; render(); };
const guarded = (fn) => async (e) => { try { await fn(e); } catch (err) { toast(failMsg(err)); refresh(); } };
$('#internet-on').onchange = guarded((e) => window.pad.setInternet(e.target.checked));
$('#install-cf').onclick = guarded(() => window.pad.installCloudflared());
const failMsg = (e) => String(e && e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
$('#reset-totp').onclick = async () => { try { if (await window.pad.resetTotp()) toast('인증 앱에 새 QR을 등록하세요'); } catch (e) { toast(`다시 설정하지 못했습니다: ${failMsg(e)}`); } };
$('#rotate').onclick = async () => { try { if (await window.pad.rotateToken()) toast('토큰을 재발급했습니다. 앱에서 QR을 다시 찍으세요'); } catch (e) { toast(`재발급하지 못했습니다: ${failMsg(e)}`); } };
$('#auto-start').onchange = guarded((e) => window.pad.setAutoStart(e.target.checked));
$('#prevent-sleep').onchange = guarded((e) => window.pad.setPreventSleep(e.target.checked));
$('#reset-tunnel').onclick = async () => {
  try {
    await window.pad.saveTunnel({ reset: true });
    $('#named-token').value = '';
    $('#public-url').value = '';
    $('#tunnel-msg').textContent = '임시 주소를 쓰도록 되돌렸습니다.';
  } catch (e) {
    $('#tunnel-msg').textContent = String(e.message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  }
};
$('#save-tunnel').onclick = async () => {
  try {
    const tok = $('#named-token').value;
    const url = $('#public-url').value.trim();
    await window.pad.saveTunnel({ namedToken: tok || undefined, publicUrl: url });
    $('#named-token').value = '';
    $('#tunnel-msg').textContent = !url && (tok || (state && state.internet.named))
      ? '저장했습니다. 고정 주소가 비어 있어 접속 QR을 만들 수 없습니다. 임시 주소를 쓰려면 “임시 주소로 돌아가기”를 누르세요.'
      : '저장했습니다.';
  } catch (e) {
    $('#tunnel-msg').textContent = String(e.message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  }
};

window.pad.onChange(refresh);
setInterval(refresh, 30000); // keep "n분 전" fresh
refresh();
