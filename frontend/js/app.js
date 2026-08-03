/* ============================================================
   Claude Code Mobile — 主应用 (Vue 3)
   聊天界面 + 设置面板 + 指令系统 + 主题切换
   ============================================================ */

const { createApp, ref, reactive, computed, watch, onMounted, onUnmounted, nextTick } = Vue;

const app = createApp({
  setup() {
    /* ─── 状态 ─── */

    // 语言
    const lang = ref(localStorage.getItem('cc_lang') || 'zh');
    const t = (key) => {
      const keys = key.split('.');
      let val = I18N[lang.value];
      for (const k of keys) {
        if (!val) return key;
        val = val[k];
      }
      return val || key;
    };

    // 主题
    const theme = ref(localStorage.getItem('cc_theme') || 'ocean');
    const themes = [
      { id: 'ocean', name: 'themeOcean', color: '#3B82F6' },
      { id: 'forest', name: 'themeForest', color: '#059669' },
      { id: 'sunset', name: 'themeSunset', color: '#F97316' },
    ];

    // 导航
    const activeTab = ref('chat');
    const tabs = [
      { id: 'chat', icon: '💬', key: 'chat' },
      { id: 'projects', icon: '📁', key: 'projects' },
      { id: 'settings', icon: '⚙️', key: 'settings' },
    ];

    // 连接状态
    const wsStatus = ref('offline');
    const wsStatusText = computed(() => t(`common.${wsStatus.value}`));

    // 会话
    const sessions = ref([]);
    const activeSessionId = ref(null);
    const activeSession = computed(() => sessions.value.find(s => s.id === activeSessionId.value));

    // 消息
    const messages = ref([]);
    const inputText = ref('');
    const isGenerating = ref(false);
    const currentChunk = ref('');
    const pendingOptions = ref(null);

    // 设置面板
    const showSettings = ref(false);
    const settingsModel = ref(localStorage.getItem('cc_model') || 'sonnet');
    const settingsApiKey = ref(localStorage.getItem('cc_apikey') || '');
    const settingsBackend = ref(localStorage.getItem('cc_backend') || 'http://localhost:3000');
    const settingsPermission = ref(localStorage.getItem('cc_permission') || 'default');
    const settingsEffort = ref(localStorage.getItem('cc_effort') || 'medium');
    const settingsProject = ref(localStorage.getItem('cc_project') || '/data/data/com.termux/files/home');

    // 指令面板
    const showCommands = ref(false);
    const commandSearch = ref('');
    const commandGroups = computed(() => {
      const groups = {
        session: [],
        config: [],
        code: [],
        tools: [],
        view: [],
        agent: [],
        other: [],
      };
      const mappings = {
        '/clear': 'session', '/compact': 'session', '/resume': 'session',
        '/config': 'config', '/model': 'config', '/permissions': 'config', '/theme': 'config',
        '/init': 'code', '/review': 'code', '/pr-comments': 'code',
        '/doctor': 'tools', '/terminal-setup': 'tools', '/ide': 'tools',
        '/status': 'view', '/cost': 'view', '/context': 'view', '/todos': 'view',
        '/agents': 'agent',
        '/login': 'other', '/logout': 'other', '/memory': 'other', '/mcp': 'other',
        '/add-dir': 'other', '/bug': 'other', '/export': 'other', '/release-notes': 'other',
      };
      const search = commandSearch.value.toLowerCase();
      const cmdList = I18N[lang.value].commands.list;
      for (const [cmd, desc] of Object.entries(cmdList)) {
        if (search && !cmd.toLowerCase().includes(search) && !desc.toLowerCase().includes(search)) continue;
        const group = mappings[cmd] || 'other';
        groups[group].push({ cmd, desc });
      }
      return groups;
    });

    // 消息列表 ref
    const chatContainer = ref(null);

    /* ─── 方法 ─── */

    // 切换语言
    function setLang(l) {
      lang.value = l;
      localStorage.setItem('cc_lang', l);
    }

    // 切换主题
    function setTheme(id) {
      theme.value = id;
      localStorage.setItem('cc_theme', id);
      document.documentElement.setAttribute('data-theme', id);
    }

    // 切换导航
    function switchTab(id) {
      activeTab.value = id;
      if (id === 'projects') loadSessions();
      if (id === 'settings') showSettings.value = true;
      else showSettings.value = false;
    }

    // 加载会话列表
    async function loadSessions() {
      try {
        const data = await api.listSessions();
        sessions.value = data.sessions || [];
      } catch (e) {
        console.error('加载会话失败:', e);
      }
    }

    // 创建新会话
    async function createSession() {
      try {
        const data = await api.createSession({
          cwd: settingsProject.value,
          model: settingsModel.value,
          permissionMode: settingsPermission.value,
        });
        const session = data.session;
        sessions.value.unshift(session);
        activeSessionId.value = session.id;
        messages.value = [];
        api.subscribe(session.id);
        activeTab.value = 'chat';
        showSettings.value = false;
      } catch (e) {
        alert('创建会话失败: ' + e.message);
      }
    }

    // 选择会话
    function selectSession(id) {
      activeSessionId.value = id;
      activeTab.value = 'chat';
      api.subscribe(id);
      loadSessionMessages(id);
    }

    // 加载会话消息
    async function loadSessionMessages(id) {
      try {
        const data = await api.getSession(id);
        messages.value = data.session?.messages || [];
      } catch (e) {
        messages.value = [];
      }
    }

    // 删除会话
    async function deleteSession(id) {
      if (!confirm(t('session.confirmDelete'))) return;
      try {
        await api.deleteSession(id);
        sessions.value = sessions.value.filter(s => s.id !== id);
        if (activeSessionId.value === id) {
          activeSessionId.value = null;
          messages.value = [];
        }
      } catch (e) {
        alert('删除失败: ' + e.message);
      }
    }

    // 发送消息
    async function sendMessage() {
      const text = inputText.value.trim();
      if (!text || isGenerating.value) return;
      if (!activeSessionId.value) {
        await createSession();
        if (!activeSessionId.value) return;
      }

      // 添加用户消息
      messages.value.push({ role: 'user', content: text, timestamp: Date.now() });
      inputText.value = '';
      isGenerating.value = true;
      currentChunk.value = '';
      pendingOptions.value = null;

      try {
        if (api.connected) {
          // WebSocket 模式 — 后端会自动推送回复
          api.wsSendMessage(activeSessionId.value, text);
        } else {
          // REST 模式 — 同步等待结果
          const data = await api.sendMessage(activeSessionId.value, text);
          if (data.result) {
            messages.value.push({
              role: 'assistant',
              content: data.result.text || data.result.result || '',
              timestamp: Date.now(),
              usage: data.result.usage,
              cost: data.result.cost,
            });
          }
        }
      } catch (e) {
        messages.value.push({
          role: 'error',
          content: e.message,
          timestamp: Date.now(),
        });
      } finally {
        if (!api.connected) {
          isGenerating.value = false;
        }
      }
    }

    // 停止生成
    function stopGeneration() {
      if (activeSessionId.value) {
        api.wsStop(activeSessionId.value);
      }
      isGenerating.value = false;
    }

    // 选择选项
    function selectOption(option) {
      inputText.value = option;
      pendingOptions.value = null;
      sendMessage();
    }

    // 插入指令
    function insertCommand(cmd) {
      inputText.value = cmd + ' ';
      showCommands.value = false;
      nextTick(() => {
        const input = document.querySelector('.chat-input');
        if (input) input.focus();
      });
    }

    // 保存设置
    function saveSettings() {
      localStorage.setItem('cc_model', settingsModel.value);
      localStorage.setItem('cc_apikey', settingsApiKey.value);
      localStorage.setItem('cc_backend', settingsBackend.value);
      localStorage.setItem('cc_permission', settingsPermission.value);
      localStorage.setItem('cc_effort', settingsEffort.value);
      localStorage.setItem('cc_project', settingsProject.value);
      api.baseUrl = settingsBackend.value;

      // 重新连接 WebSocket
      api.disconnect();
      setupWebSocket();
      loadSessions();

      alert(t('settings.saved'));
    }

    // 重置设置
    function resetSettings() {
      settingsModel.value = 'sonnet';
      settingsApiKey.value = '';
      settingsBackend.value = 'http://localhost:3000';
      settingsPermission.value = 'default';
      settingsEffort.value = 'medium';
      settingsProject.value = '/data/data/com.termux/files/home';
      saveSettings();
    }

    // 滚动到底部
    function scrollToBottom() {
      nextTick(() => {
        if (chatContainer.value) {
          chatContainer.value.scrollTop = chatContainer.value.scrollHeight;
        }
      });
    }

    // 格式化时间
    function formatTime(ts) {
      const d = new Date(ts);
      return d.toLocaleTimeString(lang.value === 'zh' ? 'zh-CN' : 'en-US', {
        hour: '2-digit', minute: '2-digit',
      });
    }

    // 格式化费用
    function formatCost(cost) {
      if (cost == null) return '';
      return '$' + Number(cost).toFixed(4);
    }

    // 获取状态文本
    function statusText(status) {
      return t(`status.${status}`) || status;
    }

    /* ─── WebSocket 事件处理 ─── */

    function setupWebSocket() {
      api.connect({
        connected: (data) => {
          wsStatus.value = 'online';
          if (data?.sessions) {
            sessions.value = data.sessions;
          }
        },
        status: (status) => {
          wsStatus.value = status;
        },
        message: ({ role, content }) => {
          if (role === 'assistant') {
            currentChunk.value += content;
            // 检查是否有 options
            const match = content.match(/<options>([\s\S]*?)<\/options>/);
            if (match) {
              const items = [];
              const re = /<option>(.*?)<\/option>/g;
              let m;
              while ((m = re.exec(match[1])) !== null) items.push(m[1]);
              if (items.length > 0) pendingOptions.value = items;
            }
          }
        },
        chunk: ({ content }) => {
          currentChunk.value += content;
        },
        sessionStatus: ({ status }) => {
          if (status === 'completed' || status === 'error' || status === 'stopped') {
            // 完成 — 将当前 chunk 保存为消息
            if (currentChunk.value) {
              messages.value.push({
                role: 'assistant',
                content: currentChunk.value,
                timestamp: Date.now(),
              });
              currentChunk.value = '';
            }
            isGenerating.value = false;
          }
        },
        options: ({ options }) => {
          pendingOptions.value = options;
        },
        result: (data) => {
          if (currentChunk.value) {
            messages.value.push({
              role: 'assistant',
              content: currentChunk.value,
              timestamp: Date.now(),
              usage: data.usage,
              cost: data.cost,
            });
            currentChunk.value = '';
          }
          isGenerating.value = false;
          if (data.text && !currentChunk.value) {
            messages.value.push({
              role: 'assistant',
              content: data.text,
              timestamp: Date.now(),
              usage: data.usage,
              cost: data.cost,
            });
          }
        },
        error: ({ message }) => {
          messages.value.push({ role: 'error', content: message, timestamp: Date.now() });
          isGenerating.value = false;
        },
        sessionList: (list) => {
          sessions.value = list;
        },
      });
    }

    /* ─── 生命周期 ─── */

    onMounted(() => {
      // 应用主题
      document.documentElement.setAttribute('data-theme', theme.value);

      // 设置后端地址
      api.baseUrl = settingsBackend.value;

      // 连接 WebSocket
      setupWebSocket();

      // 加载会话
      loadSessions();
    });

    onUnmounted(() => {
      api.disconnect();
    });

    // 监听消息变化自动滚动
    watch(() => messages.value.length, scrollToBottom);
    watch(currentChunk, scrollToBottom);

    /* ─── 返回 ─── */

    return {
      // 状态
      lang, theme, activeTab, wsStatus, wsStatusText,
      sessions, activeSessionId, activeSession,
      messages, inputText, isGenerating, currentChunk, pendingOptions,
      showSettings, showCommands, commandSearch, commandGroups,
      settingsModel, settingsApiKey, settingsBackend,
      settingsPermission, settingsEffort, settingsProject,
      themes, tabs, chatContainer,

      // 方法
      t, setLang, setTheme, switchTab,
      loadSessions, createSession, selectSession, deleteSession,
      sendMessage, stopGeneration, selectOption, insertCommand,
      saveSettings, resetSettings,
      formatTime, formatCost, statusText, scrollToBottom,
    };
  },

  /* ─── 模板 ─── */
  template: /*html*/`
<div class="app" :class="{ 'settings-open': showSettings && activeTab === 'chat' }">

  <!-- ═══ 顶部状态栏 ═══ -->
  <header class="header">
    <div class="header-left">
      <div class="logo-icon">🤖</div>
      <div>
        <div class="header-title">{{ t('app.name') }}</div>
        <div class="header-subtitle">{{ t('app.subtitle') }}</div>
      </div>
    </div>
    <div class="header-right">
      <div class="ws-indicator" :class="wsStatus">
        <span class="ws-dot"></span>
        <span class="ws-text">{{ wsStatusText }}</span>
      </div>
      <button class="btn-icon" @click="activeTab = 'chat'; showCommands = !showCommands" :title="t('chat.placeholder')">
        <span class="icon-cmd">/</span>
      </button>
    </div>
  </header>

  <!-- ═══ 主内容区 ═══ -->
  <main class="main">

    <!-- ── 聊天视图 ── -->
    <div v-if="activeTab === 'chat'" class="chat-view">
      <!-- 会话工具栏 -->
      <div class="chat-toolbar" v-if="activeSessionId">
        <button class="btn-sm" @click="activeSessionId = null; messages = []; api.unsubscribe()">
          ← {{ t('chat.newSession') }}
        </button>
        <div class="chat-toolbar-info">
          <span class="tag-model">{{ activeSession?.model || settingsModel }}</span>
          <span class="tag-status" :class="activeSession?.status">{{ statusText(activeSession?.status) }}</span>
        </div>
      </div>

      <!-- 消息列表 -->
      <div class="chat-messages" ref="chatContainer" v-if="messages.length > 0 || currentChunk">
        <div v-for="(msg, idx) in messages" :key="idx"
             :class="['message', 'message-' + msg.role]">
          <div class="message-avatar">
            {{ msg.role === 'user' ? '👤' : msg.role === 'error' ? '⚠️' : '🤖' }}
          </div>
          <div class="message-body">
            <div class="message-content" v-html="renderMarkdown(msg.content)"></div>
            <div class="message-meta">
              <span>{{ formatTime(msg.timestamp) }}</span>
              <span v-if="msg.cost != null" class="message-cost">{{ formatCost(msg.cost) }}</span>
            </div>
          </div>
        </div>

        <!-- 流式输出 -->
        <div v-if="currentChunk" class="message message-assistant">
          <div class="message-avatar">🤖</div>
          <div class="message-body">
            <div class="message-content streaming" v-html="renderMarkdown(currentChunk)"></div>
            <div class="typing-indicator">
              <span></span><span></span><span></span>
            </div>
          </div>
        </div>
      </div>

      <!-- 空状态 -->
      <div class="chat-empty" v-else>
        <div class="empty-icon">🤖</div>
        <div class="empty-title">{{ t('chat.noMessages') }}</div>
        <div class="empty-hint">{{ t('chat.inputHint') }}</div>
        <button class="btn btn-primary" @click="createSession" v-if="!activeSessionId">
          {{ t('chat.newSession') }}
        </button>
      </div>

      <!-- 选项弹窗 -->
      <div v-if="pendingOptions" class="options-bar">
        <div class="options-label">{{ t('chat.waiting') }}</div>
        <div class="options-list">
          <button v-for="(opt, i) in pendingOptions" :key="i"
                  class="btn-option" @click="selectOption(opt)">
            {{ opt }}
          </button>
        </div>
      </div>
    </div>

    <!-- ── 项目/会话列表 ── -->
    <div v-if="activeTab === 'projects'" class="projects-view">
      <div class="section-header">
        <h2>{{ t('session.title') }}</h2>
        <button class="btn btn-primary btn-sm" @click="createSession">+ {{ t('session.create') }}</button>
      </div>

      <div class="session-list" v-if="sessions.length > 0">
        <div v-for="s in sessions" :key="s.id"
             class="session-card"
             :class="{ active: s.id === activeSessionId }"
             @click="selectSession(s.id)">
          <div class="session-card-header">
            <span class="session-name">{{ s.projectName }}</span>
            <span class="session-status" :class="s.status">{{ statusText(s.status) }}</span>
          </div>
          <div class="session-card-meta">
            <span>{{ s.messageCount }} {{ t('session.messages') }}</span>
            <span v-if="s.totalCost">· {{ formatCost(s.totalCost) }}</span>
            <span>· {{ s.model }}</span>
          </div>
          <div class="session-card-time">{{ formatTime(s.updatedAt) }}</div>
          <button class="btn-delete" @click.stop="deleteSession(s.id)" :title="t('session.delete')">🗑</button>
        </div>
      </div>
      <div class="empty-state" v-else>
        <p>{{ t('session.empty') }}</p>
      </div>
    </div>

    <!-- ── 设置面板 ── -->
    <div v-if="activeTab === 'settings' || showSettings" class="settings-view">
      <div class="section-header">
        <h2>{{ t('settings.title') }}</h2>
        <button class="btn-icon" @click="showSettings = false; activeTab = 'chat'">✕</button>
      </div>

      <div class="settings-content">
        <!-- 主题 -->
        <div class="setting-group">
          <label>{{ t('settings.theme') }}</label>
          <div class="theme-picker">
            <button v-for="th in themes" :key="th.id"
                    :class="['theme-option', { active: theme === th.id }]"
                    :style="{ '--theme-color': th.color }"
                    @click="setTheme(th.id)">
              <span class="theme-dot"></span>
              <span>{{ t('settings.' + th.name) }}</span>
            </button>
          </div>
        </div>

        <!-- 语言 -->
        <div class="setting-group">
          <label>{{ t('settings.language') }}</label>
          <div class="lang-picker">
            <button :class="{ active: lang === 'zh' }" @click="setLang('zh')">中文</button>
            <button :class="{ active: lang === 'en' }" @click="setLang('en')">English</button>
          </div>
        </div>

        <!-- 模型 -->
        <div class="setting-group">
          <label>{{ t('settings.model') }}</label>
          <select v-model="settingsModel" class="input-select">
            <option value="sonnet">{{ t('model.sonnet') }}</option>
            <option value="opus">{{ t('model.opus') }}</option>
            <option value="haiku">{{ t('model.haiku') }}</option>
            <option value="claude-sonnet-4-5-20250929">{{ t('model.sonnet45') }}</option>
            <option value="claude-opus-4-6-20251101">{{ t('model.opus46') }}</option>
            <option value="claude-3-5-haiku-20241022">{{ t('model.haiku35') }}</option>
          </select>
        </div>

        <!-- 权限模式 -->
        <div class="setting-group">
          <label>{{ t('settings.permission') }}</label>
          <select v-model="settingsPermission" class="input-select">
            <option value="default">{{ t('settings.permissionDefault') }}</option>
            <option value="acceptEdits">{{ t('settings.permissionAccept') }}</option>
            <option value="plan">{{ t('settings.permissionPlan') }}</option>
            <option value="bypassPermissions">{{ t('settings.permissionBypass') }}</option>
          </select>
        </div>

        <!-- 努力级别 -->
        <div class="setting-group">
          <label>{{ t('settings.effort') }}</label>
          <select v-model="settingsEffort" class="input-select">
            <option value="low">{{ t('settings.effortLow') }}</option>
            <option value="medium">{{ t('settings.effortMedium') }}</option>
            <option value="high">{{ t('settings.effortHigh') }}</option>
            <option value="xhigh">{{ t('settings.effortXhigh') }}</option>
            <option value="max">{{ t('settings.effortMax') }}</option>
          </select>
        </div>

        <!-- API Key -->
        <div class="setting-group">
          <label>{{ t('settings.apiKey') }}</label>
          <input type="password" v-model="settingsApiKey"
                 :placeholder="t('settings.apiKeyPlaceholder')" class="input-text">
          <span class="setting-hint">{{ t('settings.apiKeyHint') }}</span>
        </div>

        <!-- 后端地址 -->
        <div class="setting-group">
          <label>{{ t('settings.backend') }}</label>
          <input type="text" v-model="settingsBackend"
                 :placeholder="t('settings.backendPlaceholder')" class="input-text">
        </div>

        <!-- 项目目录 -->
        <div class="setting-group">
          <label>{{ t('session.project') }}</label>
          <input type="text" v-model="settingsProject"
                 placeholder="/data/data/com.termux/files/home" class="input-text">
        </div>

        <!-- 按钮 -->
        <div class="setting-actions">
          <button class="btn btn-primary" @click="saveSettings">{{ t('settings.save') }}</button>
          <button class="btn btn-ghost" @click="resetSettings">{{ t('settings.reset') }}</button>
        </div>

        <!-- 关于 -->
        <div class="setting-group about-section">
          <label>{{ t('settings.about') }}</label>
          <p class="about-text">{{ t('settings.aboutText') }}</p>
        </div>
      </div>
    </div>

  </main>

  <!-- ═══ 底部输入栏 ═══ -->
  <footer class="footer" v-if="activeTab === 'chat'">
    <div class="input-container">
      <button class="btn-voice" @click="inputText += '🎤 '" :title="t('chat.listening')">🎤</button>
      <input
        class="chat-input"
        type="text"
        v-model="inputText"
        :placeholder="t('chat.placeholder')"
        @keyup.enter="sendMessage"
        @focus="showCommands = false"
        @input="if(inputText === '/') showCommands = true"
        :disabled="isGenerating"
      />
      <button v-if="isGenerating" class="btn-send btn-stop" @click="stopGeneration">
        ⏹
      </button>
      <button v-else class="btn-send" @click="sendMessage" :disabled="!inputText.trim()">
        ➤
      </button>
    </div>
  </footer>

  <!-- ═══ 指令面板 (浮层) ═══ -->
  <div v-if="showCommands" class="command-overlay" @click.self="showCommands = false">
    <div class="command-panel">
      <div class="command-header">
        <h3>{{ t('commands.title') }}</h3>
        <button class="btn-icon" @click="showCommands = false">✕</button>
      </div>
      <input type="text" v-model="commandSearch"
             :placeholder="t('commands.search')" class="command-search">
      <div class="command-list">
        <template v-for="(cmds, group) in commandGroups" :key="group">
          <div v-if="cmds.length > 0" class="command-group">
            <div class="command-group-title">{{ t('commands.sections.' + group) }}</div>
            <button v-for="c in cmds" :key="c.cmd"
                    class="command-item" @click="insertCommand(c.cmd)">
              <span class="command-cmd">{{ c.cmd }}</span>
              <span class="command-desc">{{ c.desc }}</span>
            </button>
          </div>
        </template>
      </div>
    </div>
  </div>

  <!-- ═══ 底部导航 ═══ -->
  <nav class="nav">
    <button v-for="tab in tabs" :key="tab.id"
            :class="['nav-item', { active: activeTab === tab.id }]"
            @click="switchTab(tab.id)">
      <span class="nav-icon">{{ tab.icon }}</span>
      <span class="nav-label">{{ t('nav.' + tab.key) }}</span>
    </button>
  </nav>

</div>`
});

/* ─── 全局方法：Markdown 渲染 ─── */

app.config.globalProperties.renderMarkdown = function(text) {
  if (!text) return '';
  let html = text
    // 转义 HTML
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    // 代码块 ```
    .replace(/```(\w*)\n([\s\S]*?)```/g, '<pre class="code-block"><code>$2</code></pre>')
    // 行内代码 `
    .replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>')
    // 粗体
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    // 斜体
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    // 标题
    .replace(/^### (.+)$/gm, '<h4>$1</h4>')
    .replace(/^## (.+)$/gm, '<h3>$1</h3>')
    .replace(/^# (.+)$/gm, '<h2>$1</h2>')
    // 无序列表
    .replace(/^- (.+)$/gm, '<li>$1</li>')
    // 有序列表
    .replace(/^\d+\. (.+)$/gm, '<li>$1</li>')
    // 换行
    .replace(/\n\n/g, '<br><br>')
    .replace(/\n/g, '<br>');

  // 处理 options XML
  html = html.replace(/&lt;options&gt;([\s\S]*?)&lt;\/options&gt;/g, (_, content) => {
    const items = content.match(/&lt;option&gt;(.*?)&lt;\/option&gt;/g) || [];
    const buttons = items.map(i => {
      const label = i.replace(/&lt;\/?option&gt;/g, '');
      return '<button class="inline-option">' + label + '</button>';
    }).join(' ');
    return '<div class="options-inline">' + buttons + '</div>';
  });

  return html;
};

/* ─── 挂载 ─── */

app.mount('#app');