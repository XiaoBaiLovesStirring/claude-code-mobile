/**
 * WebSocket 处理器 + 回调系统
 * 
 * 将 SessionManager 的事件回调桥接到 WebSocket 客户端，实现实时推送。
 * 纯 JavaScript 实现，使用 ws 库（纯 JS，无原生依赖）。
 */

const { WebSocketServer } = require('ws');
const { EventEmitter } = require('events');

// ─── 回调系统 ────────────────────────────────────────

/**
 * 回调管理器
 * 负责注册和管理事件回调，支持按 sessionId 和事件类型过滤
 */
class CallbackManager extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(100);
    this._callbacks = new Map(); // callbackId -> { sessionId, filter, callback }
    this._counter = 0;
  }

  /**
   * 注册回调
   * @param {object} options
   * @param {string} [options.sessionId] - 会话 ID（不传则监听所有会话）
   * @param {object} [options.filter] - 事件类型过滤 { type: 'message'|'status'|'result'|'error'|'options'|'tool_use'|'all' }
   * @param {Function} callback - (event) => void
   * @returns {string} callbackId
   */
  register(options, callback) {
    const id = `cb_${++this._counter}`;
    this._callbacks.set(id, {
      sessionId: options.sessionId || null,
      filter: options.filter || { type: 'all' },
      callback,
    });
    return id;
  }

  /**
   * 注销回调
   * @param {string} callbackId
   */
  unregister(callbackId) {
    this._callbacks.delete(callbackId);
  }

  /**
   * 触发回调
   * @param {object} event
   * @param {string} event.sessionId
   * @param {string} event.type - 'message'|'status'|'result'|'error'|'options'|'tool_use'|'tool_result'
   * @param {*} event.data
   */
  dispatch(event) {
    for (const [id, entry] of this._callbacks) {
      // 按 sessionId 过滤
      if (entry.sessionId && entry.sessionId !== event.sessionId) continue;

      // 按事件类型过滤
      const filterType = entry.filter.type;
      if (filterType !== 'all' && filterType !== event.type) continue;

      // 异步调用回调，避免阻塞
      try {
        entry.callback(event);
      } catch {
        // 忽略回调异常
      }
    }
  }

  /**
   * 从 SessionManager 事件桥接
   * @param {import('./session').SessionManager} sessionManager
   */
  bridgeFrom(sessionManager) {
    sessionManager.on('session:message', (session, msg) => {
      this.dispatch({
        sessionId: session.id,
        type: 'message',
        data: { role: msg.role, content: msg.content },
      });
    });

    sessionManager.on('session:status', (session, status) => {
      this.dispatch({
        sessionId: session.id,
        type: 'status',
        data: { status, session: session.toJSON() },
      });
    });

    sessionManager.on('session:result', (session, result) => {
      this.dispatch({
        sessionId: session.id,
        type: 'result',
        data: result,
      });
    });

    sessionManager.on('session:error', (session, err) => {
      this.dispatch({
        sessionId: session.id,
        type: 'error',
        data: { message: err.message },
      });
    });

    sessionManager.on('session:options', (session, options) => {
      this.dispatch({
        sessionId: session.id,
        type: 'options',
        data: { options },
      });
    });

    sessionManager.on('session:tool_use', (session, tool) => {
      this.dispatch({
        sessionId: session.id,
        type: 'tool_use',
        data: tool,
      });
    });

    sessionManager.on('session:tool_result', (session, result) => {
      this.dispatch({
        sessionId: session.id,
        type: 'tool_result',
        data: result,
      });
    });
  }
}

// ─── WebSocket 处理器 ────────────────────────────────

/**
 * WebSocket 处理器
 * 管理 WebSocket 连接，桥接回调系统
 */
class WebSocketHandler {
  /**
   * @param {import('http').Server} httpServer
   * @param {CallbackManager} callbackManager
   * @param {import('./session').SessionManager} sessionManager
   */
  constructor(httpServer, callbackManager, sessionManager) {
    this._callbackManager = callbackManager;
    this._sessionManager = sessionManager;
    this._clients = new Map(); // ws -> { sessionId, callbackIds: [] }

    this._wss = new WebSocketServer({
      server: httpServer,
      path: '/ws',
      // 可在 Termux 内使用，无需额外配置
    });

    this._wss.on('connection', (ws, req) => {
      this._handleConnection(ws, req);
    });

    this._wss.on('error', (err) => {
      console.error('[WS] 服务器错误:', err.message);
    });

    console.log('[WS] WebSocket 服务已启动 (路径: /ws)');
  }

  /**
   * 处理新连接
   */
  _handleConnection(ws, req) {
    const clientIp = req.socket.remoteAddress;
    console.log(`[WS] 新连接: ${clientIp}`);

    const clientState = {
      sessionId: null,
      callbackIds: [],
    };

    this._clients.set(ws, clientState);

    // 发送欢迎消息
    this._send(ws, {
      type: 'connected',
      data: {
        message: '已连接到 Claude Code Mobile 后端',
        sessions: this._sessionManager.list().map(s => s.toJSON()),
      },
    });

    // 处理客户端消息
    ws.on('message', (raw) => {
      this._handleMessage(ws, clientState, raw);
    });

    // 连接关闭
    ws.on('close', () => {
      this._cleanupClient(ws, clientState);
      console.log(`[WS] 连接断开: ${clientIp}`);
    });

    // 连接错误
    ws.on('error', (err) => {
      console.error(`[WS] 客户端错误: ${err.message}`);
      this._cleanupClient(ws, clientState);
    });
  }

  /**
   * 处理客户端发来的消息
   */
  async _handleMessage(ws, clientState, raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      this._send(ws, { type: 'error', data: { message: '无效的 JSON 格式' } });
      return;
    }

    const { type, sessionId, data } = msg;

    switch (type) {
      // ── 订阅会话事件 ──
      case 'subscribe': {
        const sid = sessionId || data?.sessionId;
        if (!sid) {
          this._send(ws, { type: 'error', data: { message: '缺少 sessionId' } });
          return;
        }

        const session = this._sessionManager.get(sid);
        if (!session) {
          this._send(ws, { type: 'error', data: { message: `会话不存在: ${sid}` } });
          return;
        }

        clientState.sessionId = sid;

        // 注册回调
        const cbId = this._callbackManager.register(
          { sessionId: sid, filter: { type: data?.filter || 'all' } },
          (event) => {
            this._send(ws, {
              type: event.type,
              sessionId: event.sessionId,
              data: event.data,
            });
          }
        );
        clientState.callbackIds.push(cbId);

        this._send(ws, {
          type: 'subscribed',
          sessionId: sid,
          data: {
            message: `已订阅会话: ${sid}`,
            session: session.toJSON(),
          },
        });
        break;
      }

      // ── 取消订阅 ──
      case 'unsubscribe': {
        this._cleanupCallbacks(clientState);
        clientState.sessionId = null;
        this._send(ws, { type: 'unsubscribed', data: { message: '已取消订阅' } });
        break;
      }

      // ── 发送消息到 Claude Code ──
      case 'message': {
        const sid = sessionId || clientState.sessionId;
        if (!sid) {
          this._send(ws, { type: 'error', data: { message: '请先订阅会话' } });
          return;
        }

        if (!data?.content) {
          this._send(ws, { type: 'error', data: { message: '缺少消息内容' } });
          return;
        }

        try {
          // 如果会话状态是等待中，发送权限响应
          const session = this._sessionManager.get(sid);
          if (session?.status === 'waiting') {
            // 权限响应
            this._send(ws, { type: 'status', sessionId: sid, data: { status: 'thinking' } });
          }

          await this._sessionManager.continue(sid, data.content);
        } catch (err) {
          this._send(ws, {
            type: 'error',
            sessionId: sid,
            data: { message: err.message },
          });
        }
        break;
      }

      // ── 停止会话 ──
      case 'stop': {
        const sid = sessionId || clientState.sessionId;
        if (!sid) {
          this._send(ws, { type: 'error', data: { message: '请先订阅会话' } });
          return;
        }

        const stopped = this._sessionManager.stop(sid);
        this._send(ws, {
          type: 'status',
          sessionId: sid,
          data: { status: stopped ? 'stopped' : 'unknown' },
        });
        break;
      }

      // ── 获取会话列表 ──
      case 'list_sessions': {
        this._send(ws, {
          type: 'session_list',
          data: {
            sessions: this._sessionManager.list().map(s => s.toJSON()),
          },
        });
        break;
      }

      // ── 未知消息类型 ──
      default:
        this._send(ws, {
          type: 'error',
          data: { message: `未知消息类型: ${type}` },
        });
    }
  }

  /**
   * 发送消息给客户端
   */
  _send(ws, msg) {
    if (ws.readyState === 1) { // WebSocket.OPEN
      ws.send(JSON.stringify(msg));
    }
  }

  /**
   * 清理客户端的回调注册
   */
  _cleanupCallbacks(clientState) {
    for (const cbId of clientState.callbackIds) {
      this._callbackManager.unregister(cbId);
    }
    clientState.callbackIds = [];
  }

  /**
   * 清理客户端
   */
  _cleanupClient(ws, clientState) {
    this._cleanupCallbacks(clientState);
    this._clients.delete(ws);
  }

  /**
   * 广播消息给所有连接的客户端
   */
  broadcast(msg) {
    const payload = JSON.stringify(msg);
    for (const [ws] of this._clients) {
      if (ws.readyState === 1) {
        ws.send(payload);
      }
    }
  }

  /**
   * 获取连接数
   */
  get clientCount() {
    return this._clients.size;
  }
}

// ─── 导出 ────────────────────────────────────────────

module.exports = {
  CallbackManager,
  WebSocketHandler,
};