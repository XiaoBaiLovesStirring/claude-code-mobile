/* ============================================================
   Claude Code Mobile — API 客户端
   REST API + WebSocket 实时通信
   ============================================================ */

class ApiClient {
  constructor() {
    this._baseUrl = localStorage.getItem('cc_backend') || 'http://localhost:3000';
    this._ws = null;
    this._wsReconnectTimer = null;
    this._wsReconnectDelay = 1000;
    this._handlers = new Map();
    this._connected = false;
  }

  get baseUrl() { return this._baseUrl; }
  set baseUrl(url) {
    this._baseUrl = url;
    localStorage.setItem('cc_backend', url);
  }

  get wsUrl() {
    return this._baseUrl.replace(/^http/, 'ws') + '/ws';
  }

  get connected() { return this._connected; }

  /* ─── REST API ─── */

  async _fetch(path, options = {}) {
    const url = `${this._baseUrl}${path}`;
    const config = {
      headers: { 'Content-Type': 'application/json', ...options.headers },
      ...options
    };
    if (config.body && typeof config.body === 'object') {
      config.body = JSON.stringify(config.body);
    }
    const res = await fetch(url, config);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  /** 健康检查 */
  async health() {
    return this._fetch('/api/health');
  }

  /** 获取会话列表 */
  async listSessions(filter = {}) {
    const params = new URLSearchParams();
    if (filter.cwd) params.set('cwd', filter.cwd);
    if (filter.status) params.set('status', filter.status);
    if (filter.project) params.set('project', filter.project);
    const qs = params.toString();
    return this._fetch(`/api/sessions${qs ? '?' + qs : ''}`);
  }

  /** 创建会话 */
  async createSession({ cwd, model, permissionMode, projectName }) {
    return this._fetch('/api/sessions', {
      method: 'POST',
      body: { cwd, model, permissionMode, projectName }
    });
  }

  /** 获取会话详情 */
  async getSession(id) {
    return this._fetch(`/api/sessions/${id}`);
  }

  /** 发送消息 */
  async sendMessage(sessionId, content) {
    return this._fetch(`/api/sessions/${sessionId}/message`, {
      method: 'POST',
      body: { content }
    });
  }

  /** 停止会话 */
  async stopSession(id) {
    return this._fetch(`/api/sessions/${id}/stop`, { method: 'POST' });
  }

  /** 删除会话 */
  async deleteSession(id) {
    return this._fetch(`/api/sessions/${id}`, { method: 'DELETE' });
  }

  /** 获取会话状态 */
  async getSessionStatus(id) {
    return this._fetch(`/api/sessions/${id}/status`);
  }

  /** 获取变更文件 */
  async getSessionFiles(id) {
    return this._fetch(`/api/sessions/${id}/files`);
  }

  /** 获取项目列表 */
  async listProjects() {
    return this._fetch('/api/projects');
  }

  /* ─── WebSocket ─── */

  /**
   * 连接 WebSocket
   * @param {object} handlers - 事件处理函数
   */
  connect(handlers = {}) {
    this._handlers = new Map(Object.entries(handlers));
    this._doConnect();
  }

  _doConnect() {
    if (this._ws && (this._ws.readyState === WebSocket.OPEN || this._ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    try {
      this._ws = new WebSocket(this.wsUrl);

      this._ws.onopen = () => {
        this._connected = true;
        this._wsReconnectDelay = 1000;
        this._emit('connected');
        this._emit('status', 'online');
      };

      this._ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          this._handleMessage(msg);
        } catch (e) {
          // 忽略解析错误
        }
      };

      this._ws.onclose = () => {
        this._connected = false;
        this._emit('status', 'offline');
        this._scheduleReconnect();
      };

      this._ws.onerror = () => {
        this._connected = false;
        this._emit('status', 'offline');
      };
    } catch (err) {
      this._connected = false;
      this._emit('status', 'offline');
      this._scheduleReconnect();
    }
  }

  _scheduleReconnect() {
    if (this._wsReconnectTimer) return;
    this._emit('status', 'reconnecting');
    this._wsReconnectTimer = setTimeout(() => {
      this._wsReconnectTimer = null;
      this._wsReconnectDelay = Math.min(this._wsReconnectDelay * 1.5, 15000);
      this._doConnect();
    }, this._wsReconnectDelay);
  }

  _handleMessage(msg) {
    const { type, sessionId, data } = msg;

    switch (type) {
      case 'connected':
        this._emit('connected', data);
        break;
      case 'message':
        this._emit('message', { sessionId, role: data?.role, content: data?.content });
        break;
      case 'chunk':
        this._emit('chunk', { sessionId, content: data });
        break;
      case 'status':
        this._emit('sessionStatus', { sessionId, status: data?.status, session: data?.session });
        break;
      case 'options':
        this._emit('options', { sessionId, options: data?.options });
        break;
      case 'result':
        this._emit('result', { sessionId, ...data });
        break;
      case 'tool_use':
        this._emit('toolUse', { sessionId, ...data });
        break;
      case 'tool_result':
        this._emit('toolResult', { sessionId, ...data });
        break;
      case 'error':
        this._emit('error', { sessionId, message: data?.message });
        break;
      case 'subscribed':
        this._emit('subscribed', { sessionId, ...data });
        break;
      case 'session_list':
        this._emit('sessionList', data?.sessions || []);
        break;
    }
  }

  /** 订阅会话事件 */
  subscribe(sessionId, filter = 'all') {
    this._send({ type: 'subscribe', sessionId, data: { filter } });
  }

  /** 取消订阅 */
  unsubscribe() {
    this._send({ type: 'unsubscribe' });
  }

  /** 通过 WebSocket 发送消息 */
  wsSendMessage(sessionId, content) {
    this._send({ type: 'message', sessionId, data: { content } });
  }

  /** 通过 WebSocket 停止会话 */
  wsStop(sessionId) {
    this._send({ type: 'stop', sessionId });
  }

  /** 请求会话列表 */
  wsListSessions() {
    this._send({ type: 'list_sessions' });
  }

  _send(msg) {
    if (this._ws && this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(JSON.stringify(msg));
    }
  }

  _emit(event, data) {
    const handler = this._handlers.get(event);
    if (handler) {
      try { handler(data); } catch (e) { console.error('[API] 事件处理错误:', e); }
    }
  }

  /** 断开连接 */
  disconnect() {
    if (this._wsReconnectTimer) {
      clearTimeout(this._wsReconnectTimer);
      this._wsReconnectTimer = null;
    }
    if (this._ws) {
      this._ws.close();
      this._ws = null;
    }
    this._connected = false;
  }
}

// 全局单例
window.api = new ApiClient();