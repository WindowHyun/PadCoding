@echo off
chcp 65001 >nul
title PadCoding Server (Internet)
cd /d "%~dp0"
:: 외부 인터넷에서도 접속할 수 있게 Cloudflare 터널을 함께 엽니다.
:: 필요: winget install --id Cloudflare.cloudflared
:: 고정 주소를 쓰려면 아래 두 줄의 :: 를 지우고 값을 넣으세요 (README 참고).
:: set PADCODING_TUNNEL_TOKEN=여기에_Cloudflare_터널_토큰
:: set PADCODING_PUBLIC_URL=https://pad.example.com
if not exist node_modules (
  echo 처음 실행: 필요한 패키지를 설치합니다...
  call npm ci --omit=dev || goto :err
)
node server.js --tunnel %*
pause
exit /b
:err
echo 설치에 실패했습니다. Node.js가 설치되어 있는지 확인하세요.
pause
