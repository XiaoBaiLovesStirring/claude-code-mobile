/**
 * Claude Code 进程管理器
 * 
 * 使用 child_process.spawn 启动 claude CLI，通过 --print --output-format=stream-json
 * 捕获结构化流式输出。纯 JavaScript 实现，零原生依赖。
 * 
 * 参考: Happy Coder (slopus/happy) claudeLocal.ts, Claude Code CLI Reference
 */

const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const path = require('path');
const os = require('os');

// ─── 常量 ────────────────────────────────────────────

/** Claude Code 会话数据目录 */
const CLAUDE_DIR = path.join(os.homedir(), '.claude', 'projects');

/** 默认模型 */
const DEFAULT_MODEL = 'sonnet';

/** 允许的权限模式 */
const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];

/** 允许的输出格式 */
const OUTPUT_FORMATS = ['text', 'json', 'stream-json'];

// ─── 工具函数 ────────────────────────────────────────

/**
 * 安全解析 JSON，失败返回 null
 */
function safeJsonParse(str) {
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

/**
 * 从 stream-json 的 assistant 消息中提取纯文本
 */
function extractText(assistantMessage) {
  if (!assistantMessage?.message?.content) return '';
  return assistantMessage.message.content
    .filter(c => c.type === 'text')
    .map(c => c.text)
    .join('');
}

/**
 * 从 stream-json 的 assistant 消息中提取 tool_use 信息
 */
function extractToolUse(assistantMessage) {
  if (!assistantMessage?.message?.content) return [];
  return assistantMessage.message.content.filter(c => c.type === 'tool_use');
}

/**
 * 检测消息中是否包含 options XML
 */
function detectOptions(text) {
  const match = text.match(/<options>([\s\S]*?)<\/options>/);
  if (!match) return null;
  const items = [];
  const re = /<option>(.*?)<\/option>/g;
  let m;
  while ((m = re.exec(match[1])) !== null) {
    items.push(m[1]);
  }
  return items.length > 0 ? items : null;
}

// ─── ClaudeProcess 类 ───────────────────────────────

class ClaudeProcess extends EventEmitter {
  constructor(options = {}) {
    super();
    this.sessionId = options.sessionId || null;
    this.cwd = options.cwd || process.cwd();
    this.model = options.model || DEFAULT_MODEL;
    this.permissionMode = options.permissionMode || 'default';
    this.appendSystemPrompt = options.appendSystemPrompt || '';
    this.allowedTools = options.allowedTools || [];
    this.disallowedTools = options.disallowedTools || [];
    this.effort = options.effort || null;
    this.forkSession = options.forkSession || false;

    this._proc = null;
    this._buffer = '';
    this._isRunning = false;
    this._createdAt = Date.now();
    this._totalInputTokens = 0;
    this._totalOutputTokens = 0;
    this._totalCost = 0;
    this._messages = []; // 本地消息历史
  }

  /**
   * 构建 claude CLI 参数
   */
  _buildArgs(prompt) {
    const args = ['--print', '--output-format=stream-json', '--verbose'];

    // 模型
    if (this.model) args.push('--model', this.model);

    // 权限模式
    if (this.permissionMode && this.permissionMode !== 'default') {
      args.push('--permission-mode', this.permissionMode);
    }

    // 系统提示词
    if (this.appendSystemPrompt) {
      args.push('--append-system-prompt', this.appendSystemPrompt);
    }

    // 允许的工具
    if (this.allowedTools.length > 0) {
      args.push('--allowedTools', this.allowedTools.join(','));
    }

    // 禁止的工具
    if (this.disallowedTools.length > 0) {
      args.push('--disallowedTools', this.disallowedTools.join(','));
    }

    // 努力级别
    if (this.effort) {
      args.push('--effort', this.effort);
    }

    // 会话恢复
    if (this.sessionId && !this.forkSession) {
      args.push('--resume', this.sessionId);
    } else if (this.sessionId && this.forkSession) {
      args.push('--resume', this.sessionId, '--fork-session');
    }

    // prompt 放在最后
    args.push(prompt);

    return args;
  }

  /**
   * 启动 Claude Code 进程并发送 prompt
   * @param {string} prompt - 用户输入的 prompt
   * @returns {Promise<object>} 返回结果 { sessionId, text, usage, cost }
   */
  async run(prompt) {
    return new Promise((resolve, reject) => {
      const args = this._buildArgs(prompt);
      this._isRunning = true;
      this._buffer = '';

      this.emit('status', 'starting');

      // 使用 spawn，纯 JS 内置模块，无需原生编译
      this._proc = spawn('claude', args, {
        cwd: this.cwd,
        env: { ...process.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      // ── stdout: 解析 stream-json ──
      this._proc.stdout.on('data', (chunk) => {
        this._handleStdout(chunk.toString());
      });

      // ── stderr: 诊断信息 ──
      this._proc.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        // Claude Code 的 stderr 包含诊断信息，不是错误
        this.emit('debug', text);
      });

      // ── 进程退出 ──
      this._proc.on('close', (code) => {
        this._isRunning = false;
        this._flushBuffer();

        if (code === 0) {
          this.emit('status', 'completed');
          // 最终结果由 _handleLine 中的 result 事件处理
          // 如果到这里还没 resolve，则视为正常结束
          if (!this._resolved) {
            this._resolved = true;
            resolve({
              sessionId: this.sessionId,
              text: this._lastText || '',
              usage: {
                inputTokens: this._totalInputTokens,
                outputTokens: this._totalOutputTokens,
              },
              cost: this._totalCost,
            });
          }
        } else {
          const err = new Error(`Claude Code 进程退出，状态码: ${code}`);
          this.emit('error', err);
          this.emit('status', 'error');
          reject(err);
        }
      });

      // ── 进程错误 ──
      this._proc.on('error', (err) => {
        this._isRunning = false;
        this.emit('error', err);
        this.emit('status', 'error');
        reject(err);
      });
    });
  }

  /**
   * 处理 stdout 流式数据
   */
  _handleStdout(chunk) {
    this._buffer += chunk;
    const lines = this._buffer.split('\n');
    // 最后一行可能不完整，保留在 buffer 中
    this._buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.trim()) continue;
      this._handleLine(line);
    }
  }

  /**
   * 处理 buffer 中剩余的内容
   */
  _flushBuffer() {
    if (this._buffer.trim()) {
      this._handleLine(this._buffer);
      this._buffer = '';
    }
  }

  /**
   * 解析单行 stream-json 输出
   * 
   * 事件类型:
   *   system     - 系统初始化，包含 session_id
   *   assistant  - Claude 回复（text 或 tool_use）
   *   user       - 用户消息（工具执行结果等）
   *   result     - 最终结果
   */
  _handleLine(line) {
    const event = safeJsonParse(line);
    if (!event) {
      this.emit('debug', `无法解析行: ${line.substring(0, 100)}`);
      return;
    }

    const type = event.type;

    switch (type) {
      case 'system':
        this._handleSystemEvent(event);
        break;

      case 'assistant':
        this._handleAssistantEvent(event);
        break;

      case 'user':
        this._handleUserEvent(event);
        break;

      case 'result':
        this._handleResultEvent(event);
        break;

      default:
        // 透传所有其他事件给上层
        this.emit('event', event);
    }
  }

  /**
   * 处理 system 事件：提取 session_id
   */
  _handleSystemEvent(event) {
    this.emit('debug', `系统初始化完成`);

    if (event.session_id) {
      this.sessionId = event.session_id;
      this.emit('session', this.sessionId);
    }

    if (event.model) {
      this.emit('debug', `使用模型: ${event.model}`);
    }

    this.emit('status', 'thinking');
    this.emit('event', event);
  }

  /**
   * 处理 assistant 事件：提取文本和工具调用
   */
  _handleAssistantEvent(event) {
    const text = extractText(event);
    const toolUses = extractToolUse(event);

    // 流式文本
    if (text) {
      this._lastText = text;
      this.emit('text', text);

      // 检测 options XML
      const options = detectOptions(text);
      if (options) {
        this.emit('options', options);
      }
    }

    // 工具调用
    if (toolUses.length > 0) {
      for (const tool of toolUses) {
        this.emit('tool_use', {
          name: tool.name,
          id: tool.id,
          input: tool.input,
        });
      }
    }

    // 思考内容
    if (event.message?.content) {
      const thinking = event.message.content.filter(c => c.type === 'thinking');
      if (thinking.length > 0) {
        this.emit('status', 'thinking');
      }
    }

    this.emit('event', event);
  }

  /**
   * 处理 user 事件
   */
  _handleUserEvent(event) {
    this.emit('event', event);

    // 工具执行结果
    if (event.message?.content) {
      const toolResults = event.message.content.filter(c => c.type === 'tool_result');
      for (const result of toolResults) {
        this.emit('tool_result', {
          toolUseId: result.tool_use_id,
          content: result.content,
          isError: result.is_error || false,
        });
      }
    }
  }

  /**
   * 处理 result 事件：最终结果
   */
  _handleResultEvent(event) {
    this._resolved = true;

    if (event.usage) {
      this._totalInputTokens = event.usage.input_tokens || 0;
      this._totalOutputTokens = event.usage.output_tokens || 0;
    }

    if (event.total_cost_usd != null) {
      this._totalCost = event.total_cost_usd;
    }

    const result = {
      sessionId: this.sessionId,
      text: event.result || this._lastText || '',
      subtype: event.subtype || 'success',
      usage: {
        inputTokens: this._totalInputTokens,
        outputTokens: this._totalOutputTokens,
      },
      cost: this._totalCost,
      durationMs: event.duration_ms || 0,
    };

    this.emit('result', result);
    this.emit('status', event.subtype === 'success' ? 'completed' : 'error');
    this.emit('event', event);
  }

  /**
   * 向运行中的 Claude Code 进程发送输入（用于交互式会话）
   * 注意：--print 模式下通常不需要，因为是一次性执行
   *       但保留此方法以支持未来的交互式模式
   */
  sendInput(text) {
    if (this._proc && this._isRunning && this._proc.stdin.writable) {
      this._proc.stdin.write(text + '\n');
      return true;
    }
    return false;
  }

  /**
   * 终止 Claude Code 进程
   */
  kill(signal = 'SIGTERM') {
    if (this._proc && this._isRunning) {
      this.emit('status', 'stopping');
      this._proc.kill(signal);
      this._isRunning = false;
    }
  }

  /**
   * 进程是否正在运行
   */
  get isRunning() {
    return this._isRunning;
  }
}

// ─── 导出 ────────────────────────────────────────────

module.exports = {
  ClaudeProcess,
  CLAUDE_DIR,
  DEFAULT_MODEL,
  PERMISSION_MODES,
  OUTPUT_FORMATS,
  safeJsonParse,
  extractText,
  detectOptions,
};