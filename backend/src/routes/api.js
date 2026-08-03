/**
 * REST API 路由
 * 
 * 提供 HTTP 接口用于会话管理、状态查询等操作。
 * WebSocket 用于实时通信，REST 用于 CRUD 操作。
 */

const { Router } = require('express');

/**
 * 创建 API 路由
 * @param {import('../session').SessionManager} sessionManager
 * @returns {Router}
 */
function createApiRouter(sessionManager) {
  const router = Router();

  // ── 健康检查 ──
  router.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      version: '1.0.0',
      uptime: process.uptime(),
      sessions: sessionManager._sessions.size,
      timestamp: Date.now(),
    });
  });

  // ── 会话列表 ──
  router.get('/sessions', (req, res) => {
    const filter = {};
    if (req.query.cwd) filter.cwd = req.query.cwd;
    if (req.query.status) filter.status = req.query.status;
    if (req.query.project) filter.projectName = req.query.project;

    const sessions = sessionManager.list(filter);
    res.json({ sessions: sessions.map(s => s.toJSON()) });
  });

  // ── 创建会话 ──
  router.post('/sessions', (req, res) => {
    const { cwd, model, permissionMode, projectName } = req.body;

    if (!cwd) {
      return res.status(400).json({ error: '缺少 cwd 参数（项目工作目录）' });
    }

    const session = sessionManager.create({
      cwd,
      model: model || 'sonnet',
      permissionMode: permissionMode || 'default',
      projectName: projectName || undefined,
    });

    res.status(201).json({ session: session.toJSON() });
  });

  // ── 获取会话详情 ──
  router.get('/sessions/:id', (req, res) => {
    const session = sessionManager.get(req.params.id);
    if (!session) {
      return res.status(404).json({ error: '会话不存在' });
    }
    res.json({ session: session.toJSON() });
  });

  // ── 发送消息（运行会话） ──
  router.post('/sessions/:id/message', async (req, res) => {
    const session = sessionManager.get(req.params.id);
    if (!session) {
      return res.status(404).json({ error: '会话不存在' });
    }

    const { content, mode } = req.body;
    if (!content) {
      return res.status(400).json({ error: '缺少 content 参数（消息内容）' });
    }

    try {
      // 如果会话已经在运行中，使用 continue
      const isNew = session.messages.length === 0;
      const result = isNew
        ? await sessionManager.run(req.params.id, content)
        : await sessionManager.continue(req.params.id, content);

      res.json({
        sessionId: session.id,
        result,
        session: session.toJSON(),
      });
    } catch (err) {
      res.status(500).json({
        error: err.message,
        sessionId: session.id,
      });
    }
  });

  // ── 停止会话 ──
  router.post('/sessions/:id/stop', (req, res) => {
    const stopped = sessionManager.stop(req.params.id);
    if (!stopped) {
      return res.status(404).json({ error: '会话不存在' });
    }
    res.json({ status: 'stopped', sessionId: req.params.id });
  });

  // ── 删除会话 ──
  router.delete('/sessions/:id', (req, res) => {
    const removed = sessionManager.remove(req.params.id);
    if (!removed) {
      return res.status(404).json({ error: '会话不存在' });
    }
    res.json({ status: 'removed', sessionId: req.params.id });
  });

  // ── 获取会话状态 ──
  router.get('/sessions/:id/status', (req, res) => {
    const session = sessionManager.get(req.params.id);
    if (!session) {
      return res.status(404).json({ error: '会话不存在' });
    }
    res.json({
      sessionId: session.id,
      status: session.status,
      isRunning: session._process?.isRunning || false,
      messageCount: session.messages.length,
      usage: session.usage,
      cost: session.totalCost,
    });
  });

  // ── 获取变更文件列表 ──
  router.get('/sessions/:id/files', (req, res) => {
    const session = sessionManager.get(req.params.id);
    if (!session) {
      return res.status(404).json({ error: '会话不存在' });
    }
    res.json({
      sessionId: session.id,
      files: session.changedFiles,
    });
  });

  // ── 获取 Claude Code 项目列表 ──
  router.get('/projects', (req, res) => {
    const fs = require('fs');
    const path = require('path');
    const { CLAUDE_DIR } = require('../claude');

    try {
      if (!fs.existsSync(CLAUDE_DIR)) {
        return res.json({ projects: [] });
      }
      const dirs = fs.readdirSync(CLAUDE_DIR, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => ({
          name: d.name,
          path: path.join(CLAUDE_DIR, d.name),
        }));
      res.json({ projects: dirs });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

module.exports = { createApiRouter };