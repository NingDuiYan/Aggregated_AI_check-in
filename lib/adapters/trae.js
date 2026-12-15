#!/usr/bin/env node
/**
 * Trae 平台适配器:纯 API 调用,凭证为桌面端提取的 token
 * 适配器接口约定见 lib/adapters/index.js
 */
'use strict'

const TRAE_API_BASE = 'https://api.trae.cn'
const TRAE_STATUS_PATH = '/trae/api/v2/ug/checkin_credits/status'
const TRAE_CLAIM_PATH = '/trae/api/v2/ug/checkin_credits/claim'

// 网络请求超时:卡死的请求会拖住整个签到任务,必须兜底
const HTTP_TIMEOUT = 20000

/**
 * 从签到状态响应中提取积分信息
 * @param {object|null} body - status 接口响应
 * @returns {{checkedIn: boolean, enabled: boolean, credits: number, extra: number}}
 */
function parseTraeStatus(body) {
  const data = body?.data ?? body ?? {}
  return {
    checkedIn: data.checked_in === true,
    enabled: data.enable === true,
    credits: Number(data.credits ?? 0),
    extra: Number(data.extra_credits ?? 0),
  }
}

/**
 * 调用 Trae 签到接口
 * @param {object} credential
 * @param {string} credential.token - 登录令牌
 * @param {string} [credential.deviceId] - 设备 ID
 * @param {string} apiPath - 接口路径
 * @returns {Promise<{status: number, body: object|null}>}
 */
async function traeApi(credential, apiPath) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Cloud-IDE-JWT ${credential.token}`,
    Origin: 'https://www.trae.cn',
    Referer: 'https://www.trae.cn/',
  }
  if (credential.deviceId) {
    headers['x-device-id'] = credential.deviceId
  }

  let res
  try {
    res = await fetch(`${TRAE_API_BASE}${apiPath}`, {
      method: 'POST',
      headers,
      body: '{}',
      // 不设超时的 fetch 一旦网络卡住会永远挂起,拖死整个签到任务
      signal: AbortSignal.timeout(HTTP_TIMEOUT),
    })
  } catch (e) {
    const reason = e.name === 'TimeoutError' ? '请求超时' : (e.cause?.code || e.message)
    throw new Error(`Trae 接口网络异常:${reason}`)
  }
  let body = null
  try {
    body = await res.json()
  } catch {
    // 响应体可能为空
  }
  return { status: res.status, body }
}

module.exports = {
  id: 'trae',
  name: 'Trae',
  description: 'Trae / Trae CN 桌面端账号,token 方式签到,支持从本机一键读取',
  // 凭证字段描述,前端据此自动渲染表单
  credentialSchema: [
    { key: 'token', label: 'TOKEN', required: true, placeholder: 'decrypt-token.js 输出的 TOKEN:后内容' },
    { key: 'deviceId', label: 'DEVICE_ID', required: false, placeholder: '缺失可能报 code=9004' },
  ],
  // 支持从本机桌面端读取登录态(server.js 提供通用 /api/accounts/:platform/local)
  supportsLocalRead: true,
  // 本机读取实现:解密脚本较重,按需 require 避免启动时就加载
  readLocalCredential: () => require('../local/trae').readLocalTraeCredential(),
  // 同 token 视为同一账号,避免重复添加
  dedupeKey: (credential) => credential.token,

  /**
   * Trae 每日签到
   * @param {object} credential
   * @returns {Promise<{ok: boolean, expired: boolean, already?: boolean, message: string}>}
   */
  async checkin(credential) {
    if (!credential.token) {
      return { ok: false, expired: false, message: '缺少 token' }
    }

    const statusRes = await traeApi(credential, TRAE_STATUS_PATH)
    if (statusRes.status === 401 || statusRes.status === 403) {
      return { ok: false, expired: true, message: 'token 已过期,请重新提取' }
    }
    if (statusRes.status !== 200) {
      return { ok: false, expired: false, message: `查询状态失败 HTTP ${statusRes.status}` }
    }

    // 接口异常也会返回 HTTP 200,需结合业务 code 判断,否则会误报「未启用」
    const statusCode = Number(statusRes.body?.code ?? 0)
    if (statusCode === 1001) {
      return { ok: false, expired: true, message: 'token 已失效,请重新运行 decrypt-token.js 提取' }
    }

    const st = parseTraeStatus(statusRes.body)
    if (st.checkedIn) {
      // 已签到不是本次签到成果,标记 already 供前端用中性提示展示
      return {
        ok: true,
        expired: false,
        already: true,
        message: `今日已签到(积分 ${st.credits},额外 ${st.extra}),无需重复签到`,
      }
    }
    if (!st.enabled) {
      return { ok: true, expired: false, message: '签到功能未启用,跳过' }
    }

    const claimRes = await traeApi(credential, TRAE_CLAIM_PATH)
    const claimData = claimRes.body?.data ?? claimRes.body ?? {}
    const code = Number(claimData.code ?? claimRes.body?.code ?? -1)
    const message = claimData.message || claimRes.body?.message || ''

    if (claimRes.status === 401 || claimRes.status === 403 || code === 1001) {
      return { ok: false, expired: true, message: 'token 已过期,请重新提取' }
    }
    if (code === 9004) {
      return { ok: false, expired: false, message: '缺少设备 ID(code=9004),请补填 deviceId' }
    }
    if (code !== 0) {
      return { ok: false, expired: false, message: `签到失败 code=${code} ${message}` }
    }

    // 签到成功后重新查询积分
    const status2 = await traeApi(credential, TRAE_STATUS_PATH)
    const st2 = status2.status === 200 ? parseTraeStatus(status2.body) : st
    return { ok: true, expired: false, message: `签到成功!积分 ${st2.credits}(额外 ${st2.extra})` }
  },
}
