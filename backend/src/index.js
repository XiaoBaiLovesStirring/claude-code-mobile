/**
 * Claude Code Mobile — 后端入口
 * 
 * 在 Termux Android 中运行，提供 REST API + WebSocket 服务，
 * 通过 child_process.spawn 与 Claude Code CLI 通信。
 * 
 * 启动方式:
 *   node src/index.js
 *   PORT=3000 node src/index.js
 */

const http = require('http');
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

// 加载 .env 文件（简化版，不依赖 dotenv 包）
function loadEnv() {
  const envPath = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf-8');
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.substring(0, eqIdx).trim();
    const value = trimmed.substring(eqIdx + 1).trim();
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}
loadEnv();

const { SessionManager } = require('./session');
const { CallbackManager, WebSocketHandler } = require('./ws/handler');
const { createApiRouter } = require('./routes/api');

// ─── 配置 ────────────────────────────────────────────

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '127.0.0.1'; // 仅监听 localhost

// ─── 初始化核心模块 ──────────────────────────────────

console.log('╔══════════════════════════════════════╗');
console.log('║   Claude Code Mobile — 后端服务     ║');
console.log('║   Termux · Android · 本地回调架构   ║');
console.log('╚══════════════════════════════════════╝');
console.log('');

// 会话管理器
const sessionManager = new SessionManager({
  pollInterval: parseInt(process.env.WATCH_INTERVAL || '1000', 10),
});
sessionManager.init();
console.log('[会话] 会话管理器已初始化');

// 回调管理器
const callbackManager = new CallbackManager();
callbackManager.bridgeFrom(sessionManager);
console.log('[回调] 回调系统已桥接');

// Express 应用
const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

// ─── 静态文件服务（前端，可选） ──
const frontendDist = path.join(__dirname, '..', '..', 'frontend', 'dist');
if (fs.existsSync(frontendDist)) {
  app.use(express.static(frontendDist));
  console.log('[静态] 前端文件已挂载');
}

// API 路由
const apiRouter = createApiRouter(sessionManager);
app.use('/api', apiRouter);

// 根路径
app.get('/', (_req, res) => {
  res.json({
    name: 'Claude Code Mobile Backend',
    version: '1.0.0',
    endpoints: {
      rest: '/api',
      websocket: '/ws',
      health: '/api/health',
    },
    sessions: sessionManager.list().map(s => s.toJSON()),
  });
});

// ─── 创建 HTTP 服务器 ──
const server = http.createServer(app);

// ─── WebSocket ──
const wsHandler = new WebSocketHandler(server, callbackManager, sessionManager);

// ─── 启动服务器 ──
server.listen(PORT, HOST, () => {
  console.log('');
  console.log(`  ✓ HTTP 服务:  http://${HOST}:${PORT}`);
  console.log(`  ✓ WebSocket:  ws://${HOST}:${PORT}/ws`);
  console.log(`  ✓ API 端点:   http://${HOST}:${PORT}/api`);
  console.log(`  ✓ 健康检查:   http://${HOST}:${PORT}/api/health`);
  console.log('');
  console.log('  在 Termux 中运行:');
  console.log('    $ cd claude-code-mobile/backend');
  console.log('    $ node src/index.js');
  console.log('');
  console.log('  前端 Android App 连接:');
  console.log('    HTTP:  http://localhost:3000');
  console.log('    WS:    ws://localhost:3000/ws');
  console.log('');
});

// ─── 优雅退出 ──
async function gracefulShutdown(signal) {
  console.log(`\n[退出] 收到 ${signal} 信号，正在关闭...`);

  // 停止所有会话
  sessionManager.destroy();
  console.log('[退出] 所有会话已停止');

  // 关闭 WebSocket
  wsHandler._wss.close();
  console.log('[退出] WebSocket 已关闭');

  // 关闭 HTTP
  server.close(() => {
    console.log('[退出] HTTP 服务已关闭');
    process.exit(0);
  });

  // 强制退出（超时 5 秒）
  setTimeout(() => {
    console.error('[退出] 强制退出');
    process.exit(1);
  }, 5000);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('uncaughtException', (err) => {
  console.error('[错误] 未捕获异常:', err);
  sessionManager.destroy();
  process.exit(1);
});

// ─── 导出（供测试用） ──
module.exports = { app, server, sessionManager, callbackManager, wsHandler };