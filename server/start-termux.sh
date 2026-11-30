#!/data/data/com.termux/files/usr/bin/bash
# PadCoding 로컬 서버 실행 (Termux에서). 태블릿 안에서만 접속할 수 있게 127.0.0.1에 엽니다.
# 앱에서 "이 태블릿" 서버를 열면 됩니다. 이 창(Termux)은 닫지 말고 홈 버튼으로 나가세요.
command -v termux-wake-lock >/dev/null && termux-wake-lock
exec proot-distro login ubuntu -- bash -lc 'cd /opt/padcoding && PADCODING_HOST=127.0.0.1 node server.js'
