#!/usr/bin/env node
/**
 * 自定义 HTTP 签到适配器:兜住「没有公开接口」的 AI 平台
 *
 * 智谱清言等站点的签到请求带站点私有请求头,无法内置成固定代码;
 * 这里让用户把浏览器 DevTools 里「Copy as fetch / cURL」的内容拆成
 * 地址 / 方法 / 请求头 / 请求体填一次,即可纳入统一调度与历史记录。
 * 适配器接口约定见 lib/adapters/index.js
 */
'use strict'

// 网络请求超时:卡死的请求会拖住整个签到任务,必须兜底
const HTTP_TIMEOUT = 20000

// 只允许幂等的常规方法与 POST,避免误配 DELETE 造成破坏
const ALLOWED_METHODS = ['GET', 'POST', 'PUT', 'PATCH']

/**
 * 解析 JSON 表单字段(请求头 / 请求体)
 * @param {string} raw - 用户填写的 JSON 文本
 * @param {string} label - 字段名,用于报错
 * @returns {object}
 */
function parseJsonField(raw, label) {
  const text = String(raw || '').trim()
  if (!text) return {}
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`${label} 不是合法 JSON`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} 必须是 JSON 对象,例如 {"cookie":"a=b"}`)
  }
  return parsed
}

module.exports = {
  id: 'custom',
  name: '自定义签到(HTTP)',
  description: '任意站点:粘贴签到请求的方法/地址/请求头/请求体,适合暂无公开接口的 AI 平台',
  credentialSchema: [
    { key: 'url', label: '签到地址', required: true, placeholder: 'https://example.com/api/checkin' },
    { key: 'method', label: '请求方法', required: false, placeholder: 'POST(默认)' },
    { key: 'headers', label: '请求头 JSON', required: false, placeholder: '{"cookie":"...","x-csrf-token":"..."}' },
    { key: 'body', label: '请求体 JSON', required: false, placeholder: '{"type":"daily"}' },
    { key: 'successKeyword', label: '成功关键词(可选)', required: false, placeholder: '如 success;不填则 HTTP 2xx 视为成功' },
    { key: 'expiredKeyword', label: '过期关键词(可选)', required: false, placeholder: '如 未登录;命中即标记凭证过期' },
  ],
  // 地址 + 请求头是最能区分账号的组合
  dedupeKey: (credential) => `${credential.url}|${credential.headers}`,

  /**
   * 发送用户配置的签到请求
   * @param {object} credential - {url, method?, headers?, body?, successKeyword?, expiredKeyword?}
   * @returns {Promise<{ok: boolean, expired: boolean, message: string}>}
   */
  async checkin(credential) {
    const url = String(credential?.url || '').trim()
    if (!/^https?:\/\//i.test(url)) {
      return { ok: false, expired: false, message: '签到地址需为 http(s) 开头的完整 URL' }
    }
    const method = String(credential.method || 'POST').trim().toUpperCase()
    if (!ALLOWED_METHODS.includes(method)) {
      return { ok: false, expired: false, message: `不支持的请求方法:${method}` }
    }

    let headers
    let body
    try {
      headers = parseJsonField(credential.headers, '请求头')
      body = parseJsonField(credential.body, '请求体')
    } catch (e) {
      return { ok: false, expired: false, message: e.message }
    }

    const init = { method, headers, signal: AbortSignal.timeout(HTTP_TIMEOUT) }
    if (method !== 'GET') {
      const hasContentType = Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')
      if (!hasContentType) headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }

    let res
    try {
      res = await fetch(url, init)
    } catch (e) {
      const reason = e.name === 'TimeoutError' ? '请求超时' : (e.cause?.code || e.message)
      return { ok: false, expired: false, message: `签到请求网络异常:${reason}` }
    }

    // 响应可能很长,只取前 500 字符做关键词判断与提示
    const text = (await res.text().catch(() => '')).slice(0, 500)
    const expiredKeyword = String(credential.expiredKeyword || '').trim()
    const successKeyword = String(credential.successKeyword || '').trim()

    if (expiredKeyword && text.includes(expiredKeyword)) {
      return { ok: false, expired: true, message: `凭证可能已失效(命中「${expiredKeyword}」),请更新请求头` }
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, expired: true, message: `签到请求被拒绝(HTTP ${res.status}),请更新请求头中的凭证` }
    }
    if (!res.ok) {
      return { ok: false, expired: false, message: `签到请求失败 HTTP ${res.status} ${text.slice(0, 120)}`.trim() }
    }
    if (successKeyword && !text.includes(successKeyword)) {
      return { ok: false, expired: false, message: `响应未命中成功关键词「${successKeyword}」` }
    }
    return { ok: true, expired: false, message: `签到请求成功(HTTP ${res.status})` }
  },
}
