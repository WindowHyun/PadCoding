# PadCoding: 태블릿에서 Claude Code 쓰기

태블릿 앱(Android)으로 Claude Code 터미널을 엽니다. 실행 위치는 두 가지입니다.

| 모드 | Claude Code가 도는 곳 | 접속 |
|---|---|---|
| **PC 모드** | Windows PC (트레이 앱) | 같은 Wi-Fi, 또는 Cloudflare 터널·Tailscale로 외부에서 |
| **태블릿 모드** | 태블릿 안 (Termux + Ubuntu) | 앱이 `127.0.0.1`로 접속 |

```
[태블릿 앱] ──WebView(xterm.js)──WebSocket──▶ [PadCoding 서버 (Node)] ──PTY──▶ claude
```

- `desktop/`: Windows 트레이 앱(Electron). 서버를 백그라운드에서 돌리고 접속 QR, 2단계 인증, 기기 관리를 보여줍니다.
- `server/`: 터미널 서버와 웹 화면. 트레이 앱, 명령줄 실행, Termux가 같은 코드를 씁니다.
  - `lib/core.js` 서버 본체, `lib/auth.js` 토큰·기기 세션·2단계 인증, `lib/tunnel.js` Cloudflare 터널
- `app/`: Android 앱. 서버 목록, QR 스캔, 전체 화면 터미널(WebView), 작업 알림.

## 기능

- **QR로 연결**: PC에 뜬 QR을 앱에서 찍으면 서버가 추가됩니다. 인터넷 주소가 바뀌었을 때 다시 찍으면 주소만 갱신됩니다.
- **특수키 툴바**: Esc, Tab, ⇧Tab(모드 전환), Ctrl(한 번 누르면 다음 키와 조합), ^C, 방향키, /, Enter
- **입력창**: 한글이나 여러 줄 프롬프트를 편하게 쓰고 한 번에 보냅니다.
- **작업 폴더 선택**: `Claude Code 시작`, `이전 대화 이어서`(`claude --continue`), `터미널만`
- **세션 유지**: 앱을 닫거나 연결이 끊겨도 서버에서 세션이 계속 돌고, 다시 열면 화면을 이어서 보여줍니다.
- **작업 알림**: Claude Code가 작업을 마치거나 입력을 기다리면 태블릿에 알림이 옵니다. 앱이 백그라운드에 있어도 옵니다(상단에 "연결됨" 알림이 떠 있는 동안). 알림을 누르면 그 세션이 열립니다.
- **PC 절전 방지**: 세션이 일하는 동안(마지막 출력 후 10분까지)과 보는 기기가 연결되어 있는 동안에는 PC가 잠들지 않습니다(트레이 앱). 아무도 쓰지 않으면 PC는 전원 설정대로 잠듭니다.
- **기기 관리**: 로그인한 기기 목록을 보고 개별로 해제할 수 있습니다. 새 기기가 로그인하면 PC에 알림이 뜹니다.
- 글자 크기 조절, 화면 켜짐 유지, 터미널 안의 링크(로그인 URL 등)를 누르면 브라우저로 열기

---

## 1. PC 모드 (트레이 앱)

### 설치
1. Claude Code를 설치하고 PC에서 `claude`를 한 번 실행해 로그인해 둡니다.
2. 설치 파일을 만들어 실행합니다. Node.js가 필요한 건 이 빌드 단계뿐이고, 설치된 앱에는 Node가 포함되어 있습니다.
   ```
   cd desktop
   npm install
   npm run dist          → desktop\dist\PadCoding-Setup-1.0.0.exe
   ```
   `npm run dist`는 먼저 `server` 폴더의 의존성을 `npm ci --omit=dev`로 설치하고 확인한 다음 빌드합니다. 개발 실행(`npm start`)도 `server` 의존성을 먼저 설치합니다.
   서명되지 않은 설치 파일이라 Windows SmartScreen 경고가 뜰 수 있습니다. **추가 정보 → 실행**을 누르세요.
3. `server\allow-firewall.bat`을 **우클릭 → 관리자 권한으로 실행**합니다. 7681 포트를 개인 네트워크(집·회사)의 같은 서브넷과 Tailscale에서만 엽니다. Windows 네트워크 프로필이 "개인"이어야 합니다. 트레이 앱을 처음 켤 때 Windows 방화벽 대화상자가 뜨면 **공용 네트워크는 체크하지 마세요**.

### 사용
- 시작 메뉴에서 **PadCoding**을 실행하면 작업 표시줄 트레이에 아이콘이 생깁니다. 창을 닫아도 서버는 트레이에서 계속 돕니다. 완전히 끄려면 트레이 아이콘 → **종료**를 누르세요.
- **태블릿 연결** 탭의 QR을 앱의 **QR로 추가**로 찍으면 끝입니다.
- **설정** 탭에서 *Windows 시작 시 자동 실행*과 *작업 중 절전 막기*를 켜고 끌 수 있습니다.
- 토큰이 새어 나갔다고 생각되면 **설정 → 토큰 재발급**을 누르세요. 모든 기기가 로그아웃되고, 앱에서 QR을 다시 찍으면 됩니다.

### 외부 인터넷에서 접속 (Cloudflare 터널)
공유기 포트포워딩 없이 `https://` 주소를 만들어 집 밖에서도 접속합니다.

1. cloudflared를 설치합니다. 트레이 앱의 **인터넷 접속** 탭에서 *cloudflared 설치* 버튼을 눌러도 됩니다.
   ```
   winget install --id Cloudflare.cloudflared
   ```
2. **인터넷 접속** 탭에서 스위치를 켭니다.
3. **2단계 인증**을 등록합니다. 같은 탭의 QR을 Google Authenticator, Microsoft Authenticator 같은 인증 앱으로 찍으세요. 이미 "사용 중"으로 나오는데 인증 앱에 등록한 적이 없다면 *2단계 인증 다시 설정*을 눌러 새로 등록하세요.
4. 인터넷 QR을 앱에서 찍고 엽니다. 처음 로그인할 때 인증 앱의 6자리 코드를 입력합니다.

**임시 주소와 고정 주소**
- **임시 주소 (기본)**: 계정이 필요 없지만 PadCoding을 켤 때마다 주소가 바뀝니다. 바뀌면 앱에서 새 QR을 찍으면 주소만 갱신됩니다. Cloudflare가 가동 시간을 보장하지 않고, 짧은 시간에 여러 번 켜면 잠시 제한(429)될 수 있습니다. 이때는 10초마다 자동으로 다시 시도합니다.
- **고정 주소 (권장)**: Cloudflare 계정과 Cloudflare에 연결된 도메인이 필요합니다.
  1. Cloudflare 대시보드 → Zero Trust → Networks → Tunnels → **Create a tunnel** (Cloudflared)에서 터널을 만들고 토큰을 복사합니다.
  2. 같은 터널의 **Public Hostname**에 `pad.내도메인.com` → Service `HTTP` / `localhost:7681`을 추가합니다. 주소는 `localhost`(또는 `127.0.0.1`)로 적는 것을 권장합니다. PC의 집 네트워크 주소로 적어도 인터넷 접속으로 인식하지만, 터널이 켜져 있는 동안에만 방문자 주소 헤더를 믿습니다.
  3. 트레이 앱의 **인터넷 접속 → 고정 주소 사용하기**에 토큰과 주소를 넣고 저장합니다. 토큰은 Windows 암호화(DPAPI)로 저장됩니다. 임시 주소로 돌아가려면 **임시 주소로 돌아가기** 버튼을 누르세요(토큰 칸을 비워 두고 저장하면 저장된 토큰을 그대로 씁니다).

### 외부에서 접속 (Tailscale, 대안)
공개 주소 없이 내 기기끼리만 연결하려면 PC와 태블릿에 [Tailscale](https://tailscale.com)을 설치하고 같은 계정으로 로그인하세요. 트레이 앱의 **태블릿 연결** 탭에 Tailscale QR이 따로 나옵니다.

### 트레이 앱 없이 실행 (명령줄)
Node.js 20 이상이 있으면 콘솔 창으로도 실행할 수 있습니다. 접속 주소와 QR이 콘솔에 출력됩니다.
- `server\start-pc.bat`: 집 네트워크만
- `server\start-pc-internet.bat`: 인터넷 접속(터널)까지

트레이 앱과 같은 포트를 쓰므로 둘을 동시에 켤 수는 없습니다. 콘솔 실행에는 절전 방지가 없으니, 쓰는 동안 Windows 전원 설정에서 절전을 꺼 두세요.

---

## 2. 태블릿 모드 (Termux)

Claude Code는 Android용 빌드가 없습니다. 그래서 Termux 안에 Ubuntu를 깔고 그 안에서 실행합니다. **실험적 기능**이고, 기기에 따라 설치 중에 문제가 생길 수 있습니다.

1. **F-Droid**나 GitHub에서 [Termux](https://github.com/termux/termux-app/releases)를 설치합니다(태블릿은 보통 `arm64-v8a` 파일). Play 스토어 버전은 오래되어 쓰면 안 됩니다.
   - Play 프로텍트 경고가 뜨면 **세부정보 더보기 → 무시하고 설치**를 누릅니다.
   - 설치 후 Termux를 한 번 열어 첫 준비가 끝나고 `$` 프롬프트가 나올 때까지 기다립니다.
2. Termux에서 이 저장소를 받아 설치 스크립트를 실행합니다. 10~20분 걸립니다.
   ```sh
   pkg install -y git
   git clone https://github.com/WindowHyun/PadCoding.git
   bash PadCoding/server/setup-termux.sh
   ```
3. 서버를 켭니다. 출력된 토큰을 복사해 두세요. 서버가 도는 동안 Termux는 닫지 말고 홈 버튼으로 나가세요.
   ```sh
   ~/padcoding-start.sh
   ```
4. PadCoding 앱에서 **+ 이 태블릿 (Termux)**를 누르고 토큰을 붙여 넣은 뒤 엽니다.
5. 처음 Claude Code를 시작하면 로그인 안내가 나옵니다. 링크를 누르면 브라우저가 열리고, 받은 코드는 **입력창**에 붙여 넣어 보내면 됩니다.

**업데이트**: Termux에서 서버를 Ctrl+C로 끄고 아래를 실행합니다. 이미 설치된 부분은 건너뛰고 토큰도 그대로 유지됩니다.
```sh
cd ~/PadCoding && git pull
bash server/setup-termux.sh && ~/padcoding-start.sh
```

> Android가 백그라운드의 Termux를 종료할 수 있습니다. 설정 → 앱 → Termux → 배터리에서 "제한 없음"으로 바꿔 주세요.

---

## 3. 태블릿 앱 설치

배포용은 서명된 **릴리스 빌드**를 씁니다. 디버그 빌드는 USB 디버깅으로 앱 데이터(저장된 토큰)를 꺼낼 수 있어서 개발용으로만 쓰세요.

1. 처음 한 번 서명 키를 만들고, 저장소 최상위에 `keystore.properties`를 둡니다. 이 파일과 키는 git에 올라가지 않습니다.
   ```
   keytool -genkeypair -keystore signing/padcoding-release.jks -alias padcoding -keyalg RSA -keysize 4096 -validity 10000
   ```
   ```properties
   storeFile=signing/padcoding-release.jks
   storePassword=...
   keyAlias=padcoding
   keyPassword=...
   ```
   **키와 비밀번호를 꼭 백업하세요.** 잃어버리면 설치된 앱 위에 업데이트를 설치할 수 없습니다(앱을 지우고 다시 설치해야 함).
2. `gradlew assembleRelease` → `app/build/outputs/apk/release/app-release.apk`를 태블릿에 설치합니다.
3. 앱에서 **QR로 추가**를 누르고 PC의 QR을 찍습니다. 주소를 직접 붙여 넣으려면 **+ 서버 추가**를 쓰세요. 서버를 길게 누르면 수정하거나 삭제할 수 있습니다.
4. 처음 서버를 열 때 알림 권한을 허용하면 작업 알림을 받을 수 있습니다.

브라우저로도 접속할 수 있습니다. 같은 주소를 아무 브라우저에서 열면 됩니다(알림은 앱에서만).

---

## 보안

- 이 서버에 접속하면 PC에서 **아무 명령이나** 실행할 수 있습니다. 그래서 이렇게 지킵니다.
  - **토큰**: 처음 연결(페어링)할 때 씁니다. 로그인하면 기기마다 별도의 세션 키가 발급되고, 기기별로 해제할 수 있습니다. 토큰은 바꾸기 전까지 유효하니 비밀번호처럼 다루세요(QR·복사한 주소에 들어 있습니다. 주소 복사본은 30초 뒤 클립보드에서 지웁니다).
  - **인터넷 접속은 2단계 인증 필수**: 토큰과 인증 앱 코드가 둘 다 맞아야 합니다. 터널이 켜져 있는 동안은 이 PC로 들어오는 모든 연결을(이 PC의 브라우저나 Termux 앱도 인증 코드가 필요해지니, 태블릿 모드에서는 인터넷 접속을 켜지 마세요), 그리고 `X-Forwarded-For` 같은 프록시 헤더가 붙은 연결을 모두 인터넷 접속으로 보고 2단계 인증을 요구합니다. 집에서 받은 세션으로는 인터넷 접속이 되지 않습니다.
  - **무차별 대입 차단**: 같은 주소(IPv6는 /64 대역)에서 틀린 토큰이나 코드가 15분 안에 10번 들어오면 15분간 차단하고 PC에 알립니다. 집 네트워크에서 주소를 계속 바꿔 가며 시도해도 같은 기기에서 15분에 100번 틀리면 그 기기 전체를 막습니다(`localhost`로 연결한 터널의 접속에는 이 연결 단위 차단을 쓰지 않습니다. 한 사람이 모두를 막을 수 있기 때문입니다. 터널을 PC의 집 네트워크 주소로 연결하면 이 차단이 적용됩니다). 인증 코드는 주소와 상관없이 15분에 20번 틀리면 새 인터넷 로그인을 15분간 막습니다(이미 로그인한 기기는 영향받지 않습니다. 토큰이 새어 누군가 일부러 막는 경우를 감수하고 코드 대입을 막는 쪽을 택했습니다).
  - **해제는 즉시 적용**: 기기를 해제하거나 토큰·2단계 인증을 다시 설정하면 그 기기의 열린 터미널 연결도 바로 끊깁니다. 기기는 마지막 사용 후 집에서 90일, 인터넷에서 14일이 지나면 다시 로그인해야 합니다.
  - **브라우저 보호**: 다른 사이트에서 화면을 띄우거나(클릭재킹) 요청·연결을 보내지 못하게 막고(Origin·`Sec-Fetch-Site` 확인, `SameSite=Strict` 쿠키, CSP), 주소가 다른 사이트로 새지 않게 합니다.
  - **접속 기록**: 로그인, 차단, 기기 해제, 세션 시작은 `~/.padcoding/audit.log`에 남습니다(토큰·코드는 제외).
  - `X-PadCoding-Token` 헤더로 접속하는 스크립트용 경로는 기본으로 꺼져 있습니다. 쓰려면 `PADCODING_ALLOW_HEADER_TOKEN=1`을 설정하세요(집 네트워크에서만 되고, 처음 보는 주소가 쓰면 PC에 알립니다. 이 경로의 `POST /api/sessions`는 `Content-Type: application/json`이 필요합니다).
- **태블릿 앱**: 저장된 토큰은 Android 키스토어로 암호화되고, 앱 데이터는 클라우드 백업이나 기기 이전에 포함되지 않습니다. `http://` 주소는 집 네트워크, Tailscale, 이 태블릿에서만 받습니다(인터넷 주소는 `https://`가 필요합니다). 알림 본문은 잠금 화면에 보이지 않습니다.
- 집 네트워크(`http://`) 접속은 암호화되지 않습니다. 밖에서는 Cloudflare 터널(`https://`)이나 Tailscale을 쓰고, 공유기 포트포워딩으로 7681을 직접 열지 마세요. 공용 Wi-Fi에서는 쓰지 마세요. 서버는 기본으로 모든 IPv4 네트워크 인터페이스에서 접속을 받습니다. 터널만 쓴다면 `PADCODING_HOST=127.0.0.1`(명령줄 실행)로 이 PC 안으로 제한할 수 있습니다.
- Cloudflare 터널은 Cloudflare에서 https를 풀었다가 다시 보내므로, 원리상 Cloudflare는 내용을 볼 수 있습니다. 이게 걱정되면 Tailscale을 쓰세요.
- **고정 주소**를 쓰면 로그인 페이지가 인터넷에서 발견될 수 있습니다. Cloudflare Access(이메일·소셜 로그인)를 앞에 두면 한 겹이 더해집니다. 터널 토큰이 새면 Cloudflare 대시보드에서 다시 발급하세요. 저장된 토큰을 읽지 못하면 임시 주소로 바꾸지 않고 인터넷 접속을 켜지 않습니다.
- **알아 둘 한계**
  - 같은 Windows 계정으로 도는 프로그램(PadCoding 세션 안의 Claude Code 포함)은 `~/.padcoding`의 파일과 cloudflared의 환경 변수를 읽을 수 있습니다. Windows 암호화(DPAPI)는 다른 계정만 막습니다. 신뢰할 수 없는 저장소에서는 세션을 열기 전에 내용을 확인하세요.
  - 브라우저로 접속하면 세션 쿠키가 같은 주소의 다른 포트(예: 개발 서버 `:3000`)에도 전달됩니다(쿠키는 포트를 구분하지 않습니다). 태블릿에서는 앱을 쓰세요.
  - 비정상 종료로 남은 `cloudflared.exe`는 다음에 PadCoding을 켤 때 정리됩니다. 정리되지 않고 계속 남아 있으면 작업 관리자에서 종료하세요.
  - cloudflared는 자동 업데이트를 끄고 실행합니다. 가끔 `winget upgrade Cloudflare.cloudflared`로 직접 올리세요. 설치 파일은 코드 서명이 없습니다.
- 서버 데이터는 `C:\Users\<사용자>\.padcoding\`에 있습니다: `token`(토큰), `devices.json`(기기 세션, 해시만 저장), `totp.json`(2단계 인증 비밀키), `desktop.json`(트레이 앱 설정), `audit.log`(접속 기록).

## 서버 옵션 (명령줄 실행)

| 환경 변수 / 인자 | 기본값 | 설명 |
|---|---|---|
| `PADCODING_PORT` / `--port` | 7681 | 포트 |
| `PADCODING_HOST` / `--host` | 0.0.0.0 | 접속을 받을 주소 (`127.0.0.1`이면 이 기기 안에서만) |
| `PADCODING_TOKEN` | 자동 생성 | 접속 토큰 직접 지정 (16자 이상) |
| `PADCODING_CONFIG_DIR` | `~/.padcoding` | 토큰·기기·인증 데이터 위치 |
| `PADCODING_SHELL` | powershell.exe / $SHELL | 세션에서 쓸 셸 |
| `PADCODING_ALLOW_HEADER_TOKEN` | 꺼짐 | `1`이면 집 네트워크에서 `X-PadCoding-Token` 헤더 접속을 허용 (스크립트용) |
| `PADCODING_TUNNEL=1` / `--tunnel` | 꺼짐 | Cloudflare 임시 터널로 외부 접속 열기 |
| `PADCODING_TUNNEL_TOKEN` | 없음 | 고정 주소 터널 토큰 (설정하면 터널이 자동으로 켜짐) |
| `PADCODING_PUBLIC_URL` | 없음 | 고정 주소 (콘솔에 접속 주소로 표시) |
| `PADCODING_CLOUDFLARED` | 자동 탐색 | cloudflared 실행 파일 경로 |

---

## APK 빌드 (GitHub Actions)

`.github/workflows/android-apk.yml`이 APK를 만듭니다.

- **언제**: `main`에 앱 코드가 푸시될 때, `v1.0.0` 같은 태그를 푸시할 때, 또는 Actions 탭 → **Build Android APK** → **Run workflow**(브랜치 선택 가능)
- **결과**: 실행 화면 아래쪽 **Artifacts**의 `PadCoding-apk`(30일 보관). 태그로 실행하면 GitHub Release에도 붙습니다.
- **debug APK**는 항상 만들어집니다. 바로 설치할 수 있지만 디버그 키로 서명됩니다.
- **서명된 release APK**는 아래 저장소 시크릿을 등록하면 함께 만들어집니다 (Settings → Secrets and variables → Actions).

  | 시크릿 | 값 |
  |---|---|
  | `ANDROID_KEYSTORE_BASE64` | `base64 -w0 release.jks` 결과 |
  | `ANDROID_KEYSTORE_PASSWORD` | 키스토어 비밀번호 |
  | `ANDROID_KEY_ALIAS` | 키 별칭 |
  | `ANDROID_KEY_PASSWORD` | 키 비밀번호 |

  release APK를 한 번 설치한 뒤에는 항상 같은 키스토어로 서명해야 업데이트 설치가 됩니다.
