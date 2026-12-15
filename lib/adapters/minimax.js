#!/usr/bin/env node
/**
 * MiniMax Code 适配器:领取每日签到积分
 * 接口与 MiniMax Code 桌面端一致:
 *   GET  {origin}/minimax-cloud/api/v1/signin/status?timezone_id=<IANA>
 *   POST {origin}/minimax-cloud/api/v1/signin/claim?timezone_id=<IANA>
 * 网关要求请求签名:x-timestamp + x-signature=md5(时间戳 + 盐 + 请求体原文)
 * 适配器接口约定见 lib/adapters/index.js
 */
'use strict'

const crypto = require('node:crypto')

// 不设超时的 fetch 一旦卡住会拖死整个签到任务,必须兜底
const HTTP_TIMEOUT = 20000
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECT_HOPS = 3

// 客户端 bundle 里硬编码的签名盐,只用于通过网关的防刷校验
const SIGN_SALT = 'I*7Cf%WZ#S&%1RlZJ&C2'

const ORIGINS = {
  cn: 'https://agent.minimax.cn',
  en: 'https://agent.minimax.io',
}

// 签到表里每天的状态:1 未到 2 可领 3 已领 4 不可用
const DAY_STATUS = { upcoming: 1, claimable: 2, claimed: 3, disabled: 4 }
// claim 的业务结果:1 领取成功 2 今天已领过
const CLAIM_RESULT = { claimed: 1, alreadyClaimed: 2 }

const BASE_HEADERS = {
  accept: 'application/json',
  'user-agent': 'MiniMaxCode',
  'x-mavis-desktop-channel': 'desktop',
}

/**
 * 按客户端算法给请求签名
 * @param {string} body 请求体原文(GET 为空串)
 * @returns {object} 需要附加的签名头
 */
function signRequest(body) {
  const timestamp = Math.floor(Date.now() / 1000)
  const signature = crypto.createHash('md5').update(`${timestamp}${SIGN_SALT}${body}`).digest('hex')
  return { 'x-timestamp': String(timestamp), 'x-signature': signature }
}

/** 本机 IANA 时区,服务端按它判断「今天」 */
function localTimeZone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (tz) return tz
  } catch {
    // 取不到就退回 UTC
  }
  return 'UTC'
}

/**
 * 发一次带签名的请求,并手动跟随重定向
 * 不能让 fetch 自己跟:跨源重定向会按规范剥掉 Authorization,服务端只会回一个空体 401,
 * 看起来像 token 不对,实际是 token 在半路被丢了
 * @param {string} url
 * @param {{method?: string, token: string, body?: string}} options
 * @returns {Promise<{status: number, json: object|null}>}
 */
async function call(url, { method = 'GET', token, body } = {}) {
  let target = url
  let currentMethod = method
  let currentBody = body

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const payload = currentMethod === 'POST' ? String(currentBody ?? '{}') : ''
    const headers = {
      ...BASE_HEADERS,
      ...(currentMethod === 'POST' ? { 'content-type': 'application/json' } : {}),
      authorization: `Bearer ${token}`,
      ...signRequest(payload),
    }
    let res
    try {
      res = await fetch(target, {
        method: currentMethod,
        ...(currentMethod === 'POST' ? { body: payload } : {}),
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(HTTP_TIMEOUT),
      })
    } catch (e) {
      const reason = e.name === 'TimeoutError' ? '请求超时' : (e.cause?.code || e.message)
      throw new Error(`MiniMax 接口网络异常:${reason}`)
    }

    if (!REDIRECT_STATUS.has(res.status)) {
      const text = await res.text()
      let json = null
      try {
        json = text ? JSON.parse(text) : null
      } catch {
        // 非 JSON 响应交给调用方按状态码判断
      }
      return { status: res.status, json }
    }
    const location = res.headers.get('location')
    if (!location) return { status: res.status, json: null }
    await res.text().catch(() => {})
    target = new URL(location, target).href
    // 303 语义上把 POST 降级成 GET,此时请求体为空
    if (res.status === 303 && currentMethod === 'POST') {
      currentMethod = 'GET'
      currentBody = undefined
    }
  }
  throw new Error('MiniMax 接口反复重定向,已放弃')
}

/**
 * 归一化一周签到表
 * @param {object} data status 接口的 data
 * @returns {{today: object|null, claimable: boolean}}
 */
function parsePanel(data) {
  const days = Array.isArray(data?.days) ? data.days : []
  const list = days.map((d) => ({
    dayNo: Number(d?.day_no) || 0,
    points: Number(d?.points) || 0,
    bonusPoints: Number(d?.bonus_points) || 0,
    status: Number(d?.status) || DAY_STATUS.disabled,
    isToday: d?.is_today === true,
  }))
  return {
    today: list.find((d) => d.isToday) || null,
    claimable: list.some((d) => d.status === DAY_STATUS.claimable),
  }
}

/**
 * 从业务响应里取 data,并把 base_resp 的非 0 错误码转成一句话
 * @param {{status: number, json: object|null}} res
 * @returns {{data: object|null, error: string}}
 */
function readData(res) {
  const code = Number(res.json?.base_resp?.status_code ?? 0)
  if (code !== 0) {
    const msg = res.json?.base_resp?.status_msg || `业务错误 code=${code}`
    return { data: null, error: msg }
  }
  const data = res.json?.data
  if (!data || typeof data !== 'object') return { data: null, error: '响应缺少 data' }
  return { data, error: '' }
}

module.exports = {
  id: 'minimax',
  name: 'MiniMax Code',
  description: 'MiniMax Code 编辑器,用登录后的 access token 领取每日签到积分(区分国内与国际站)',
  credentialSchema: [
    { key: 'accessToken', label: 'ACCESS_TOKEN', required: true, placeholder: 'MiniMax Code 登录后的 access token' },
    { key: 'region', label: 'REGION', required: false, placeholder: '留空=国际站(en);国内站填 cn' },
  ],
  dedupeKey: (credential) => credential.accessToken,
  // 支持从本机 MiniMax Code 客户端读取登录态(只读 token,不替客户端刷新)
  supportsLocalRead: true,
  readLocalCredential: () => require('../local/minimax').readLocalMinimaxCredential(),

  /**
   * MiniMax Code 每日签到
   * @param {object} credential
   * @returns {Promise<{ok: boolean, expired: boolean, already?: boolean, message: string}>}
   */
  async checkin(credential) {
    const token = String(credential.accessToken || '').trim()
    if (!token) return { ok: false, expired: false, message: '缺少 access token' }

    const origin = ORIGINS[credential.region === 'cn' ? 'cn' : 'en']
    const tz = encodeURIComponent(localTimeZone())
    const statusUrl = `${origin}/minimax-cloud/api/v1/signin/status?timezone_id=${tz}`
    const claimUrl = `${origin}/minimax-cloud/api/v1/signin/claim?timezone_id=${tz}`

    const statusRes = await call(statusUrl, { token })
    if (statusRes.status === 401 || statusRes.status === 403) {
      return { ok: false, expired: true, message: 'access token 已失效,请重新登录 MiniMax Code 后更新' }
    }
    if (statusRes.status >= 400) {
      return { ok: false, expired: false, message: `查询签到状态失败 HTTP ${statusRes.status}` }
    }
    const status = readData(statusRes)
    if (status.error) {
      return { ok: false, expired: false, message: `查询签到状态失败:${status.error}` }
    }

    const panel = parsePanel(status.data)
    if (panel.today && panel.today.status === DAY_STATUS.claimed) {
      const got = panel.today.points + panel.today.bonusPoints
      return {
        ok: true,
        expired: false,
        already: true,
        message: `今日已签到(第 ${panel.today.dayNo} 天,+${got} 分),无需重复签到`,
      }
    }
    if (!panel.claimable) {
      const st = panel.today ? panel.today.status : 0
      return { ok: false, expired: false, message: `今天暂不可领取(status=${st}),稍后重试` }
    }

    const claimRes = await call(claimUrl, { method: 'POST', token, body: '{}' })
    if (claimRes.status === 401 || claimRes.status === 403) {
      return { ok: false, expired: true, message: 'access token 已失效,请重新登录 MiniMax Code 后更新' }
    }
    if (claimRes.status >= 400) {
      return { ok: false, expired: false, message: `领取失败 HTTP ${claimRes.status}` }
    }
    const claim = readData(claimRes)
    if (claim.error) {
      return { ok: false, expired: false, message: `领取失败:${claim.error}` }
    }

    const result = Number(claim.data.claim_result) || 0
    const dayNo = Number(claim.data.day_no) || 0
    const points = Number(claim.data.points) || 0
    if (result === CLAIM_RESULT.claimed) {
      return { ok: true, expired: false, message: `签到成功:第 ${dayNo} 天,+${points} 分` }
    }
    if (result === CLAIM_RESULT.alreadyClaimed) {
      return { ok: true, expired: false, already: true, message: `今天已经签过了(第 ${dayNo} 天)` }
    }
    return { ok: false, expired: false, message: `签到返回未知结果(claim_result=${result})` }
  },
}
