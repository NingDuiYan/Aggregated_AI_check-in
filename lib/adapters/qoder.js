#!/usr/bin/env node
/**
 * Qoder 适配器:个人访问令牌(PAT)换短期 jobToken,再领取每日赠送积分
 * 链路与 Qoder 桌面端「用量面板」的领取一致:
 *   POST {openApi}/api/v1/jobToken/exchange              PAT → jobToken
 *   GET  {openApi}/sash/api/v1/me/campaigns              当天的 CLAIM_BENEFIT 活动
 *   POST {openApi}/sash/api/v1/me/campaigns/{id}/claim   幂等,重复领取返回 replayed
 * 适配器接口约定见 lib/adapters/index.js
 */
'use strict'

// 不设超时的 fetch 一旦卡住会拖死整个签到任务,必须兜底
const HTTP_TIMEOUT = 20000

// 国内版与海外版是两套独立站点,账号与活动互不相通
const REGIONS = {
  cn: { openApi: 'https://openapi.qoder.com.cn' },
  intl: { openApi: 'https://openapi.qoder.sh' },
}

// Qoder 的每日活动按 UTC+8 的 10:00 换轮(到次日 09:59),早于 10:00 看到的仍是昨天那轮
const CAMPAIGN_REFRESH_HOUR_UTC8 = 10

/**
 * 发一次请求并解析 JSON
 * @param {string} url
 * @param {object} [init] fetch 配置
 * @returns {Promise<{status: number, json: object}>}
 */
async function request(url, init = {}) {
  let res
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(HTTP_TIMEOUT) })
  } catch (e) {
    const reason = e.name === 'TimeoutError' ? '请求超时' : (e.cause?.code || e.message)
    throw new Error(`Qoder 接口网络异常:${reason}`)
  }
  const text = await res.text()
  let json = {}
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    // 网关错误页等非 JSON 响应按空对象处理,由调用方结合状态码判断
  }
  return { status: res.status, json }
}

/**
 * 把活动里的时间字段统一成毫秒时间戳(兼容秒级数字、毫秒数字与 ISO 字符串)
 * @param {*} v
 * @returns {number|undefined}
 */
function toEpoch(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v >= 1e12 ? v : v * 1000
  if (typeof v === 'string' && v) {
    const t = Date.parse(v)
    return Number.isNaN(t) ? undefined : t
  }
  return undefined
}

/**
 * 当前这一轮活动的起点:过了 10:00 是今天 10:00,否则是昨天 10:00
 * 不能只判断「小时数 >= 10」,凌晨 0 点到 9:59 仍在上一天 10:00 开始的那轮里
 * @param {number} [now]
 * @returns {number}
 */
function currentCampaignStart(now = Date.now()) {
  const utc8 = new Date(now + 8 * 3600_000)
  const dayStart = Date.UTC(utc8.getUTCFullYear(), utc8.getUTCMonth(), utc8.getUTCDate()) - 8 * 3600_000
  if (utc8.getUTCHours() >= CAMPAIGN_REFRESH_HOUR_UTC8) {
    return dayStart + CAMPAIGN_REFRESH_HOUR_UTC8 * 3600_000
  }
  return dayStart - 86_400_000 + CAMPAIGN_REFRESH_HOUR_UTC8 * 3600_000
}

/**
 * 从活动列表里挑出「现在能领」的那条:窗口内且 claimStatus 仍是 CLAIMABLE
 * 只判时间窗口会把已领过的活动也算进来,导致每次都白发一次 claim
 * @param {object} payload campaigns 响应
 * @param {number} now
 * @returns {object|undefined}
 */
function pickClaimable(payload, now) {
  const list = payload?.campaigns ?? payload?.data?.campaigns
  if (!Array.isArray(list)) return undefined
  for (const c of list) {
    if (!c || c.actionType !== 'CLAIM_BENEFIT') continue
    const start = toEpoch(c.startAt ?? c.beginAt)
    const end = toEpoch(c.endAt)
    if (start !== undefined && now < start) continue
    if (end !== undefined && now > end) continue
    if (c.claimStatus && c.claimStatus !== 'CLAIMABLE') continue
    return c
  }
  return undefined
}

/**
 * 命中当前这一轮的活动(不管领没领),用于区分「今天已领」与「没有活动」
 * @param {object} payload
 * @param {number} now
 * @returns {object|undefined}
 */
function pickTodaysBenefit(payload, now) {
  const list = payload?.campaigns ?? payload?.data?.campaigns
  if (!Array.isArray(list)) return undefined
  for (const c of list) {
    if (!c || c.actionType !== 'CLAIM_BENEFIT') continue
    const start = toEpoch(c.startAt ?? c.beginAt)
    const end = toEpoch(c.endAt)
    if (start !== undefined && now < start) continue
    if (end !== undefined && now > end) continue
    return c
  }
  return undefined
}

/**
 * 用 PAT 换取短期 jobToken
 * @param {string} pat 个人访问令牌
 * @param {string} base API 域名
 * @returns {Promise<{status: number, token: string}>}
 */
async function exchangePat(pat, base) {
  const res = await request(`${base}/api/v1/jobToken/exchange`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'cosy-clienttype': '5',
      'cosy-version': '1.0.1',
      'user-agent': 'Qoder',
    },
    body: JSON.stringify({ personal_token: pat }),
  })
  const token = typeof res.json?.token === 'string' ? res.json.token : ''
  return { status: res.status, token }
}

/**
 * 带 jobToken 的业务请求头
 * @param {string} token
 * @returns {object}
 */
function authHeaders(token) {
  return {
    accept: 'application/json',
    authorization: `Bearer ${token}`,
    'cosy-clienttype': '10',
    'user-agent': 'Qoder',
  }
}

module.exports = {
  id: 'qoder',
  name: 'Qoder',
  description: 'Qoder AI 编辑器,用个人访问令牌领取每日赠送积分(区分国内版与海外版)',
  // 凭证字段描述,前端据此自动渲染表单
  credentialSchema: [
    { key: 'personalToken', label: 'PERSONAL_TOKEN', required: true, placeholder: 'Qoder 个人访问令牌(PAT)' },
    { key: 'region', label: 'REGION', required: false, placeholder: '留空=国内版(cn);海外版填 intl' },
  ],
  // 同令牌视为同一账号,避免重复添加
  dedupeKey: (credential) => credential.personalToken,
  // 可选钩子:Qoder 一轮是「当天 10:00 → 次日 09:59」,与自然日不对齐,
  // 交给调度器按本轮起点判断是否已签,避免次日早上把上一轮误判成没签
  dayStart: currentCampaignStart,

  /**
   * Qoder 每日签到
   * @param {object} credential
   * @returns {Promise<{ok: boolean, expired: boolean, already?: boolean, message: string}>}
   */
  async checkin(credential) {
    const pat = String(credential.personalToken || '').trim()
    if (!pat) return { ok: false, expired: false, message: '缺少个人访问令牌' }

    const base = (REGIONS[credential.region] || REGIONS.cn).openApi

    const exchange = await exchangePat(pat, base)
    if (!exchange.token) {
      // 4xx 说明令牌本身无效;5xx 是服务端故障,不能误判成凭证过期
      const expired = exchange.status >= 400 && exchange.status < 500
      return {
        ok: false,
        expired,
        message: expired
          ? '个人访问令牌无效或已过期,请到 Qoder 重新生成'
          : `换取访问令牌失败 HTTP ${exchange.status}`,
      }
    }

    const list = await request(`${base}/sash/api/v1/me/campaigns`, { headers: authHeaders(exchange.token) })
    if (list.status === 401 || list.status === 403) {
      return { ok: false, expired: true, message: 'Qoder 登录已失效,请更新个人访问令牌' }
    }
    if (list.status >= 400) {
      return { ok: false, expired: false, message: `查询签到活动失败 HTTP ${list.status}` }
    }

    const now = Date.now()
    const campaign = pickClaimable(list.json, now)
    if (campaign) {
      const id = encodeURIComponent(String(campaign.campaignId ?? campaign.id ?? ''))
      const claim = await request(`${base}/sash/api/v1/me/campaigns/${id}/claim`, {
        method: 'POST',
        headers: { ...authHeaders(exchange.token), 'content-type': 'application/json' },
        body: '{}',
      })
      if (claim.status === 401 || claim.status === 403) {
        return { ok: false, expired: true, message: 'Qoder 登录已失效,请更新个人访问令牌' }
      }
      if (claim.status >= 400) {
        return { ok: false, expired: false, message: `领取失败 HTTP ${claim.status}` }
      }
      const body = claim.json?.data && typeof claim.json.data === 'object' ? claim.json.data : claim.json
      // 服务端对重复领取返回 replayed,属于「今天已经领过」而不是失败
      if (body?.replayed === true) {
        return { ok: true, expired: false, already: true, message: '今日已领取,无需重复签到' }
      }
      if (body?.status !== 'CLAIMED' && body?.success !== true) {
        return { ok: false, expired: false, message: `签到返回异常:${JSON.stringify(claim.json).slice(0, 160)}` }
      }
      const amount = Number(claim.json?.data?.benefit?.amount ?? claim.json?.benefit?.amount ?? campaign.benefit?.amount)
      const credit = Number.isFinite(amount) && amount > 0 ? `,+${amount} 积分` : ''
      return { ok: true, expired: false, message: `签到成功${credit}` }
    }

    const today = pickTodaysBenefit(list.json, now)
    if (today) {
      const start = toEpoch(today.startAt ?? today.beginAt)
      // 今天 10:00 之前看到的是昨天那轮,已领不代表今天领过,不能标记完成
      if (start !== undefined && start < currentCampaignStart(now)) {
        return {
          ok: false,
          expired: false,
          message: 'Qoder 今日活动还没开始(每天 10:00 换新一轮),到点后会自动重试',
        }
      }
      return { ok: true, expired: false, already: true, message: '今日已签到,无需重复签到' }
    }

    return {
      ok: false,
      expired: false,
      message: '该账号没有可领取的签到活动(需先在 Qoder 客户端登录过该账号)',
    }
  },
}
