#!/usr/bin/env node
/**
 * 通知推送:自动签到结束后把结果汇总推送到已配置的渠道
 * 渠道配置存于 data/settings.json,secret 字段不回传前端(见 server.js 的设置路由)
 */
'use strict'

const store = require('./store')
const { getAdapter } = require('./adapters')

const NOTIFY_TIMEOUT = 10000

/**
 * 渠道定义:fields 用于前端渲染表单;required 全部非空才算已配置
 * secret 字段不回显前端,留空提交表示保持原值
 */
const CHANNEL_DEFS = [
  {
    id: 'serverchan',
    label: 'Server酱',
    required: ['sendKey'],
    fields: [{ key: 'sendKey', label: 'SENDKEY', secret: true }],
  },
  {
    id: 'bark',
    label: 'Bark (iOS)',
    required: ['deviceKey'],
    fields: [
      { key: 'url', label: '自建服务器地址(可选,默认官方)', secret: false },
      { key: 'deviceKey', label: 'DEVICE KEY', secret: true },
    ],
  },
  {
    id: 'telegram',
    label: 'Telegram',
    required: ['botToken', 'chatId'],
    fields: [
      { key: 'botToken', label: 'BOT TOKEN', secret: true },
      { key: 'chatId', label: 'CHAT ID', secret: true },
    ],
  },
]

/** @returns {Array} 渠道定义(server.js 渲染设置接口用) */
function channelDefs() {
  return CHANNEL_DEFS
}

/**
 * 判断渠道是否已配置
 * @param {object} def 渠道定义
 * @param {object} cfg 渠道配置
 * @returns {boolean}
 */
function isConfigured(def, cfg) {
  return def.required.every((key) => String(cfg?.[key] || '').trim() !== '')
}

/**
 * 向单个渠道发送通知
 * @param {object} def 渠道定义
 * @param {object} cfg 渠道配置
 * @param {string} title
 * @param {string} text
 */
async function sendToChannel(def, cfg, title, text) {
  if (def.id === 'serverchan') {
    // Server酱 Turbo:POST 表单到 sctapi.ftqq.com/{key}.send
    const res = await fetch(`https://sctapi.ftqq.com/${encodeURIComponent(cfg.sendKey)}.send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ title, desp: text }).toString(),
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return
  }

  if (def.id === 'bark') {
    const base = String(cfg.url || 'https://api.day.app').trim().replace(/\/+$/, '')
    const res = await fetch(`${base}/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_key: cfg.deviceKey, title, body: text }),
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return
  }

  if (def.id === 'telegram') {
    const res = await fetch(`https://api.telegram.org/bot${cfg.botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: cfg.chatId, text: `${title}\n\n${text}` }),
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new Error(`HTTP ${res.status} ${detail.slice(0, 120)}`)
    }
    return
  }

  throw new Error(`未知通知渠道:${def.id}`)
}

/**
 * 群发通知到所有已配置渠道
 * @param {string} title
 * @param {string} text
 * @returns {Promise<Array<{channel: string, label: string, ok: boolean, error?: string}>>}
 */
async function sendNotification(title, text) {
  const notifyCfg = store.loadSettings().notify || {}
  const results = []
  for (const def of CHANNEL_DEFS) {
    const cfg = notifyCfg.channels?.[def.id] || {}
    if (!isConfigured(def, cfg)) continue
    try {
      await sendToChannel(def, cfg, title, text)
      results.push({ channel: def.id, label: def.label, ok: true })
    } catch (e) {
      results.push({ channel: def.id, label: def.label, ok: false, error: e.message })
      console.error(`[notify] ${def.label} 推送失败:`, e.message)
    }
  }
  return results
}

/**
 * 签到结果汇总推送(自动签到结束後调用,手动触发不推)
 * @param {Array<{platform: string, accountName: string, ok: boolean, already?: boolean, message: string}>} results
 * @param {{attempt?: number}} [meta] 当天第几次自动尝试
 * @returns {Promise<{skipped?: boolean, sent?: Array, error?: string}>}
 */
async function sendCheckinSummary(results, meta = {}) {
  try {
    if (!results?.length) return { skipped: true }
    const notifyCfg = store.loadSettings().notify || {}
    const hasFail = results.some((r) => !r.ok)

    // 仅失败时推送模式下,全部成功则跳过
    if (notifyCfg.onlyFail === true && !hasFail) return { skipped: true }

    const title = `自动签到${meta.attempt ? `(第${meta.attempt}次) ` : ' '}${hasFail ? '有失败' : '全部成功'}`
    const text = results.map((r) => {
      const mark = !r.ok ? '❌' : (r.already ? '⚪' : '✅')
      return `${mark} ${getAdapter(r.platform)?.name || r.platform}/${r.accountName}:${r.message}`
    }).join('\n')

    const sent = await sendNotification(title, text)
    return { sent }
  } catch (e) {
    // 推送失败不影响签到主流程
    console.error('[notify] 推送签到汇总失败:', e.message)
    return { error: e.message }
  }
}

/**
 * 发送测试通知(用当前已保存的配置)
 * @returns {Promise<{ok: boolean, error?: string, results?: Array}>}
 */
async function testNotification() {
  const results = await sendNotification('签到服务测试通知', '这是一条测试消息,收到即代表渠道配置正确。')
  if (!results.length) {
    return { ok: false, error: '未配置任何通知渠道,请先填写并保存设置' }
  }
  return { ok: true, results }
}

module.exports = { channelDefs, sendNotification, sendCheckinSummary, testNotification }
