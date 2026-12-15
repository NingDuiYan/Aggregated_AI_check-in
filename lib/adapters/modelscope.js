#!/usr/bin/env node
/**
 * 魔搭 ModelScope 适配器:每日登录魔粒
 *
 * 魔搭没有「签到」按钮,服务端按当天首次登录发放 200 魔粒(绑定阿里云再 +50)。
 * 这里复刻一次网页登录态请求 GET /api/v1/users/login/info 来触发当日发放;
 * 同一天重复调用不会重复发放,所以多签无害。
 * 适配器接口约定见 lib/adapters/index.js
 */
'use strict'

const MS_API_BASE = 'https://modelscope.cn'
const MS_LOGIN_INFO_PATH = '/api/v1/users/login/info'

// 网络请求超时:卡死的请求会拖住整个签到任务,必须兜底
const HTTP_TIMEOUT = 20000

// 魔搭网关对缺少浏览器 UA 的请求直接返回「禁止访问」,必须伪装成网页请求
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/**
 * 组装请求头:ms- 开头按访问令牌走 Bearer,其余按整串 Cookie 原样发送
 * @param {string} value - token 或 cookie 串
 * @returns {object}
 */
function buildHeaders(value) {
  const headers = {
    Accept: 'application/json',
    'User-Agent': DEFAULT_UA,
    Referer: 'https://modelscope.cn/',
  }
  if (/^ms-/i.test(value)) {
    headers.Authorization = `Bearer ${value}`
  } else {
    headers.Cookie = value
  }
  return headers
}

module.exports = {
  id: 'modelscope',
  name: '魔搭 ModelScope',
  description: '每日登录自动发魔粒,填访问令牌或 Cookie 即可触发',
  credentialSchema: [
    { key: 'token', label: 'TOKEN / COOKIE', required: true, placeholder: 'ms- 开头的访问令牌,或整串 Cookie' },
  ],
  // 同一令牌视为同一账号,避免重复添加
  dedupeKey: (credential) => credential.token,

  /**
   * 触发魔搭当日登录奖励
   * @param {object} credential - {token}
   * @returns {Promise<{ok: boolean, expired: boolean, message: string}>}
   */
  async checkin(credential) {
    const token = String(credential?.token || '').trim()
    if (!token) {
      return { ok: false, expired: false, message: '缺少 token 或 Cookie' }
    }

    let res
    try {
      res = await fetch(`${MS_API_BASE}${MS_LOGIN_INFO_PATH}`, {
        headers: buildHeaders(token),
        signal: AbortSignal.timeout(HTTP_TIMEOUT),
      })
    } catch (e) {
      const reason = e.name === 'TimeoutError' ? '请求超时' : (e.cause?.code || e.message)
      return { ok: false, expired: false, message: `魔搭接口网络异常:${reason}` }
    }

    let body = null
    try {
      body = await res.json()
    } catch {
      // 响应体可能为空
    }

    if (res.status === 401 || res.status === 403) {
      return { ok: false, expired: true, message: '登录态已失效,请重新获取访问令牌或 Cookie' }
    }
    if (res.status !== 200) {
      return { ok: false, expired: false, message: `魔搭接口 HTTP ${res.status} ${body?.Message || ''}`.trim() }
    }
    // 网关也可能返回 HTTP 200 + Success=false,需结合业务字段判断
    if (body && body.Success === false) {
      return { ok: false, expired: false, message: `魔搭接口拒绝:${body.Message || body.Code || '未知原因'}` }
    }

    const nickname = body?.Data?.Name || body?.Data?.name || ''
    return {
      ok: true,
      expired: false,
      message: `已记录今日登录${nickname ? `(${nickname})` : ''},魔搭自动发放每日 200 魔粒`,
    }
  },
}
