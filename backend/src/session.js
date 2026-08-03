/**
 * 会话管理器
 * 
 * 管理多个 Claude Code 会话，通过文件系统监听 jsonl 变化实现状态同步。
 * 纯 JavaScript 实现，使用 fs.watch 替代 chokidar（避免原生依赖）。
 * 
 * 参考: Happy Coder session management, Claude Code .jsonl 格式
 */

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { ClaudeProcess, CLAUDE_DIR } = require('./claude');

// ─── 会话状态常量 ────────────────────────────────────

const SessionStatus = {
  IDLE: 'idle',           // 空闲，等待输入
  THINKING: 'thinking',   // Claude 正在思考
  RUNNING: 'running',     // 正在执行工具
  WAITING: 'waiting',     // 等待用户确认（权限弹窗）
  COMPLETED: 'completed', // 任务完成
  ERROR: 'error',         // 出错
  STOPPED: 'stopped',     // 已停止
};

// ─── 文件监听器（纯 JS，无原生依赖） ─────────────────

class FileWatcher {
  /**
   * @param {string} dirPath - 要监听的目录
   * @param {object} options
   * @param {number} options.pollInterval - 轮询间隔（ms），默认 1000
   */
  constructor(dirPath, options = {}) {
    this._dirPath = dirPath;
    this._pollInterval = options.pollInterval || 1000;
    this._watchers = new Map(); // filePath -> fs.FSWatcher
    this._pollTimers = new Map(); 
    this._fileSnapshots = new Map(); // filePath -> { mtime, size }
    this._callbacks = new Map(); // filePath -> Set<callback>
    this._running = false;
  }

  /**
   * 添加文件监听
   * @param {string} filePath 
   * @param {Function} callback - (eventType, filePath) => void
   */
  add(filePath, callback) {
    if (!this._callbacks.has(filePath)) {
      this._callbacks.set(filePath, new Set());
    }
    this._callbacks.get(filePath).add(callback);
  }

  /**
   * 移除文件监听
   * @param {string} filePath 
   * @param {Function} callback 
   */
  remove(filePath, callback) {
    const cbs = this._callbacks.get(filePath);
    if (cbs) {
      cbs.delete(callback);
      if (cbs.size === 0) {
        this._callbacks.delete(filePath);
        this._stopWatchingFile(filePath);
      }
    }
  }

  /**
   * 启动监听
   */
  start() {
    if (this._running) return;
    this._running = true;

    // 使用 fs.watch 监听目录（如果可用），否则回退到轮询
    try {
      this._dirWatcher = fs.watch(this._dirPath, { recursive: false }, (eventType, filename) => {
        if (!filename) return;
        const filePath = path.join(this._dirPath, filename);
        this._notify(filePath, eventType);
      });
      this._dirWatcher.on('error', () => {
        // fs.watch 在某些平台不可靠，回退到轮询
        this._fallbackToPolling();
      });
    } catch {
      this._fallbackToPolling();
    }

    // 同时启动低频率轮询作为兜底（Termux 上 fs.watch 可能不可靠）
    this._pollTimer = setInterval(() => {
      this._pollCheck();
    }, this._pollInterval);
  }

  /**
   * 停止监听
   */
  stop() {
    this._running = false;
    if (this._dirWatcher) {
      this._dirWatcher.close();
      this._dirWatcher = null;
    }
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    for (const [fp, watcher] of this._watchers) {
      watcher.close();
    }
    this._watchers.clear();
  }

  /**
   * 回退到纯轮询模式
   */
  _fallbackToPolling() {
    if (this._dirWatcher) {
      this._dirWatcher.close();
      this._dirWatcher = null;
    }
  }

  /**
   * 轮询检查文件变化
   */
  _pollCheck() {
    for (const [filePath] of this._callbacks) {
      try {
        const stat = fs.statSync(filePath);
        const prev = this._fileSnapshots.get(filePath);
        if (!prev || prev.mtimeMs !== stat.mtimeMs || prev.size !== stat.size) {
          this._fileSnapshots.set(filePath, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
          });
          this._notify(filePath, 'change');
        }
      } catch {
        // 文件可能不存在
      }
    }
  }

  /**
   * 通知所有回调
   */
  _notify(filePath, eventType) {
    const cbs = this._callbacks.get(filePath);
    if (cbs) {
      for (const cb of cbs) {
        try {
          cb(eventType, filePath);
        } catch (err) {
          // 忽略回调异常
        }
      }
    }
  }

  _stopWatchingFile(filePath) {
    // 清理快照
    this._fileSnapshots.delete(filePath);
  }
}

// ─── 会话类 ──────────────────────────────────────────

class Session {
  constructor(options = {}) {
    this.id = options.id || generateId();
    this.projectName = options.projectName || path.basename(options.cwd || process.cwd());
    this.cwd = options.cwd || process.cwd();
    this.model = options.model || 'sonnet';
    this.permissionMode = options.permissionMode || 'default';
    this.status = SessionStatus.IDLE;
    this.createdAt = options.createdAt || Date.now();
    this.updatedAt = Date.now();
    this.messages = [];           // 消息历史
    this.changedFiles = [];       // 变更文件列表
    this.usage = {                // Token 使用统计
      inputTokens: 0,
      outputTokens: 0,
    };
    this.totalCost = 0;           // 总费用（USD）
    this._process = null;         // ClaudeProcess 实例
    this._jsonlPath = null;       // jsonl 文件路径
    this._jsonlLineCount = 0;     // 已读取行数
    this._metadata = options.metadata || {};
  }

  /**
   * 序列化为 JSON（用于 API 响应）
   */
  toJSON() {
    return {
      id: this.id,
      projectName: this.projectName,
      cwd: this.cwd,
      model: this.model,
      permissionMode: this.permissionMode,
      status: this.status,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      messageCount: this.messages.length,
      changedFiles: this.changedFiles,
      usage: this.usage,
      totalCost: this.totalCost,
    };
  }
}

// ─── 会话管理器 ──────────────────────────────────────

class SessionManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this._sessions = new Map();     // sessionId -> Session
    this._cwdIndex = new Map();     // cwd -> Set<sessionId>
    this._fileWatcher = null;
    this._claudeProjectsDir = options.claudeProjectsDir || CLAUDE_DIR;
    this._pollInterval = options.pollInterval || 1000;
  }

  /**
   * 初始化：确保目录存在，启动文件监听
   */
  init() {
    // 确保 Claude Code 项目目录存在
    if (!fs.existsSync(this._claudeProjectsDir)) {
      fs.mkdirSync(this._claudeProjectsDir, { recursive: true });
    }

    // 启动文件监听
    this._fileWatcher = new FileWatcher(this._claudeProjectsDir, {
      pollInterval: this._pollInterval,
    });
    this._fileWatcher.start();

    this.emit('ready');
  }

  /**
   * 创建新会话
   * @param {object} options
   * @returns {Session}
   */
  create(options = {}) {
    const session = new Session(options);
    this._sessions.set(session.id, session);

    // 建立 cwd 索引
    if (!this._cwdIndex.has(session.cwd)) {
      this._cwdIndex.set(session.cwd, new Set());
    }
    this._cwdIndex.get(session.cwd).add(session.id);

    this.emit('session:created', session);
    return session;
  }

  /**
   * 获取会话
   * @param {string} sessionId
   * @returns {Session|undefined}
   */
  get(sessionId) {
    return this._sessions.get(sessionId);
  }

  /**
   * 获取所有会话列表
   * @param {object} filter
   * @returns {Session[]}
   */
  list(filter = {}) {
    let sessions = Array.from(this._sessions.values());

    if (filter.cwd) {
      sessions = sessions.filter(s => s.cwd === filter.cwd);
    }
    if (filter.status) {
      sessions = sessions.filter(s => s.status === filter.status);
    }
    if (filter.projectName) {
      sessions = sessions.filter(s => s.projectName === filter.projectName);
    }

    return sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * 运行会话：创建 ClaudeProcess 并执行 prompt
   * @param {string} sessionId
   * @param {string} prompt
   * @returns {Promise<object>}
   */
  async run(sessionId, prompt) {
    const session = this.get(sessionId);
    if (!session) {
      throw new Error(`会话不存在: ${sessionId}`);
    }
    if (session._process?.isRunning) {
      throw new Error(`会话正在运行中: ${sessionId}`);
    }

    // 构建 ClaudeProcess
    const proc = new ClaudeProcess({
      sessionId: session.id,
      cwd: session.cwd,
      model: session.model,
      permissionMode: session.permissionMode,
    });

    // ── 绑定事件 ──
    proc.on('status', (status) => {
      session.status = this._mapStatus(status);
      session.updatedAt = Date.now();
      this.emit('session:status', session, status);
    });

    proc.on('text', (text) => {
      session.messages.push({
        role: 'assistant',
        content: text,
        timestamp: Date.now(),
      });
      session.updatedAt = Date.now();
      this.emit('session:message', session, { role: 'assistant', content: text });
    });

    proc.on('options', (options) => {
      session.status = SessionStatus.WAITING;
      session.updatedAt = Date.now();
      this.emit('session:options', session, options);
    });

    proc.on('tool_use', (tool) => {
      session.updatedAt = Date.now();
      this.emit('session:tool_use', session, tool);
    });

    proc.on('tool_result', (result) => {
      session.updatedAt = Date.now();
      this.emit('session:tool_result', session, result);
    });

    proc.on('result', (result) => {
      session.usage.inputTokens += result.usage.inputTokens || 0;
      session.usage.outputTokens += result.usage.outputTokens || 0;
      session.totalCost += result.cost || 0;
      session.updatedAt = Date.now();
      this.emit('session:result', session, result);
    });

    proc.on('error', (err) => {
      session.status = SessionStatus.ERROR;
      session.updatedAt = Date.now();
      this.emit('session:error', session, err);
    });

    proc.on('session', (claudeSessionId) => {
      // Claude Code 返回的 session_id 可能与我们的不同
      // 如果 fork 了，更新 session ID
      if (claudeSessionId !== session.id) {
        session.id = claudeSessionId;
      }
      this.emit('session:claude_id', session, claudeSessionId);
    });

    // 保存 process 引用
    session._process = proc;

    // 保存用户消息
    session.messages.push({
      role: 'user',
      content: prompt,
      timestamp: Date.now(),
    });
    session.status = SessionStatus.THINKING;
    session.updatedAt = Date.now();
    this.emit('session:message', session, { role: 'user', content: prompt });

    // 启动 jsonl 文件监听
    this._watchJsonl(session);

    // 执行
    try {
      const result = await proc.run(prompt);
      session.status = SessionStatus.COMPLETED;
      session.updatedAt = Date.now();
      return result;
    } catch (err) {
      session.status = SessionStatus.ERROR;
      session.updatedAt = Date.now();
      throw err;
    }
  }

  /**
   * 继续会话
   * @param {string} sessionId
   * @param {string} prompt
   * @returns {Promise<object>}
   */
  async continue(sessionId, prompt) {
    const session = this.get(sessionId);
    if (!session) {
      throw new Error(`会话不存在: ${sessionId}`);
    }

    // 使用 --continue 模式
    const proc = new ClaudeProcess({
      sessionId: session.id,
      cwd: session.cwd,
      model: session.model,
      permissionMode: session.permissionMode,
    });

    // 绑定事件（同上，抽取公共方法）
    this._bindProcessEvents(session, proc);

    session._process = proc;
    session.messages.push({ role: 'user', content: prompt, timestamp: Date.now() });
    session.status = SessionStatus.THINKING;
    session.updatedAt = Date.now();
    this.emit('session:message', session, { role: 'user', content: prompt });

    try {
      const result = await proc.run(prompt);
      session.status = SessionStatus.COMPLETED;
      return result;
    } catch (err) {
      session.status = SessionStatus.ERROR;
      throw err;
    }
  }

  /**
   * 停止会话
   * @param {string} sessionId
   */
  stop(sessionId) {
    const session = this.get(sessionId);
    if (!session) return false;

    if (session._process) {
      session._process.kill();
      session._process = null;
    }
    session.status = SessionStatus.STOPPED;
    session.updatedAt = Date.now();
    this.emit('session:status', session, 'stopped');
    return true;
  }

  /**
   * 删除会话
   * @param {string} sessionId
   */
  remove(sessionId) {
    const session = this.get(sessionId);
    if (!session) return false;

    // 停止正在运行的进程
    if (session._process) {
      session._process.kill();
    }

    // 清理 jsonl 文件监听
    this._unwatchJsonl(session);

    // 从索引中移除
    this._sessions.delete(sessionId);
    const cwdSet = this._cwdIndex.get(session.cwd);
    if (cwdSet) {
      cwdSet.delete(sessionId);
      if (cwdSet.size === 0) this._cwdIndex.delete(session.cwd);
    }

    this.emit('session:removed', session);
    return true;
  }

  /**
   * 绑定 ClaudeProcess 事件到 Session
   */
  _bindProcessEvents(session, proc) {
    proc.on('status', (status) => {
      session.status = this._mapStatus(status);
      session.updatedAt = Date.now();
      this.emit('session:status', session, status);
    });

    proc.on('text', (text) => {
      session.messages.push({ role: 'assistant', content: text, timestamp: Date.now() });
      session.updatedAt = Date.now();
      this.emit('session:message', session, { role: 'assistant', content: text });
    });

    proc.on('options', (options) => {
      session.status = SessionStatus.WAITING;
      session.updatedAt = Date.now();
      this.emit('session:options', session, options);
    });

    proc.on('tool_use', (tool) => {
      session.updatedAt = Date.now();
      this.emit('session:tool_use', session, tool);
    });

    proc.on('tool_result', (result) => {
      session.updatedAt = Date.now();
      this.emit('session:tool_result', session, result);
    });

    proc.on('result', (result) => {
      session.usage.inputTokens += result.usage.inputTokens || 0;
      session.usage.outputTokens += result.usage.outputTokens || 0;
      session.totalCost += result.cost || 0;
      session.updatedAt = Date.now();
      this.emit('session:result', session, result);
    });

    proc.on('error', (err) => {
      session.status = SessionStatus.ERROR;
      session.updatedAt = Date.now();
      this.emit('session:error', session, err);
    });

    proc.on('session', (claudeSessionId) => {
      if (claudeSessionId !== session.id) {
        session.id = claudeSessionId;
      }
      this.emit('session:claude_id', session, claudeSessionId);
    });
  }

  /**
   * 监听 jsonl 文件变化
   */
  _watchJsonl(session) {
    // 尝试找到对应的 jsonl 文件
    const projectDir = path.join(this._claudeProjectsDir, session.projectName);
    const jsonlPath = path.join(projectDir, `${session.id}.jsonl`);

    // 等待文件创建
    const checkAndWatch = () => {
      if (fs.existsSync(jsonlPath)) {
        session._jsonlPath = jsonlPath;
        session._jsonlLineCount = this._countJsonlLines(jsonlPath);

        this._fileWatcher.add(jsonlPath, (eventType) => {
          if (eventType === 'change') {
            this._readNewJsonlLines(session);
          }
        });
      } else {
        // 文件还没创建，延迟重试
        setTimeout(checkAndWatch, 500);
      }
    };

    // 延迟检查，给 Claude Code 一些时间创建文件
    setTimeout(checkAndWatch, 1000);
  }

  /**
   * 取消监听 jsonl 文件
   */
  _unwatchJsonl(session) {
    if (session._jsonlPath) {
      this._fileWatcher.remove(session._jsonlPath, () => {});
      session._jsonlPath = null;
    }
  }

  /**
   * 读取 jsonl 文件新增的行
   */
  _readNewJsonlLines(session) {
    if (!session._jsonlPath) return;

    try {
      const content = fs.readFileSync(session._jsonlPath, 'utf-8');
      const lines = content.split('\n').filter(l => l.trim());
      const newLines = lines.slice(session._jsonlLineCount);

      for (const line of newLines) {
        const parsed = safeJsonParse(line);
        if (parsed) {
          this.emit('session:jsonl', session, parsed);
        }
      }

      session._jsonlLineCount = lines.length;
    } catch {
      // 文件读取失败，忽略
    }
  }

  /**
   * 统计 jsonl 文件行数
   */
  _countJsonlLines(filePath) {
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      return content.split('\n').filter(l => l.trim()).length;
    } catch {
      return 0;
    }
  }

  /**
   * 映射 ClaudeProcess 状态到 Session 状态
   */
  _mapStatus(status) {
    const map = {
      'starting': SessionStatus.THINKING,
      'thinking': SessionStatus.THINKING,
      'completed': SessionStatus.COMPLETED,
      'error': SessionStatus.ERROR,
      'stopping': SessionStatus.STOPPED,
    };
    return map[status] || SessionStatus.RUNNING;
  }

  /**
   * 销毁管理器
   */
  destroy() {
    // 停止所有会话
    for (const [id] of this._sessions) {
      this.stop(id);
    }
    if (this._fileWatcher) {
      this._fileWatcher.stop();
      this._fileWatcher = null;
    }
    this._sessions.clear();
    this._cwdIndex.clear();
  }
}

// ─── 工具函数 ────────────────────────────────────────

function generateId() {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  for (let i = 0; i < 12; i++) {
    id += chars[Math.floor(Math.random() * chars.length)];
  }
  return id;
}

function safeJsonParse(str) {
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

// ─── 导出 ────────────────────────────────────────────

module.exports = {
  SessionManager,
  Session,
  SessionStatus,
  FileWatcher,
};