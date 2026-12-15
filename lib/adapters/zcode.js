#!/usr/bin/env node
/**
 * ZCode(智谱 GLM Coding)适配器:领取 ZCode 每日礼包
 * 与 ZCode 桌面端一致,礼包按客户端横幅投放:
 *   GET  {ZCODE}/api/v1/marketing/touch?seq=0             横幅投放,data.deliveries 内含 claim_zcode_plan
 *   POST {ZCODE}/api/v1/zcode-plan/billing/claim          {"plan_id": ...}
 * 凭证是 ZCode 客户端登录态的会话 token,不是 GLM Coding Plan 的 api key
 * 适配器接口约定见 lib/adapters/index.js
 */
'use strict'

const crypto = require('node:crypto')

// 不设超时的 fetch 一旦卡住会拖死整个签到任务,必须兜底
const HTTP_TIMEOUT = 20000
const ZCODE = 'https://zcode.z.ai'

// 接口按客户端版本投放:版本过低时横幅 feed 会直接返回空,必须带上较新的版本号
const APP_VERSION = '4.2.0'
const USER_AGENT = `ZCode/${APP_VERSION}`

// /billing/claim 的业务码
const CODE = {
  OK: 0,
  CLAIMED_ALREADY: 1003,
  NOT_ELIGIBLE: 1004,
  RATE_LIMITED: 3002,
  CAPTCHA: 3007,
}
const CLAIM_ACTION = 'claim_zcode_plan'

/** 客户端上报的平台标识,如 win32-x64 */
function platformTag() {
  return `${process.platform}-${process.arch}`
}

/**
 * 由 token 派生稳定的设备 ID:同一账号每次运行都相同,避免服务端当成新设备
 * @param {string} seed
 * @returns {string} v4 形态的 UUID
 */
function deviceIdOf(seed) {
  const h = crypto.createHash('sha256').update(`zcode-device\0${seed}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/**
 * 发一次请求并解析 JSON
 * @param {string} url
 * @param {{method?: string, token: string, deviceId: string, body?: string}} options
 * @returns {Promise<{status: number, json: object}>}
 */
async function call(url, { method = 'GET', token, deviceId, body } = {}) {
  const headers = {
    accept: 'application/json',
    'user-agent': USER_AGENT,
    authorization: `Bearer ${token}`,
    'x-device-mid': deviceId,
    'x-client-language': 'zh-CN',
    'x-zcode-app-version': APP_VERSION,
    'x-platform': platformTag(),
  }
  if (method === 'POST') headers['content-type'] = 'application/json'

  let res
  try {
    res = await fetch(url, {
      method,
      headers,
      ...(method === 'POST' ? { body: body ?? '{}' } : {}),
      signal: AbortSignal.timeout(HTTP_TIMEOUT),
    })
  } catch (e) {
    const reason = e.name === 'TimeoutError' ? '请求超时' : (e.cause?.code || e.message)
    throw new Error(`ZCode 接口网络异常:${reason}`)
  }
  const text = await res.text()
  let json = {}
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    // 非 JSON 响应(风控页等)按空对象处理,由调用方结合状态码判断
  }
  return { status: res.status, json }
}

/**
 * 从横幅投放里找出可领取的礼包
 * 按钮可能嵌在横幅的任意层级,因此递归查找,不依赖固定路径
 * @param {object} payload touch 接口响应
 * @returns {Array<{planId: string, name: string}>}
 */
function collectPlans(payload) {
  const deliveries = payload?.data?.deliveries
  if (!Array.isArray(deliveries)) return []

  const plans = []
  const names = []
  const walk = (v, depth) => {
    if (!v || typeof v !== 'object' || depth > 12) return
    if (Array.isArray(v)) {
      v.forEach((item) => walk(item, depth + 1))
      return
    }
    const planId = v?.args?.plan_id
    if (v.type === CLAIM_ACTION && typeof planId === 'string' && planId.trim()) {
      plans.push(planId.trim())
    }
    if (typeof v?.zcode_plan?.name === 'string') names.push(v.zcode_plan.name)
    Object.keys(v).forEach((k) => walk(v[k], depth + 1))
  }
  deliveries.forEach((d) => walk(d, 0))

  const result = []
  plans.forEach((planId) => {
    if (!result.some((p) => p.planId === planId)) {
      result.push({ planId, name: names[0] || planId })
    }
  })
  return result
}

/**
 * 领取一个礼包,返回归一化结果
 * @param {string} planId
 * @param {{token: string, deviceId: string}} options
 * @returns {Promise<{outcome: string, message: string}>}
 */
async function claimOne(planId, { token, deviceId }) {
  const res = await call(`${ZCODE}/api/v1/zcode-plan/billing/claim`, {
    method: 'POST',
    token,
    deviceId,
    body: JSON.stringify({ plan_id: planId }),
  })
  if (res.status === 401 || res.status === 403) return { outcome: 'expired', message: '登录已失效' }

  const raw = res.json?.code
  const code = raw !== undefined && String(raw).trim() !== '' ? Number(raw) : NaN
  const msg = typeof res.json?.msg === 'string' ? res.json.msg : ''

  if (res.status === 429 || code === CODE.RATE_LIMITED) return { outcome: 'failed', message: msg || '被限流' }
  if (code === CODE.CAPTCHA || /captcha/i.test(msg)) {
    // 客户端的领取带阿里云安全校验头,只有 App 能生成,这里如实告知
    return { outcome: 'captcha', message: msg || '需要客户端安全校验' }
  }
  if (code === CODE.CLAIMED_ALREADY) return { outcome: 'already', message: msg || '今天已领取' }
  if (code === CODE.NOT_ELIGIBLE) return { outcome: 'failed', message: msg || '暂无领取资格' }
  if (code === CODE.OK && res.status < 400) return { outcome: 'claimed', message: '领取成功' }
  if (!Number.isFinite(code)) {
    return { outcome: 'failed', message: `响应无法解析 HTTP ${res.status}` }
  }
  return { outcome: 'failed', message: `${msg || '领取失败'}(code=${code})` }
}

module.exports = {
  id: 'zcode',
  name: 'ZCode',
  description: 'ZCode(智谱 GLM Coding)客户端,用登录态会话 token 领取每日礼包',
  credentialSchema: [
    { key: 'sessionToken', label: 'SESSION_TOKEN', required: true, placeholder: 'ZCode 客户端登录态会话 token(非 API Key)' },
    { key: 'deviceId', label: 'DEVICE_ID', required: false, placeholder: '留空则按 token 自动派生' },
  ],
  dedupeKey: (credential) => credential.sessionToken,
  // 支持从本机 ZCode 客户端直接读取登录态(新版客户端走系统钥匙串)
  supportsLocalRead: true,
  readLocalCredential: () => require('../local/zcode').readLocalZcodeCredential(),

  /**
   * ZCode 每日礼包领取
   * @param {object} credential
   * @returns {Promise<{ok: boolean, expired: boolean, already?: boolean, message: string}>}
   */
  async checkin(credential) {
    const token = String(credential.sessionToken || '').trim()
    if (!token) return { ok: false, expired: false, message: '缺少 ZCode 会话 token' }
    const deviceId = String(credential.deviceId || '').trim() || deviceIdOf(token)

    const feed = await call(`${ZCODE}/api/v1/marketing/touch?seq=0`, { token, deviceId })
    if (feed.status === 401 || feed.status === 403) {
      return { ok: false, expired: true, message: 'ZCode 登录已失效,请重新登录客户端后更新 token' }
    }
    if (feed.status >= 400) {
      return { ok: false, expired: false, message: `读取礼包投放失败 HTTP ${feed.status}` }
    }

    const plans = collectPlans(feed.json)
    if (!plans.length) {
      // 礼包按横幅投放且可能在一天中陆续出现,这里返回未完成以便调度重试
      return { ok: false, expired: false, message: '当前没有可领取的 ZCode 礼包(横幅未投放或已领取),稍后重试' }
    }

    const claimed = []
    const already = []
    const problems = []
    // 串行领取:礼包通常只有一两个,并发容易被风控限流
    for (const plan of plans) {
      const r = await claimOne(plan.planId, { token, deviceId })
      if (r.outcome === 'expired') {
        return { ok: false, expired: true, message: 'ZCode 登录已失效,请重新登录客户端后更新 token' }
      }
      if (r.outcome === 'claimed') claimed.push(plan.name)
      else if (r.outcome === 'already') already.push(plan.name)
      else if (r.outcome === 'captcha') problems.push(`${plan.name}:需在 ZCode 客户端内领取(客户端安全校验)`)
      else problems.push(`${plan.name}:${r.message}`)
    }

    if (claimed.length) {
      return { ok: true, expired: false, message: `签到成功:${claimed.join('、')}` }
    }
    if (!problems.length && already.length) {
      return { ok: true, expired: false, already: true, message: `今日已领取:${already.join('、')}` }
    }
    const tail = already.length ? `(已领取:${already.join('、')})` : ''
    return { ok: false, expired: false, message: `${problems.join(';')}${tail}` }
  },
}
