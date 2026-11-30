@echo off
chcp 65001 >nul
title PadCoding Server
cd /d "%~dp0"
if not exist node_modules (
  echo 처음 실행: 필요한 패키지를 설치합니다...
  call npm ci --omit=dev || goto :err
)
node server.js %*
pause
exit /b
:err
echo 설치에 실패했습니다. Node.js가 설치되어 있는지 확인하세요.
pause
