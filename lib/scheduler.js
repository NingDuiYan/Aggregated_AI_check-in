#!/usr/bin/env node
/**
 * 定时调度:每天按配置时间自动给全部待签账号签到
 *
 * 不再依赖「精确命中某一分钟」:每分钟检查一次,只要当天到了执行时刻且还有账号
 * 没有签成,就执行签到。服务重启、电脑睡眠错过设定时刻也能在恢复后自动补签。
 * 失败时按配置的重试间隔重试,当天最多尝试 maxAttempts 次;重试只处理尚未签成的账号。
 * 调度配置保存在 data/settings.json 的 schedule 字段,修改后实时生效,无需重启服务。
 */
'use strict'

const { doCheckin } = require('./checkin')
const adapters = require('./adapters')
const store = require('./store')
const notify = require('./notify')

// 默认调度参数(可在网页「调度设置」中覆盖)
const DEFAULT_SCHEDULE = {
  enabled: true,
  hour: 8,
  minute: 30,
  retryIntervalMinutes: 30,
  maxAttempts: 3,
}

// 多账号并行签到上限(WorkBuddy 签到要走浏览器上下文,完全串行多账号时太慢)
const CHECKIN_CONCURRENCY = 3

// 每分钟检查的定时器句柄
let checkTimer = null

/**
 * 规范化并校验调度配置(非法字段回退默认值或夹在合法区间)
 * @param {object} [raw]
 * @returns {{enabled: boolean, hour: number, minute: number, retryIntervalMinutes: number, maxAttempts: number}}
 */
function normalizeSchedule(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const clampInt = (val, min, max, fallback) => {
    const n = Number(val)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, Math.trunc(n)))
  }
  return {
    enabled: src.enabled === undefined ? DEFAULT_SCHEDULE.enabled : src.enabled === true,
    hour: clampInt(src.hour, 0, 23, DEFAULT_SCHEDULE.hour),
    minute: clampInt(src.minute, 0, 59, DEFAULT_SCHEDULE.minute),
    retryIntervalMinutes: clampInt(src.retryIntervalMinutes, 5, 240, DEFAULT_SCHEDULE.retryIntervalMinutes),
    maxAttempts: clampInt(src.maxAttempts, 1, 10, DEFAULT_SCHEDULE.maxAttempts),
  }
}

/**
 * 严格校验前端提交的调度配置(用于 API 拒绝越界输入)
 * @param {object} raw
 * @returns {{ok: true, value: object} | {ok: false, error: string}}
 */
function validateScheduleInput(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'schedule 必须为对象' }
  }
  const enabled = raw.enabled === true
  const hour = Number(raw.hour)
  const minute = Number(raw.minute)
  const retryIntervalMinutes = Number(raw.retryIntervalMinutes)
  const maxAttempts = Number(raw.maxAttempts)

  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    return { ok: false, error: '执行小时需为 0~23 的整数' }
  }
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
    return { ok: false, error: '执行分钟需为 0~59 的整数' }
  }
  if (!Number.isInteger(retryIntervalMinutes) || retryIntervalMinutes < 5 || retryIntervalMinutes > 240) {
    return { ok: false, error: '重试间隔需为 5~240 分钟的整数' }
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
    return { ok: false, error: '单日最大尝试次数需为 1~10 的整数' }
  }
  return { ok: true, value: { enabled, hour, minute, retryIntervalMinutes, maxAttempts } }
}

/**
 * 读取当前生效的调度配置
 * @returns {{enabled: boolean, hour: number, minute: number, retryIntervalMinutes: number, maxAttempts: number}}
 */
function getScheduleConfig() {
  const settings = store.loadSettings()
  return normalizeSchedule(settings.schedule)
}

/**
 * 生成本地日期键 YYYY-MM-DD
 * @param {Date} [date]
 * @returns {string}
 */
function localDateKey(date = new Date()) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * 账号今天是否还需要签到:从未签过、上次失败、或最近一次成功不在当前轮次内
 * 多数平台按本地自然日判断;Qoder 这类「当天 10:00 到次日 09:59」的平台由适配器
 * 通过 dayStart(now) 声明本轮起点,必须单独判断——否则次日早上 8:30 看到的仍是
 * 上一轮,已签也会被当成没签,反复请求并耗尽当天重试次数
 * @param {{platform?: string, lastCheckin?: {ok: boolean, time: string}}} account
 * @param {string} today - 本地日期键(平台自定义轮次时不参与判断)
 * @param {number} [now] - 当前时间戳,便于测试注入
 * @returns {boolean}
 */
function needsCheckinToday(account, today, now = Date.now()) {
  const last = account.lastCheckin
  if (!last || !last.ok) return true
  const lastTime = new Date(last.time).getTime()
  if (!Number.isFinite(lastTime)) return true

  const adapter = account.platform ? adapters.getAdapter(account.platform) : null
  if (adapter && typeof adapter.dayStart === 'function') {
    const start = adapter.dayStart(now)
    if (Number.isFinite(start)) return lastTime < start
  }
  return localDateKey(new Date(lastTime)) !== today
}

/**
 * 有限并发遍历(零依赖),结果按原始顺序返回
 * @param {Array} items
 * @param {number} limit 并发上限
 * @param {(item: *, index: number) => Promise<*>} fn
 * @returns {Promise<Array>}
 */
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length)
  let cursor = 0
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await fn(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

// 进行中的签到任务:手动「全部签到」与自动调度共用,重复触发时直接复用结果,
// 避免两路任务同时写历史、重复请求签到接口
let inFlight = null

/**
 * 给单个账号签到并写历史(手动单账号签到与批量签到共用,避免两处逻辑分叉)
 * @param {{id: string, platform: string, name: string, credential: object}} account
 * @returns {Promise<{accountId: string, accountName: string, platform: string, ok: boolean, already: boolean, expired: boolean, message: string}>}
 */
async function runOne(account) {
  const result = await doCheckin(account)
  const entry = {
    accountId: account.id,
    accountName: account.name,
    platform: account.platform,
    ok: result.ok,
    already: result.already === true,
    expired: result.expired === true,
    message: result.message,
  }
  // store 写入均为同步操作,单线程下不会互相覆盖
  store.appendHistory(entry)
  store.updateAccountResult(account.id, result)
  return entry
}

/**
 * 给全部(或指定)账号签到并写历史
 * @param {{accounts?: Array}} [options] - 指定账号列表(自动重试用);不传则签全部账号
 * @returns {Promise<Array<{accountId: string, accountName: string, platform: string, ok: boolean, already?: boolean, message: string}>>}
 */
async function runAll(options = {}) {
  if (inFlight) return inFlight
  inFlight = (async () => {
    try {
      const accounts = Array.isArray(options.accounts) ? options.accounts : store.loadAccounts()
      return await mapWithConcurrency(accounts, CHECKIN_CONCURRENCY, (account) => runOne(account))
    } finally {
      inFlight = null
    }
  })()
  return inFlight
}

/**
 * 手动「全部签到」:若自动任务正在进行,先等它结束再补签剩余账号,
 * 并把当天已签成的账号补进结果,保证前端统计的是全部账号而非某个子集
 * @returns {Promise<Array>} 全部账号的签到结果
 */
async function runAllAccounts() {
  const results = []
  if (inFlight) {
    const running = await inFlight.catch(() => [])
    results.push(...running)
  }

  const today = localDateKey()
  const all = store.loadAccounts()
  const remaining = all.filter((a) => needsCheckinToday(a, today))
  if (remaining.length) {
    results.push(...await runAll({ accounts: remaining }))
  }

  // 当天已签成但不在本次结果里的账号,补一条「已签到」记录用于汇总
  const seen = new Set(results.map((item) => item.accountId))
  all.forEach((a) => {
    if (!seen.has(a.id) && !needsCheckinToday(a, today)) {
      results.push({
        accountId: a.id,
        accountName: a.name,
        platform: a.platform,
        ok: true,
        already: true,
        expired: false,
        message: '今日已签到',
      })
    }
  })
  return results
}

/**
 * 当天需要时执行自动签到
 * @returns {Promise<Array|null>} 执行结果,未执行时返回 null
 */
async function maybeRunDaily() {
  const cfg = getScheduleConfig()
  if (!cfg.enabled) return null

  const retryIntervalMs = cfg.retryIntervalMinutes * 60 * 1000
  const now = new Date()
  const today = localDateKey(now)
  const state = store.loadState()
  const pending = store.loadAccounts().filter((a) => needsCheckinToday(a, today))

  // 没有待签账号:当天视为已完成,记下日期,后续不再空转
  if (!pending.length) {
    if (state.lastRunDate !== today) {
      store.saveState({ ...state, lastRunDate: today })
    }
    return null
  }
  // 还没到执行时刻
  if (now.getHours() * 60 + now.getMinutes() < cfg.hour * 60 + cfg.minute) return null
  // 当天重试次数用尽
  const attemptsToday = state.lastAttemptDate === today ? Number(state.lastAttempts || 0) : 0
  if (attemptsToday >= cfg.maxAttempts) return null
  // 距上次尝试不足重试间隔,等待下一轮
  if (state.lastAttemptAt && Date.now() - state.lastAttemptAt < retryIntervalMs) return null

  const attempts = state.lastAttemptDate === today ? Number(state.lastAttempts || 0) : 0
  const nextAttempt = attempts + 1
  store.saveState({ ...state, lastAttemptDate: today, lastAttemptAt: Date.now(), lastAttempts: nextAttempt })

  console.log(`[scheduler] 开始自动签到(当天第 ${nextAttempt} 次,待处理 ${pending.length} 个账号)`)
  const results = await runAll({ accounts: pending })

  // 只重试失败账号:全部处理完(签成/已签/跳过)才算当天收工
  // runAll 可能耗时较长,跨天时按新日期判断
  const dayAfter = localDateKey()
  const remaining = store.loadAccounts().filter((a) => needsCheckinToday(a, dayAfter))
  if (!remaining.length) {
    store.saveState({ ...state, lastRunDate: dayAfter, lastAttemptDate: dayAfter, lastAttemptAt: Date.now(), lastAttempts: nextAttempt })
  }

  results.forEach((item) => {
    console.log(`[scheduler] ${item.platform}/${item.accountName}: ${item.ok ? 'OK' : 'FAIL'} - ${item.message}`)
  })

  // 自动签到结束后推送结果汇总(推送失败不影响主流程)
  notify.sendCheckinSummary(results, { attempt: nextAttempt }).catch(() => {})
  return results
}

/**
 * 启动调度器:启动即补签一次,之后每分钟检查
 */
function start() {
  maybeRunDaily().catch((e) => console.error('[scheduler] 自动签到异常:', e.message))
  checkTimer = setInterval(() => {
    maybeRunDaily().catch((e) => console.error('[scheduler] 自动签到异常:', e.message))
  }, 60 * 1000)
}

/** 停止调度器(服务退出时调用) */
function stop() {
  if (checkTimer) {
    clearInterval(checkTimer)
    checkTimer = null
  }
}

/**
 * 计算下次自动签到时间与当前调度配置摘要
 * @returns {{
 *   enabled: boolean,
 *   scheduleTime: string,
 *   retryIntervalMinutes: number,
 *   maxAttempts: number,
 *   nextRunAt: string|null,
 *   pending: boolean,
 * }}
 */
function getNextRun() {
  const cfg = getScheduleConfig()
  const pad = (n) => String(n).padStart(2, '0')
  const scheduleTime = `${pad(cfg.hour)}:${pad(cfg.minute)}`
  const base = {
    enabled: cfg.enabled,
    scheduleTime,
    retryIntervalMinutes: cfg.retryIntervalMinutes,
    maxAttempts: cfg.maxAttempts,
  }

  if (!cfg.enabled) {
    return { ...base, nextRunAt: null, pending: false }
  }

  const now = new Date()
  const today = localDateKey(now)
  const state = store.loadState()

  const attempts = state.lastAttemptDate === today ? Number(state.lastAttempts || 0) : 0
  const exhausted = attempts >= cfg.maxAttempts
  // 以账号实际待签状态为准:当天收工后新增的账号仍应显示「待补签」
  const pendingCount = store.loadAccounts().filter((a) => needsCheckinToday(a, today)).length

  const slot = new Date(now)
  slot.setHours(cfg.hour, cfg.minute, 0, 0)
  const tomorrow = new Date(slot)
  tomorrow.setDate(tomorrow.getDate() + 1)

  // 全部签成,或重试次数用尽(即便还有失败账号,也等明天再试)
  if (pendingCount === 0 || exhausted) {
    return { ...base, nextRunAt: tomorrow.toISOString(), pending: false }
  }

  // 还没到今天的执行时刻
  if (now < slot) {
    return { ...base, nextRunAt: slot.toISOString(), pending: false }
  }

  // 已过执行时刻:若在等重试窗口,给出具体时刻;否则一分钟内就会补签
  const retryIntervalMs = cfg.retryIntervalMinutes * 60 * 1000
  const nextAttemptAt = Number(state.lastAttemptAt || 0) + retryIntervalMs
  const waitingRetry = state.lastAttemptDate === today && nextAttemptAt > Date.now()
  if (waitingRetry) {
    return { ...base, nextRunAt: new Date(nextAttemptAt).toISOString(), pending: false }
  }
  return { ...base, nextRunAt: now.toISOString(), pending: true }
}

module.exports = {
  DEFAULT_SCHEDULE,
  normalizeSchedule,
  validateScheduleInput,
  getScheduleConfig,
  start,
  stop,
  runOne,
  runAll,
  runAllAccounts,
  maybeRunDaily,
  getNextRun,
  needsCheckinToday,
}
