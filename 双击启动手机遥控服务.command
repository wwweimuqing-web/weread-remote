#!/bin/zsh
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
cd "$(dirname "$0")" || exit 1
echo "=========================================="
echo "  WeRead Remote · 手机扫码遥控本地服务"
echo "=========================================="
if lsof -iTCP:8787 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "✅ 手机遥控服务已经在后台运行中 (端口 8787)！"
  echo "👉 请直接前往 Chrome 侧边栏点击【刷新】扫码（手机与电脑需连同一 Wi-Fi）。"
  read -k 1 "?按任意键关闭此提示窗口..."
  exit 0
fi
echo "正在启动服务（保持本窗口开启即可使用，关闭窗口即停止）..."
node server/lan-bridge.mjs
