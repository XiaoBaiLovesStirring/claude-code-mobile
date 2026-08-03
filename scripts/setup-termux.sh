#!/data/data/com.termux/files/usr/bin/bash
# =========================================================
#  Claude Code Mobile — Termux 一键安装脚本
# =========================================================
set -e

echo "========================================"
echo "  Claude Code Mobile — 安装脚本"
echo "  Termux Android 环境"
echo "========================================"
echo ""

# 1. 更新包管理器
echo "[1/5] 更新包管理器..."
pkg update -y && pkg upgrade -y

# 2. 安装 Node.js
echo "[2/5] 安装 Node.js..."
pkg install nodejs-lts -y
echo "  Node.js 版本: $(node -v)"
echo "  npm 版本:    $(npm -v)"

# 3. 安装 Git
echo "[3/5] 安装 Git..."
pkg install git -y

# 4. 安装 Claude Code
echo "[4/5] 安装 Claude Code CLI..."
npm install -g @anthropic-ai/claude-code
echo "  Claude Code 版本: $(claude --version 2>/dev/null || echo '请手动验证')"

# 5. 安装项目依赖
echo "[5/5] 安装项目依赖..."
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="$SCRIPT_DIR/backend"
cd "$BACKEND_DIR"
npm install --production

echo ""
echo "========================================"
echo "  安装完成！"
echo "========================================"
echo ""
echo "  配置步骤:"
echo "    1. 设置 API Key:"
echo "       export ANTHROPIC_API_KEY=your_key_here"
echo ""
echo "    2. 复制环境变量文件:"
echo "       cp backend/.env.example backend/.env"
echo "       nano backend/.env  # 填入你的 API Key"
echo ""
echo "    3. 启动后端服务:"
echo "       cd backend"
echo "       node src/index.js"
echo ""
echo "    4. 在 Android App 中连接:"
echo "       http://localhost:3000"
echo ""
echo "  获取 Termux 唤醒锁（防止后台被杀）:"
echo "    pkg install termux-api"
echo "    termux-wake-lock acquire"
echo ""