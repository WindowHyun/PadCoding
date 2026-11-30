#!/data/data/com.termux/files/usr/bin/bash
# PadCoding: 태블릿 안에서 Claude Code를 실행하기 위한 1회 설치 스크립트 (Termux에서 실행)
#
# Claude Code는 Android용 빌드가 없어서, Termux 안에 Ubuntu(proot-distro)를 깔고
# 그 안에서 Claude Code와 PadCoding 서버를 실행합니다.
set -e
SRC="$(cd "$(dirname "$0")" && pwd)"

echo "== 1/3 Termux 패키지 설치 =="
export DEBIAN_FRONTEND=noninteractive
APT_OPTS="-o Dpkg::Options::=--force-confnew -o Dpkg::Options::=--force-confdef"
pkg update -y
pkg upgrade -y $APT_OPTS
pkg install -y $APT_OPTS proot-distro

echo "== 2/3 Ubuntu 설치 (몇 분 걸립니다) =="
if proot-distro login ubuntu -- true >/dev/null 2>&1; then
  echo "(Ubuntu가 이미 설치되어 있습니다)"
else
  proot-distro install ubuntu
fi

echo "== 3/3 Ubuntu 안에 Node.js, Claude Code, PadCoding 서버 설치 =="
proot-distro login ubuntu --bind "$SRC:/mnt/padcoding-src" -- bash -e -c '
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y curl ca-certificates git build-essential python3 locales
  if ! command -v node >/dev/null || [ "$(node -p "process.versions.node.split(\".\")[0]")" -lt 20 ]; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get install -y nodejs
  fi

  mkdir -p /opt/padcoding/public
  cp /mnt/padcoding-src/server.js /mnt/padcoding-src/package.json /mnt/padcoding-src/package-lock.json /opt/padcoding/
  cp /mnt/padcoding-src/public/* /opt/padcoding/public/
  rm -rf /opt/padcoding/lib && cp -r /mnt/padcoding-src/lib /opt/padcoding/lib
  cd /opt/padcoding
  # package-lock.json에 적힌 버전 그대로 설치합니다.
  npm ci --omit=dev --foreground-scripts
  # node-pty는 이 기기에서 직접 빌드해야 합니다
  if [ ! -f node_modules/node-pty/build/Release/pty.node ]; then
    (cd node_modules/node-pty && npx --yes node-gyp@11 rebuild)
  fi

  if ! command -v claude >/dev/null && [ ! -x "$HOME/.local/bin/claude" ]; then
    curl -fsSL https://claude.ai/install.sh | bash
  fi
  grep -q "local/bin" ~/.bashrc 2>/dev/null || echo "export PATH=\"\$HOME/.local/bin:\$PATH\"" >> ~/.bashrc
  grep -q "local/bin" ~/.profile 2>/dev/null || echo "export PATH=\"\$HOME/.local/bin:\$PATH\"" >> ~/.profile
'

cp "$SRC/start-termux.sh" "$HOME/padcoding-start.sh"
chmod +x "$HOME/padcoding-start.sh"
echo
echo "설치가 끝났습니다. 서버를 켜려면:  ~/padcoding-start.sh"
