'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')

const { summarize } = require('../lib/stats')

// 固定「今天」为 2026-12-15,避免用例随真实日期漂移
const NOW = new Date(2026, 11, 15, 10, 0, 0)

/**
 * 生成相对今天的 ISO 时间
 * @param {number} dayOffset 0=今天,-1=昨天
 * @param {number} [hour=9]
 * @returns {string}
 */
function at(dayOffset, hour = 9) {
  return new Date(2026, 11, 15 + dayOffset, hour, 0, 0).toISOString()
}

/**
 * 构造一条历史记录
 * @param {{day: number, ok: boolean, platform?: string, accountId?: string, accountName?: string}} input
 */
function record({ day, ok, platform = 'trae', accountId = 'a1', accountName = '主号' }) {
  return { time: at(day), platform, accountId, accountName, ok, message: ok ? 'ok' : 'fail' }
}

describe('lib/stats.summarize', () => {
  it('按窗口统计成功率,窗口外记录不计入', () => {
    const history = [
      record({ day: 0, ok: true }),
      record({ day: 0, ok: false, platform: 'workbuddy', accountId: 'b1', accountName: '副号' }),
      record({ day: -1, ok: true }),
      record({ day: -10, ok: true }),
    ]

    const week = summarize(history, { days: 7, now: NOW })
    assert.equal(week.days, 7)
    assert.equal(week.totals.total, 3)
    assert.equal(week.totals.ok, 2)
    assert.equal(week.totals.fail, 1)
    assert.equal(week.totals.successRate, 67)
    assert.equal(week.daily.length, 7)
    assert.equal(week.from, '2026-12-09')
    assert.equal(week.to, '2026-12-15')

    // 10 天前的记录在 30 天窗口内才应出现
    const month = summarize(history, { days: 30, now: NOW })
    assert.equal(month.totals.total, 4)
    assert.equal(month.daily.length, 30)
    assert.equal(month.totals.successRate, 75)
  })

  it('按平台与账号拆分,并按次数降序排列', () => {
    const history = [
      record({ day: 0, ok: true }),
      record({ day: -1, ok: true }),
      record({ day: 0, ok: false, platform: 'workbuddy', accountId: 'b1', accountName: '副号' }),
    ]
    const s = summarize(history, { days: 7, now: NOW })

    assert.equal(s.byPlatform[0].platform, 'trae')
    assert.equal(s.byPlatform[0].total, 2)
    assert.equal(s.byPlatform[0].successRate, 100)
    assert.equal(s.byPlatform[1].platform, 'workbuddy')
    assert.equal(s.byPlatform[1].fail, 1)

    const account = s.byAccount.find((a) => a.accountId === 'b1')
    assert.equal(account.accountName, '副号')
    assert.equal(account.lastOk, false)
  })

  it('无记录时返回 0 成功率与完整日期骨架', () => {
    const s = summarize([], { days: 7, now: NOW })
    assert.equal(s.totals.total, 0)
    assert.equal(s.totals.successRate, 0)
    assert.equal(s.daily.length, 7)
    assert.ok(s.daily.every((d) => d.total === 0))
    assert.deepEqual(s.byPlatform, [])
  })

  it('非法窗口与非法时间被安全兜底', () => {
    const s = summarize([{ time: 'not-a-date', platform: 'trae', ok: true }], { days: 5, now: NOW })
    assert.equal(s.days, 7, '非法窗口回退到 7 天')
    assert.equal(s.totals.total, 0, '非法时间不参与统计')
  })
})
