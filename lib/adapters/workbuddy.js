#!/usr/bin/env node
/**
 * WorkBuddy(CodeBuddy)平台适配器:浏览器上下文 + cookie 方式签到
 * 适配器接口约定见 lib/adapters/index.js
 */
'use strict'

const { getSharedBrowser } = require('../browser')

// 真实签到接口带 /v2 前缀,旧版路径会 404
const WB_CHECKIN_URL = 'https://www.codebuddy.cn/v2/billing/meter/daily-checkin'
const WB_COOKIE_DOMAIN = '.codebuddy.cn'

// 网络请求超时:卡死的请求会拖住整个签到任务,必须兜底
const HTTP_TIMEOUT = 20000

/**
 * 把 "a=b; c=d" 形式的 cookie 串转为 Playwright cookie 对象
 * @param {string} cookie - 绑定时保存的 cookie 串
 * @returns {Array<{name: string, value: string, domain: string, path: string}>}
 */
function parseCookieString(cookie) {
  return cookie
    .split('; ')
    .map((pair) => {
      const i = pair.indexOf('=')
      return {
        name: pair.slice(0, i),
        value: pair.slice(i + 1),
        domain: WB_COOKIE_DOMAIN,
        path: '/',
      }
    })
    .filter((item) => item.name)
}

module.exports = {
  id: 'workbuddy',
  name: 'WorkBuddy',
  description: 'CodeBuddy(WorkBuddy)账号,推荐扫码绑定,也可手动粘贴 cookie',
  credentialSchema: [
    { key: 'cookie', label: 'COOKIE', required: true, placeholder: '扫码绑定自动获取;手动填 a=b; c=d 格式' },
  ],
  // 支持扫码绑定(server.js 的 /api/bind/workbuddy 流程)
  bindSupported: true,

  /**
   * WorkBuddy 每日签到
   * @param {object} credential - {cookie}
   * @returns {Promise<{ok: boolean, expired: boolean, already?: boolean, message: string}>}
   */
  async checkin(credential) {
    if (!credential.cookie) {
      return { ok: false, expired: false, message: '缺少 cookie' }
    }

    // 直接用 fetch / 纯 APIRequestContext 会被网关判为 invalid_token,
    // 必须挂在浏览器上下文的 cookie jar 上才通过校验
    const browser = await getSharedBrowser()
    let ctx
    try {
      ctx = await browser.newContext()
      await ctx.addCookies(parseCookieString(credential.cookie))

      const res = await ctx.request.post(WB_CHECKIN_URL, {
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://www.codebuddy.cn',
          Referer: 'https://www.codebuddy.cn/profile/usage',
        },
        data: {},
        timeout: HTTP_TIMEOUT,
      })
      const status = res.status()

      let body = null
      try {
        body = await res.json()
      } catch {
        // 响应体可能为空
      }
      const message = body?.message || body?.msg || ''

      if (status === 200) {
        const credit = Number(body?.credit ?? 0)
        const streak = Number(body?.streak_days ?? 0)
        return {
          ok: true,
          expired: false,
          message: credit ? `签到成功!获得 ${credit} 积分(连续 ${streak} 天)` : '签到成功',
        }
      }
      if (status === 400 && /已签到/.test(message)) {
        return { ok: true, expired: false, already: true, message: '今日已签到,无需重复签到' }
      }
      if (status === 401 || status === 403) {
        return { ok: false, expired: true, message: 'cookie 已过期,请重新扫码绑定' }
      }
      return { ok: false, expired: false, message: `签到失败 HTTP ${status} ${message}` }
    } finally {
      // 只关上下文,浏览器实例留给后续签到复用
      if (ctx) {
        await ctx.close().catch(() => {})
      }
    }
  },
}
