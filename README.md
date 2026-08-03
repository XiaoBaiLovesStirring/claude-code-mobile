# Claude Code Mobile

> Claude Code 移动端 Android 应用 — Termux 后端 + WebView 前端，本地回调架构

在同一台 Android 手机上运行 Claude Code。Termux 作为后端进程管理 Claude Code CLI，前端 Android 应用通过 `localhost` 进行本地通信。全部数据在本机流转，无需云服务器。

## 架构

```
┌──────────────────────────────────────────┐
│           Android 手机                    │
│                                          │
│  ┌─────────────┐     ┌────────────────┐  │
│  │ 前端 App     │ ←→  │ Termux 后端     │  │
│  │ WebView     │ HTTP │ Node.js 服务    │  │
│  │             │  WS  │                │  │
│  │ • 聊天界面   │     │ • Claude 进程   │  │
│  │ • Diff 预览  │     │ • 会话管理      │  │
│  │ • 权限弹窗   │     │ • 文件监听      │  │
│  └─────────────┘     └───────┬────────┘  │
│                              │ spawn     │
│                     ┌────────▼────────┐  │
│                     │  Claude Code    │  │
│                     │  CLI (stream-   │  │
│                     │  json)          │  │
│                     └────────────────┘  │
└──────────────────────────────────────────┘
```

## 特性

- **纯本地运行**：所有数据在手机本地流转，无需云服务
- **零原生依赖**：后端纯 JavaScript，`child_process.spawn` 替代 `node-pty`
- **流式输出**：通过 `--print --output-format=stream-json` 实时捕获 Claude 输出
- **会话管理**：多项目、多会话并行，支持恢复和继续
- **回调系统**：WebSocket 实时推送消息、状态、权限请求
- **文件监听**：纯 JS 文件轮询（兼容 Termux 环境）

## 目录结构

```
claude-code-mobile/
├── backend/                  # Termux 后端服务
│   ├── src/
│   │   ├── index.js          # 入口：Express + WebSocket
│   │   ├── claude.js         # Claude Code 进程管理器
│   │   ├── session.js        # 会话管理器 + 文件监听
│   │   ├── routes/
│   │   │   └── api.js        # REST API 路由
│   │   └── ws/
│   │       └── handler.js    # WebSocket 处理 + 回调系统
│   ├── package.json
│   └── .env.example
├── frontend/                 # 前端 WebView 应用（待实现）
├── android/                  # Android 壳工程（待实现）
├── scripts/
│   └── setup-termux.sh       # Termux 一键安装脚本
├── .gitignore
└── README.md
```

## 快速开始

### 前提条件

- Android 手机 + [Termux](https://termux.com/) (F-Droid 版本)
- Anthropic API Key 或 Claude 订阅

### 安装

```bash
# 1. 克隆仓库
git clone https://github.com/XiaoBaiLovesStirring/claude-code-mobile.git
cd claude-code-mobile

# 2. 运行安装脚本
bash scripts/setup-termux.sh

# 3. 配置环境变量
cp backend/.env.example backend/.env
nano backend/.env  # 填入 ANTHROPIC_API_KEY

# 4. 获取唤醒锁（防止 Termux 被 Android 杀死）
termux-wake-lock acquire

# 5. 启动后端
cd backend
node src/index.js
```

### 验证

```bash
# 健康检查
curl http://localhost:3000/api/health

# 创建会话
curl -X POST http://localhost:3000/api/sessions \
  -H "Content-Type: application/json" \
  -d '{"cwd": "/data/data/com.termux/files/home/my-project"}'

# 发送消息
curl -X POST http://localhost:3000/api/sessions/<session_id>/message \
  -H "Content-Type: application/json" \
  -d '{"content": "解释这个项目"}'
```

## API 文档

### REST 端点

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/api/health` | 健康检查 |
| `GET` | `/api/sessions` | 会话列表 |
| `POST` | `/api/sessions` | 创建会话 |
| `GET` | `/api/sessions/:id` | 会话详情 |
| `POST` | `/api/sessions/:id/message` | 发送消息 |
| `POST` | `/api/sessions/:id/stop` | 停止会话 |
| `DELETE` | `/api/sessions/:id` | 删除会话 |
| `GET` | `/api/sessions/:id/status` | 会话状态 |
| `GET` | `/api/sessions/:id/files` | 变更文件 |
| `GET` | `/api/projects` | Claude Code 项目列表 |

### WebSocket 协议

连接: `ws://localhost:3000/ws`

**客户端 → 服务端:**

```json
{ "type": "subscribe", "sessionId": "xxx" }
{ "type": "unsubscribe" }
{ "type": "message", "sessionId": "xxx", "data": { "content": "你好" } }
{ "type": "stop", "sessionId": "xxx" }
{ "type": "list_sessions" }
```

**服务端 → 客户端:**

```json
{ "type": "connected", "data": { "message": "已连接" } }
{ "type": "message", "sessionId": "xxx", "data": { "role": "assistant", "content": "..." } }
{ "type": "status", "sessionId": "xxx", "data": { "status": "thinking" } }
{ "type": "options", "sessionId": "xxx", "data": { "options": ["A", "B"] } }
{ "type": "result", "sessionId": "xxx", "data": { "text": "...", "cost": 0.001 } }
{ "type": "error", "sessionId": "xxx", "data": { "message": "..." } }
```

## 技术选型

| 组件 | 技术 | 原因 |
|------|------|------|
| 进程管理 | `child_process.spawn` | Node.js 内置，无需编译 |
| 文件监听 | `fs.watch` + 轮询 | 纯 JS，兼容 Termux |
| HTTP 服务 | Express | 纯 JS，轻量 |
| WebSocket | `ws` | 纯 JS，高性能 |
| Claude Code | `--print stream-json` | 官方 headless 模式 |

## 参考

- [Claude Code CLI Reference](https://code.claude.com/docs/en/cli-reference)
- [Happy Coder (slopus/happy)](https://github.com/slopus/happy) — 架构参考
- [Claude Code Programmatic Access Guide](https://gist.github.com/JacobFV/2c4a75bc6a835d2c1f6c863cfcbdfa5a)

## License

MIT