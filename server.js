#!/usr/bin/env node
/**
 * 多平台自动签到聚合服务
 *
 * 启动:node server.js  ->  浏览器打开 http://127.0.0.1:3000
 * 功能:
 *   - 网页管理多平台多账号(schema 驱动添加、凭证更新、本机读取/扫码绑定)
 *   - 按网页可配置的每日时刻自动签到(服务启动后自动补签当天,失败按账号精准重试)
 *   - 支持手动单账号/全部签到、查看历史记录、自动签到结果通知推送
 *
 * 安全:默认仅监听 127.0.0.1;凭证保存在 data/ 下(勿提交仓库)
 */
'use strict'

const path = require('path')
const express = require('express')

const store = require('./lib/store')
const scheduler = require('./lib/scheduler')
const adapters = require('./lib/adapters')
const notify = require('./lib/notify')
const accounts = require('./lib/accounts')
const stats = require('./lib/stats')
const { runBindSession, MAX_BIND_SESSIONS } = require('./lib/bind/workbuddy')
const { closeSharedBrowser } = require('./lib/browser')

const PORT = Number(process.env.PORT) || 3000
const HOST = process.env.HOST || '127.0.0.1'

/**
 * async 路由包装:异常交给统一错误中间件,避免未捕获 rejection 使进程退出
 * @param {(req, res, next) => Promise<void>} handler
 */
const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next)

/**
 * 本机来源校验(仅对写操作):
 * 服务器监听 127.0.0.1,但任意网页仍可向 localhost 发跨站 POST(localhost CSRF),
 * 这里要求带 Origin 的请求必须与本机 Host 同源;curl 等同机工具无 Origin,直接放行
 */
function isLocalHostHeader(hostHeader) {
  const hostname = String(hostHeader || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
}

/**
 * 创建 Express 应用实例(独立工厂函数,便于测试隔离)
 * @returns {{app: import('express').Express, bindSessions: Map}}
 */
function createApp() {
  const app = express()
  /** sessionId -> {status, qrImage, error, cancelled, context, accountName, updated} */
  const bindSessions = new Map()

  app.use(express.json())
  app.use(express.static(path.join(__dirname, 'public')))

  // 本机同源校验(防 localhost CSRF)
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next()
    const origin = req.headers.origin
    if (!origin) return next()
    try {
      const o = new URL(origin)
      const host = String(req.headers.host || '').toLowerCase()
      if (o.host.toLowerCase() === host && isLocalHostHeader(host)) return next()
    } catch {
      // 非法 Origin,走拒绝分支
    }
    return res.status(403).json({ error: '已拒绝非本机来源的请求' })
  })

  /**
   * 启动 WorkBuddy 扫码绑定或重绑
   * @param {string} name - 账号备注名
   * @param {string} [accountId] - 传入则扫码成功后覆盖该已有账号的 cookie
   * @returns {string} sessionId
   */
  function startWorkbuddyBind(name, accountId = '') {
    const active = [...bindSessions.values()]
      .filter((s) => s.status === 'starting' || s.status === 'qr_ready').length
    if (active >= MAX_BIND_SESSIONS) {
      const err = new Error('已有绑定任务进行中,请先完成或取消后再试')
      err.status = 429
      throw err
    }

    const sessionId = `bind_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const session = {
      status: 'starting',
      qrImage: null,
      qrMime: 'image/png',
      error: null,
      cancelled: false,
      context: null,
      accountName: '',
      updated: false,
    }
    bindSessions.set(sessionId, session)

    ;(async () => {
      try {
        const cookie = await runBindSession(session)
        // 超时或已取消,状态由绑定模块设置
        if (!cookie) return

        if (accountId) {
          const { existing, account } = accounts.updateAccountValidated(accountId, { credential: { cookie } })
          if (existing) {
            session.status = 'failed'
            session.error = `该登录态已绑定到账号「${account.name}」,请勿重复绑定`
            return
          }
          session.accountName = account.name
          session.updated = true
        } else {
          const { account } = accounts.addAccountValidated('workbuddy', name || '', { cookie })
          session.accountName = account.name
        }
        session.status = 'success'
      } catch (e) {
        // 用户主动取消时上下文会被关闭,这里不再上报为失败
        if (session.cancelled) return
        session.status = 'failed'
        session.error = e.message
      } finally {
        // 成功后保留一段时间供前端轮询,之后清理会话
        setTimeout(() => bindSessions.delete(sessionId), 3 * 60 * 1000).unref?.()
      }
    })()

    return sessionId
  }

  // ============================================================
  // API 路由
  // ============================================================

  /** 调度状态:下次自动签到时间与当前调度参数 */
  app.get('/api/status', (req, res) => {
    res.json(scheduler.getNextRun())
  })

  /** 账号列表(凭证脱敏) */
  app.get('/api/accounts', (req, res) => {
    const list = store.loadAccounts()
    const fallback = accounts.latestHistoryByAccount(list)
    res.json(list.map((a) => ({
      id: a.id,
      platform: a.platform,
      name: a.name,
      credentialMasked: accounts.maskCredential(a),
      createdAt: a.createdAt,
      updatedAt: a.updatedAt || null,
      lastCheckin: a.lastCheckin || fallback.get(a.id) || null,
    })))
  })

  /** 平台列表(前端据此自动渲染「添加账号」与「更新凭证」表单) */
  app.get('/api/platforms', (req, res) => {
    res.json(adapters.listAdapters())
  })

  /**
   * 通用添加账号:字段校验与判重规则由平台适配器决定
   * body: { platform, name?, credential: {schema 声明的字段} }
   */
  app.post('/api/accounts', (req, res) => {
    const platform = String(req.body?.platform || '').trim()
    const name = String(req.body?.name || '').trim()
    const credential = req.body?.credential
    if (!platform) {
      return res.status(400).json({ error: 'platform 不能为空' })
    }
    if (!adapters.getAdapter(platform)) {
      return res.status(400).json({ error: `未知平台:${platform}` })
    }
    if (!credential || typeof credential !== 'object') {
      return res.status(400).json({ error: 'credential 不能为空' })
    }

    try {
      const { existing, account } = accounts.addAccountValidated(platform, name, credential)
      res.json({ ok: true, existing, id: account.id, name: account.name })
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message })
    }
  })

  /**
   * 更新已有账号(备注名或凭证)
   * body: { name?, credential? }
   */
  app.put('/api/accounts/:id', (req, res) => {
    const { name, credential } = req.body || {}
    if (name === undefined && credential === undefined) {
      return res.status(400).json({ error: '请提供要更新的 name 或 credential' })
    }
    try {
      const { existing, account } = accounts.updateAccountValidated(req.params.id, { name, credential })
      if (existing) {
        return res.status(409).json({ error: `凭证与已有账号「${account.name}」重复` })
      }
      res.json({ ok: true, id: account.id, name: account.name })
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message })
    }
  })

  /**
   * 从本机客户端一键读取登录态并添加账号(仅支持 readLocalCredential 的平台)
   */
  app.post('/api/accounts/:platform/local', wrap(async (req, res) => {
    const platform = String(req.params.platform || '').trim()
    const adapter = adapters.getAdapter(platform)
    if (!adapter || typeof adapter.readLocalCredential !== 'function') {
      return res.status(400).json({ error: `平台 ${platform} 不支持从本机读取登录态` })
    }
    const name = String(req.body?.name || '').trim()
    const credential = await adapter.readLocalCredential()
    const { existing, account } = accounts.addAccountValidated(
      platform,
      name || `${adapter.name} 本机账号`,
      credential,
    )
    res.json({ ok: true, existing, id: account.id, name: account.name })
  }))

  /**
   * 从本机客户端一键刷新已有账号的凭证(token 过期时免删号重加)
   */
  app.post('/api/accounts/:id/refresh-local', wrap(async (req, res) => {
    const target = store.getAccount(req.params.id)
    if (!target) {
      return res.status(404).json({ error: '账号不存在' })
    }
    const adapter = adapters.getAdapter(target.platform)
    if (!adapter || typeof adapter.readLocalCredential !== 'function') {
      return res.status(400).json({ error: `平台 ${target.platform} 不支持从本机刷新凭证` })
    }
    const credential = await adapter.readLocalCredential()
    const { existing, account } = accounts.updateAccountValidated(target.id, { credential })
    if (existing) {
      return res.status(409).json({ error: `本机读取的凭证与已有账号「${account.name}」重复` })
    }
    res.json({ ok: true, id: account.id, name: account.name })
  }))

  /** 发起 WorkBuddy 扫码绑定(可选 accountId 表示为已有账号重新扫码续期) */
  app.post('/api/bind/workbuddy/start', (req, res) => {
    const name = String(req.body?.name || '').trim()
    const accountId = String(req.body?.accountId || '').trim()
    if (accountId) {
      const target = store.getAccount(accountId)
      if (!target) {
        return res.status(404).json({ error: '账号不存在' })
      }
      if (target.platform !== 'workbuddy') {
        return res.status(400).json({ error: '仅 WorkBuddy 账号支持扫码更新' })
      }
    }
    try {
      res.json({ sessionId: startWorkbuddyBind(name, accountId) })
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message })
    }
  })

  /** 查询绑定进度 */
  app.get('/api/bind/workbuddy/status/:sessionId', (req, res) => {
    const session = bindSessions.get(req.params.sessionId)
    if (!session) {
      return res.status(404).json({ error: '绑定会话不存在或已过期' })
    }
    res.json({
      status: session.status,
      qrImage: session.qrImage,
      qrMime: session.qrMime || 'image/png',
      error: session.error,
      accountName: session.accountName,
      updated: session.updated === true,
    })
  })

  /** 取消绑定:关闭浏览器上下文,避免用户关掉弹窗后后台仍继续扫码 */
  app.post('/api/bind/workbuddy/cancel/:sessionId', wrap(async (req, res) => {
    const session = bindSessions.get(req.params.sessionId)
    if (!session) {
      return res.status(404).json({ error: '绑定会话不存在或已过期' })
    }
    session.cancelled = true
    session.status = 'cancelled'
    bindSessions.delete(req.params.sessionId)
    // 关闭上下文让阻塞中的导航/轮询尽快退出
    if (session.context) await session.context.close().catch(() => {})
    res.json({ ok: true })
  }))

  /** 手动签到单个账号 */
  app.post('/api/accounts/:id/checkin', wrap(async (req, res) => {
    const account = store.getAccount(req.params.id)
    if (!account) {
      return res.status(404).json({ error: '账号不存在' })
    }
    res.json(await scheduler.runOne(account))
  }))

  /** 手动签到全部账号(进行中的自动任务结束后会补签剩余账号,保证结果完整) */
  app.post('/api/checkin/all', wrap(async (req, res) => {
    res.json(await scheduler.runAllAccounts())
  }))

  /** 删除账号 */
  app.delete('/api/accounts/:id', (req, res) => {
    const ok = store.removeAccount(req.params.id)
    res.json({ ok })
  })

  /** 签到历史 */
  app.get('/api/history', (req, res) => {
    res.json(store.loadHistory(50))
  })

  /**
   * 签到统计:近 7/30 天的成功率、每日趋势与按平台/账号拆分
   * 只统计历史文件里实际存在的记录,不做缺失天数的补算
   */
  app.get('/api/stats', (req, res) => {
    res.json(stats.buildStats(Number(req.query.days) || undefined))
  })

  // ============================================================
  // 应用设置(通知推送 + 定时调度)
  // ============================================================

  /** 读取设置:通知渠道 secret 不回显明文,附带当前调度配置 */
  app.get('/api/settings', (req, res) => {
    const saved = store.loadSettings()
    const savedNotify = saved.notify || {}
    const channels = notify.channelDefs().map((def) => ({
      id: def.id,
      label: def.label,
      fields: def.fields.map((f) => {
        const value = String(savedNotify.channels?.[def.id]?.[f.key] || '')
        return {
          key: f.key,
          label: f.label,
          secret: f.secret === true,
          configured: value !== '',
        }
      }),
    }))
    res.json({
      onlyFail: savedNotify.onlyFail === true,
      channels,
      schedule: scheduler.getScheduleConfig(),
    })
  })

  /**
   * 保存设置(支持只更新通知、只更新调度或同时更新)
   * 通知 secret 字段留空提交表示保持原值
   */
  app.post('/api/settings', (req, res) => {
    const body = req.body || {}
    const cur = store.loadSettings()
    const next = { ...cur }

    if (body.channels !== undefined || body.onlyFail !== undefined) {
      const curNotify = cur.notify || {}
      const nextNotify = {
        ...curNotify,
        onlyFail: body.onlyFail === true,
        channels: {},
      }
      const incoming = body.channels || {}
      for (const def of notify.channelDefs()) {
        const old = curNotify.channels?.[def.id] || {}
        const incomingCh = incoming[def.id] || {}
        const merged = {}
        for (const f of def.fields) {
          const v = String(incomingCh[f.key] ?? '').trim()
          merged[f.key] = (f.secret && v === '') ? (old[f.key] || '') : v
        }
        nextNotify.channels[def.id] = merged
      }
      next.notify = nextNotify
    }

    if (body.schedule !== undefined) {
      const checked = scheduler.validateScheduleInput(body.schedule)
      if (!checked.ok) {
        return res.status(400).json({ error: checked.error })
      }
      next.schedule = checked.value
    }

    store.saveSettings(next)
    res.json({ ok: true, schedule: scheduler.getScheduleConfig() })
  })

  /** 发送测试通知(使用已保存的配置) */
  app.post('/api/notify/test', wrap(async (req, res) => {
    res.json(await notify.testNotification())
  }))

  /** 统一错误处理:async 路由抛出的异常在这里兜底,避免进程崩溃 */
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error('[server] 请求处理异常:', err.message)
    if (!res.headersSent) {
      res.status(err.status || 500).json({ error: err.message || '服务器内部错误' })
    }
  })

  return { app, bindSessions }
}

/**
 * 启动 HTTP 服务与定时调度器
 * @param {{port?: number, host?: string, enableScheduler?: boolean}} [options]
 * @returns {Promise<{server: import('http').Server, port: number, host: string, close: () => Promise<void>}>}
 */
function startServer(options = {}) {
  const host = options.host || HOST
  const port = options.port !== undefined ? options.port : PORT
  const enableScheduler = options.enableScheduler !== false
  const { app } = createApp()

  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => {
      const addr = server.address()
      const actualPort = typeof addr === 'object' && addr ? addr.port : port
      const cfg = scheduler.getScheduleConfig()
      const pad = (n) => String(n).padStart(2, '0')
      console.log(`[server] 签到服务已启动: http://${host}:${actualPort}`)
      console.log(
        cfg.enabled
          ? `[server] 启动后会自动补签当天,此后每天 ${pad(cfg.hour)}:${pad(cfg.minute)} 自动签到(Ctrl+C 停止)`
          : '[server] 自动调度当前已暂停,可在网页「调度设置」中开启(Ctrl+C 停止)',
      )
      if (enableScheduler) scheduler.start()
      resolve({
        server,
        port: actualPort,
        host,
        close: () => new Promise((res) => {
          scheduler.stop()
          server.close(() => res())
        }),
      })
    })
    server.on('error', reject)
  })
}

if (require.main === module) {
  startServer().catch((e) => {
    console.error('[server] 启动失败:', e.message)
    process.exit(1)
  })

  // 优雅退出:停掉调度器并关闭共享浏览器,避免 Chromium 进程残留
  let shuttingDown = false
  function shutdown() {
    if (shuttingDown) return
    shuttingDown = true
    console.log('[server] 正在退出...')
    scheduler.stop()
    closeSharedBrowser().finally(() => process.exit(0))
    // 兜底:浏览器关闭卡住时 3 秒后强制退出
    setTimeout(() => process.exit(0), 3000).unref()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

module.exports = { createApp, startServer }
