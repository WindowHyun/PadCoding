@echo off
chcp 65001 >nul
:: 관리자 권한으로 실행하세요 (우클릭 > 관리자 권한으로 실행)
:: 태블릿이 PC의 7681 포트에 접속할 수 있도록 Windows 방화벽을 엽니다.
:: Private(집/회사) 네트워크와 Tailscale에서만 허용하고 공용 Wi-Fi에서는 막습니다.
:: 같은 서브넷(localsubnet)과 Tailscale 대역(100.64.0.0/10)에서 온 접속만 받습니다.
::   (서버는 IPv4(0.0.0.0)로만 열려 있어 IPv6 주소로는 접속되지 않습니다.)
:: 게스트망이나 메시 라우터처럼 다른 서브넷의 태블릿을 쓰려면 아래 remoteip에 그 대역을 추가하세요.
netsh advfirewall firewall delete rule name="PadCoding" >nul 2>&1
netsh advfirewall firewall add rule name="PadCoding" dir=in action=allow protocol=TCP localport=7681 profile=private,domain remoteip=localsubnet,100.64.0.0/10
if errorlevel 1 (echo 실패: 관리자 권한으로 다시 실행하세요.) else (echo 방화벽 규칙을 추가했습니다.)
pause
