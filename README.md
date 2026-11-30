# PadCoding: 태블릿에서 Claude Code 쓰기

태블릿 앱(Android)으로 Claude Code 터미널을 엽니다. 실행 위치는 두 가지입니다.

| 모드 | Claude Code가 도는 곳 | 접속 |
|---|---|---|
| **PC 모드** | Windows PC | 같은 Wi-Fi, 또는 Cloudflare 터널·Tailscale로 외부에서 |
| **태블릿 모드** | 태블릿 안 (Termux + Ubuntu) | 앱이 `127.0.0.1`로 접속 |

```
[태블릿 앱] ──WebView(xterm.js)──WebSocket──▶ [PadCoding 서버 (Node)] ──PTY──▶ claude
```

- `app/`: Android 앱. 서버 목록 화면과 전체 화면 터미널(WebView)로 되어 있습니다.
- `server/`: 터미널 서버와 웹 화면(세션 목록, 폴더 선택, 특수키 툴바). PC와 태블릿이 같은 코드를 씁니다.

## 기능

- **특수키 툴바**: Esc, Tab, ⇧Tab(모드 전환), Ctrl(한 번 누르면 다음 키와 조합), ^C, 방향키, /, Enter
- **입력창**: 한글이나 여러 줄 프롬프트를 편하게 쓰고 한 번에 보냅니다. 화면 키보드로 터미널에 바로 한글을 치면 조합이 깨질 수 있어서 넣은 기능입니다.
- **작업 폴더 선택**: 폴더를 탐색해서 고른 뒤 `Claude Code 시작`, `이전 대화 이어서`(`claude --continue`), `터미널만` 중 하나로 실행합니다. 최근 폴더도 기억합니다.
- **세션 유지**: 앱을 닫거나 Wi-Fi가 끊겨도 서버에서 세션이 계속 돕니다. 다시 열면 자동으로 다시 붙고, 최근 화면을 다시 보여줍니다. 세션 여러 개를 동시에 돌릴 수 있습니다.
- 글자 크기 조절(A− / A+), 화면 켜짐 유지, 화면 회전이나 키보드 연결 시에도 끊기지 않음

---

## 1. PC 모드

### PC 설정 (한 번만)
1. Node.js 20 이상과 Claude Code를 설치하고, PC에서 `claude`를 한 번 실행해 로그인해 둡니다.
2. `server\allow-firewall.bat`을 **우클릭 → 관리자 권한으로 실행**합니다. 7681 포트를 집이나 회사 같은 개인 네트워크에서만 엽니다.

### 실행
`server\start-pc.bat`을 더블클릭합니다. 처음 실행할 때는 패키지를 자동으로 설치합니다. 창에 이런 주소가 나옵니다.
```
http://192.168.0.10:7681/?token=AbCd...
```
**토큰은 비밀번호와 같습니다.** 다른 사람에게 보여주지 마세요. 토큰은 `C:\Users\<사용자>\.padcoding\token`에 저장되고, 이 파일을 지우면 새 토큰이 만들어집니다.

### 외부 인터넷에서 접속 (Cloudflare Tunnel)
PC에서 Cloudflare 터널을 함께 열어 `https://` 주소를 만듭니다. 공유기 포트포워딩은 필요 없고, 통신은 HTTPS로 암호화됩니다.

1. cloudflared를 한 번 설치합니다.
   ```
   winget install --id Cloudflare.cloudflared
   ```
2. `server\start-pc.bat` 대신 **`server\start-pc-internet.bat`**을 실행합니다.
3. 서버 창의 `외부 접속` 상자에 나온 주소를 앱에 추가합니다.
   ```
   https://xxxx-xxxx.trycloudflare.com/?token=AbCd...
   ```

**임시 주소와 고정 주소**
- **임시 주소 (기본)**: 계정이 필요 없지만 서버를 켤 때마다 주소가 바뀝니다. 바뀌면 앱에서 서버를 길게 눌러 주소를 수정하세요. Cloudflare가 가동 시간을 보장하지 않고, 짧은 시간에 여러 번 켜면 잠시 제한(429)될 수 있습니다. 이때는 서버가 10초마다 자동으로 다시 시도합니다.
- **고정 주소 (권장)**: Cloudflare 계정과 Cloudflare에 연결된 도메인이 필요합니다.
  1. Cloudflare 대시보드 → Zero Trust → Networks → Tunnels → **Create a tunnel** (Cloudflared)에서 터널을 만들고 토큰을 복사합니다.
  2. 같은 터널의 **Public Hostname**에 `pad.내도메인.com` → Service `HTTP` / `localhost:7681`을 추가합니다.
  3. `start-pc-internet.bat`을 메모장으로 열어 `PADCODING_TUNNEL_TOKEN`, `PADCODING_PUBLIC_URL` 두 줄의 `::`를 지우고 값을 넣습니다.

**인터넷에 열 때의 보안**
- 토큰이 유일한 열쇠입니다. 같은 IP에서 틀린 토큰이 15분 안에 10번 들어오면 그 IP를 15분간 차단합니다.
- 토큰이 새어 나갔다고 생각되면 `C:\Users\<사용자>\.padcoding\token`을 지우고 서버를 다시 켜세요. 기존 연결은 모두 막힙니다.
- 더 강하게 지키려면 고정 주소 터널에 Cloudflare Access(이메일 인증 등)를 추가로 걸 수 있습니다.

### 외부에서 접속 (Tailscale, 대안)
공개 주소 없이 내 기기끼리만 연결하고 싶다면 Tailscale을 쓸 수 있습니다.
1. PC와 태블릿에 [Tailscale](https://tailscale.com)을 설치하고 같은 계정으로 로그인합니다.
2. 서버를 다시 켜면 `100.x.x.x` 주소가 `(Tailscale: 외부에서 접속)`이라고 표시됩니다. 이 주소를 앱에 추가하세요.

> PC가 절전 모드로 들어가면 접속이 끊깁니다. 외부에서 쓰려면 Windows 전원 설정에서 절전을 끄세요.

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
3. 서버를 켜고 Claude Code에 로그인합니다.
   ```sh
   ~/padcoding-start.sh
   ```
   출력된 토큰을 복사해 둡니다. 서버가 도는 동안 Termux는 닫지 말고 홈 버튼으로 나가세요.
4. PadCoding 앱에서 **+ 이 태블릿 (Termux)**를 누르고 토큰을 붙여 넣은 뒤 엽니다. 처음 Claude Code를 시작하면 로그인 안내가 나옵니다.
5. 로그인 화면의 링크를 누르면 브라우저가 열립니다. 로그인 후 받은 코드는 **입력창**에 붙여 넣어 보내면 됩니다.

**업데이트**: Termux에서 서버를 Ctrl+C로 끄고 아래를 실행합니다. 다시 실행해도 이미 설치된 부분은 건너뛰고, 토큰도 그대로 유지됩니다.
```sh
cd ~/PadCoding && git pull
bash server/setup-termux.sh && ~/padcoding-start.sh
```

> Android가 백그라운드의 Termux를 종료할 수 있습니다. 설정 → 앱 → Termux → 배터리에서 "제한 없음"으로 바꿔 주세요.

---

## 3. 앱 설치

- **Android Studio**: 태블릿을 USB 디버깅으로 연결하고 ▶ Run을 누릅니다.
- **APK 직접 설치**: `gradlew assembleDebug`로 빌드하면 `app/build/outputs/apk/debug/app-debug.apk`가 만들어집니다. 이 파일을 태블릿에 복사해 설치합니다.

앱에서 **+ 서버 추가**를 누르고 PC 서버 창에 나온 주소를 토큰까지 통째로 붙여 넣으면 됩니다. 서버를 길게 누르면 수정하거나 삭제할 수 있습니다.

브라우저로도 접속할 수 있습니다. 같은 주소를 아무 브라우저에서 열면 됩니다.

## 서버 옵션

| 환경 변수 / 인자 | 기본값 | 설명 |
|---|---|---|
| `PADCODING_PORT` / `--port` | 7681 | 포트 |
| `PADCODING_HOST` / `--host` | 0.0.0.0 | 접속을 받을 주소 (`127.0.0.1`이면 이 기기 안에서만) |
| `PADCODING_TOKEN` | 자동 생성 | 접속 토큰 직접 지정 |
| `PADCODING_SHELL` | powershell.exe / $SHELL | 세션에서 쓸 셸 |
| `PADCODING_TUNNEL=1` / `--tunnel` | 꺼짐 | Cloudflare 임시 터널로 외부 접속 열기 |
| `PADCODING_TUNNEL_TOKEN` | 없음 | 고정 주소 터널 토큰 (설정하면 터널이 자동으로 켜짐) |
| `PADCODING_PUBLIC_URL` | 없음 | 고정 주소 (서버 창에 접속 주소로 표시) |
| `PADCODING_CLOUDFLARED` | 자동 탐색 | cloudflared 실행 파일 경로 |

## 보안 참고
- 이 서버에 접속하면 PC에서 **아무 명령이나** 실행할 수 있습니다. 토큰을 지키고, 공용 Wi-Fi에서는 쓰지 마세요. 방화벽 규칙은 Private 네트워크에만 적용됩니다.
- 집 네트워크(`http://`) 접속은 암호화되지 않습니다. 밖에서는 Cloudflare 터널(`https://`)이나 Tailscale(자체 암호화)을 쓰세요. 공유기 포트포워딩으로 7681을 직접 열지 마세요.
