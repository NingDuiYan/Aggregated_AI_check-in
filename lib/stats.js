#!/usr/bin/env node
/**
 * 签到统计:按日期 / 平台 / 账号汇总最近 N 天的签到结果
 *
 * 数据来源只有 data/history.json(最多 200 条),因此统计窗口超过历史覆盖范围时
 * 只会统计到实际存在的记录,不做任何推算,避免把缺失天数算成 0% 成功率。
 */
'use strict'

const store = require('./store')
const adapters = require('./adapters')

// 只支持这两个统计窗口,避免前端传任意值把图表撑爆
const ALLOWED_DAYS = [7, 30]

// 历史记录上限(与 store.HISTORY_LIMIT 保持一致)
const HISTORY_LIMIT = 200

/**
 * 生成本地日期键 YYYY-MM-DD(与调度器口径一致,按本机时区)
 * @param {Date} date
 * @returns {string}
 */
function localDateKey(date) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * 成功率百分比(整数),无数据时为 0
 * @param {number} ok
 * @param {number} total
 * @returns {number}
 */
function successRate(ok, total) {
  return total ? Math.round((ok / total) * 100) : 0
}

/**
 * 给统计条目补上成功率
 * @param {{total: number, ok: number}} item
 * @returns {object}
 */
function withRate(item) {
  return { ...item, successRate: successRate(item.ok, item.total) }
}

/**
 * 汇总签到历史(纯函数,便于单测)
 * @param {Array<{time: string, platform: string, accountId?: string, accountName: string, ok: boolean}>} history
 * @param {{days?: number, now?: Date}} [options]
 * @returns {{
 *   days: number, from: string, to: string,
 *   totals: {total: number, ok: number, fail: number, successRate: number},
 *   daily: Array<{date: string, total: number, ok: number, fail: number}>,
 *   byPlatform: Array<object>,
 *   byAccount: Array<object>,
 * }}
 */
function summarize(history, options = {}) {
  const days = ALLOWED_DAYS.includes(Number(options.days)) ? Number(options.days) : ALLOWED_DAYS[0]
  const now = options.now instanceof Date ? options.now : new Date()

  // 先铺满日期,保证没有签到的日子也出现在趋势里(而不是断档)
  const daily = []
  const buckets = new Map()
  for (let i = days - 1; i >= 0; i--) {
    const key = localDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i))
    const item = { date: key, total: 0, ok: 0, fail: 0 }
    daily.push(item)
    buckets.set(key, item)
  }

  const platformMap = new Map()
  const accountMap = new Map()
  const totals = { total: 0, ok: 0, fail: 0 }

  for (const record of Array.isArray(history) ? history : []) {
    const time = new Date(record?.time)
    if (Number.isNaN(time.getTime())) continue
    const bucket = buckets.get(localDateKey(time))
    // 不在窗口内的记录直接跳过;更早的已被 HISTORY_LIMIT 裁掉,无法补算
    if (!bucket) continue

    const isOk = record.ok === true
    bucket.total += 1
    bucket.ok += isOk ? 1 : 0
    bucket.fail += isOk ? 0 : 1
    totals.total += 1
    totals.ok += isOk ? 1 : 0
    totals.fail += isOk ? 0 : 1

    const platformId = String(record.platform || 'unknown')
    const platformItem = platformMap.get(platformId)
      || { platform: platformId, total: 0, ok: 0, fail: 0 }
    platformItem.total += 1
    platformItem.ok += isOk ? 1 : 0
    platformItem.fail += isOk ? 0 : 1
    platformMap.set(platformId, platformItem)

    const accountKey = String(record.accountId || `${platformId}:${record.accountName || ''}`)
    const accountItem = accountMap.get(accountKey) || {
      accountId: record.accountId || '',
      accountName: record.accountName || '',
      platform: platformId,
      total: 0,
      ok: 0,
      fail: 0,
      lastTime: record.time,
      lastOk: isOk,
    }
    accountItem.total += 1
    accountItem.ok += isOk ? 1 : 0
    accountItem.fail += isOk ? 0 : 1
    // history 最新在前,首次出现即最近一次结果
    if (new Date(record.time) > new Date(accountItem.lastTime)) {
      accountItem.lastTime = record.time
      accountItem.lastOk = isOk
    }
    accountMap.set(accountKey, accountItem)
  }

  const byPlatform = [...platformMap.values()]
    .map((item) => withRate({ ...item, name: adapters.getAdapter(item.platform)?.name || item.platform }))
    .sort((a, b) => b.total - a.total)
  const byAccount = [...accountMap.values()]
    .map((item) => withRate(item))
    .sort((a, b) => b.total - a.total)

  return {
    days,
    from: daily[0].date,
    to: daily[daily.length - 1].date,
    totals: withRate(totals),
    daily,
    byPlatform,
    byAccount,
  }
}

/**
 * 读取本地历史并汇总
 * @param {number} [days=7]
 * @returns {object} 同 summarize 返回值
 */
function buildStats(days = ALLOWED_DAYS[0]) {
  return summarize(store.loadHistory(HISTORY_LIMIT), { days })
}

module.exports = { ALLOWED_DAYS, summarize, buildStats }
