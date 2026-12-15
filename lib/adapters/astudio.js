#!/usr/bin/env node
/**
 * 讯飞 AStudio(星火)适配器:每日登录积分
 *
 * AStudio 的「签到」= 每日登录积分:服务端在当天首次连接时生成一个待领取弹窗
 * (componentType = DAILY_REWARD_DIALOG),调用 complete 即视为领取。
 * 接口是 AStudio 客户端自己用的那套 agent.xfyun.cn/xingchen-studio/,靠 cookie 鉴权。
 * 适配器接口约定见 lib/adapters/index.js
 */
'use strict'

const ASTUDIO_API_BASE = 'https://agent.xfyun.cn/xingchen-studio/'
const ASTUDIO_DAILY_POPUP = 'DAILY_REWARD_DIALOG'
// 客户端版本号:服务端按版本下发权益,缺失会报错,取一个较新的默认值
const ASTUDIO_STUDIO_VERSION = '3.5.5'

// 网络请求超时:卡死的请求会拖住整个签到任务,必须兜底
const HTTP_TIMEOUT = 20000

// 登录态失效的业务码:1002/1005 为登录异常,80000 为网关要求重新登录
const EXPIRED_CODES = [1002, 1005, 80000]

/**
 * 拼出 AStudio 上游认的 cookie(与桌面端一致,cookie 名大小写两种都发)
 * @param {object} credential
 * @returns {string}
 */
function buildCookie(credential) {
  const sso = String(credential.ssoSessionId || '').trim()
  const parts = []
  if (sso) parts.push(`ssoSessionId=${sso}`, `sso_sessionid=${sso}`)
  parts.push(`account_id=${String(credential.accountId || '').trim()}`)
  parts.push(`token=${String(credential.token || '').trim()}`)
  return parts.join('; ')
}

/**
 * 调用 AStudio 接口,成功返回 data,失败抛出带 expired 标记的错误
 * @param {string} path - 相对 xingchen-studio/ 的路径
 * @param {{method?: string, credential: object, body?: object}} options
 * @returns {Promise<object>} 接口返回的 data 字段
 */
async function callApi(path, { method = 'GET', credential, body } = {}) {
  const headers = {
    accept: 'application/json',
    // 桌面端按平台上报:win32=21,darwin=22
    clientType: process.platform === 'win32' ? '21' : '22',
    studioVersion: ASTUDIO_STUDIO_VERSION,
    cookie: buildCookie(credential),
  }
  const init = { method, headers, signal: AbortSignal.timeout(HTTP_TIMEOUT) }
  if (method !== 'GET') {
    headers['content-type'] = 'application/json'
    init.body = JSON.stringify(body ?? {})
  }

  let res
  try {
    res = await fetch(new URL(path, ASTUDIO_API_BASE), init)
  } catch (e) {
    const reason = e.name === 'TimeoutError' ? '请求超时' : (e.cause?.code || e.message)
    const err = new Error(`AStudio 接口网络异常:${reason}`)
    err.expired = false
    throw err
  }

  const text = await res.text().catch(() => '')
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    // 非 JSON 响应
  }

  if (!res.ok || !json) {
    const err = new Error(`AStudio 接口 HTTP ${res.status}`)
    err.expired = res.status === 401 || res.status === 403
    throw err
  }
  if (json.flag !== true || Number(json.code) !== 0) {
    const err = new Error(typeof json.desc === 'string' && json.desc.trim() ? json.desc : 'AStudio 接口报错')
    err.expired = EXPIRED_CODES.includes(Number(json.code))
    throw err
  }
  return json.data
}

/**
 * 从待领取弹窗里挑出「每日积分」弹窗
 * @param {Array|undefined} items
 * @returns {object|null}
 */
function pickDailyPopup(items) {
  if (!Array.isArray(items)) return null
  return items.find((item) => item && item.componentType === ASTUDIO_DAILY_POPUP) || null
}

/**
 * 把接口错误转成统一签到结果
 * @param {Error & {expired?: boolean}} e
 * @returns {{ok: boolean, expired: boolean, message: string}}
 */
function toFailure(e) {
  return {
    ok: false,
    expired: e.expired === true,
    message: e.expired === true ? `${e.message},请更新 accountId / token` : e.message,
  }
}

module.exports = {
  id: 'astudio',
  name: '讯飞 AStudio',
  description: '每日登录赠送积分,填客户端的 accountId / token / ssoSessionId',
  credentialSchema: [
    { key: 'accountId', label: 'ACCOUNT_ID', required: true, placeholder: 'astron-session.json 里的 accountId' },
    { key: 'token', label: 'TOKEN', required: true, placeholder: 'astron-session.json 里的 token' },
    { key: 'ssoSessionId', label: 'SSO_SESSION_ID', required: false, placeholder: '同步填写兼容性更好' },
  ],
  // 同一账号视为同一账号,避免重复添加
  dedupeKey: (credential) => credential.accountId,

  /**
   * 领取 AStudio 每日登录积分
   * @param {object} credential - {accountId, token, ssoSessionId}
   * @returns {Promise<{ok: boolean, expired: boolean, already?: boolean, message: string}>}
   */
  async checkin(credential) {
    if (!String(credential?.accountId || '').trim() || !String(credential?.token || '').trim()) {
      return { ok: false, expired: false, message: '缺少 accountId 或 token' }
    }

    let popup
    try {
      popup = pickDailyPopup(await callApi('client-popups/pending', { credential }))
    } catch (e) {
      return toFailure(e)
    }

    // 没有待领取弹窗:当日积分早已自动到账
    if (!popup) {
      return { ok: true, expired: false, already: true, message: '今日每日积分已到账,无需重复领取' }
    }

    try {
      await callApi('client-popups/complete', {
        method: 'POST',
        credential,
        body: { popupId: popup.popupId, instanceKey: popup.instanceKey },
      })
    } catch (e) {
      return toFailure(e)
    }

    const points = Number(popup.payload?.points || 0)
    return {
      ok: true,
      expired: false,
      message: points ? `签到成功!每日登录 +${points} 积分` : '签到成功!每日登录积分已领取',
    }
  },
}
