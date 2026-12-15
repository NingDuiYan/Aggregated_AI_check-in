'use strict'

const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const store = require('../lib/store')
const scheduler = require('../lib/scheduler')
const adapters = require('../lib/adapters')

describe('lib/scheduler', () => {
  let tmpDir
  let prevDataDir

  beforeEach(() => {
    prevDataDir = process.env.DATA_DIR
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-sched-'))
    process.env.DATA_DIR = tmpDir
  })

  afterEach(() => {
    scheduler.stop()
    if (prevDataDir === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = prevDataDir
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('needsCheckinToday 覆盖未签/失败/今日已签/昨日已签四种场景', () => {
    const now = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
    const yesterday = new Date(now.getTime() - 86400000).toISOString()

    assert.equal(scheduler.needsCheckinToday({}, today), true)
    assert.equal(scheduler.needsCheckinToday({ lastCheckin: { ok: false, time: now.toISOString() } }, today), true)
    assert.equal(scheduler.needsCheckinToday({ lastCheckin: { ok: true, time: now.toISOString() } }, today), false)
    assert.equal(scheduler.needsCheckinToday({ lastCheckin: { ok: true, time: yesterday } }, today), true)
  })

  it('Qoder 按 10:00 换轮单独判断是否已签,不受自然日影响', () => {
    const at = (iso) => new Date(iso).getTime()
    const account = { platform: 'qoder', lastCheckin: { ok: true, time: '2026-12-15T10:30:00+08:00' } }

    // 次日 09:00 仍在「12-15 10:00」开始的那一轮里,已签,不该再请求
    assert.equal(scheduler.needsCheckinToday(account, '2026-12-16', at('2026-12-16T09:00:00+08:00')), false)
    // 次日 10:05 新一轮开始,上一轮的成功不算本轮
    assert.equal(scheduler.needsCheckinToday(account, '2026-12-16', at('2026-12-16T10:05:00+08:00')), true)
    // 本轮已签过则不再签
    assert.equal(scheduler.needsCheckinToday(
      { platform: 'qoder', lastCheckin: { ok: true, time: '2026-12-16T10:05:00+08:00' } },
      '2026-12-16',
      at('2026-12-16T15:00:00+08:00'),
    ), false)

    // 其它平台仍按自然日:昨天签的算今天没签
    const nowMs = at('2026-12-16T09:00:00+08:00')
    const d = new Date(nowMs)
    const todayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    assert.equal(scheduler.needsCheckinToday(
      { platform: 'trae', lastCheckin: { ok: true, time: new Date(nowMs - 86400000).toISOString() } },
      todayKey,
      nowMs,
    ), true)
  })

  it('validateScheduleInput 拒绝越界值并接受合法值', () => {
    assert.equal(scheduler.validateScheduleInput({ enabled: true, hour: 24, minute: 0, retryIntervalMinutes: 30, maxAttempts: 3 }).ok, false)
    assert.equal(scheduler.validateScheduleInput({ enabled: true, hour: 8, minute: 60, retryIntervalMinutes: 30, maxAttempts: 3 }).ok, false)
    assert.equal(scheduler.validateScheduleInput({ enabled: true, hour: 8, minute: 30, retryIntervalMinutes: 2, maxAttempts: 3 }).ok, false)
    assert.equal(scheduler.validateScheduleInput({ enabled: true, hour: 8, minute: 30, retryIntervalMinutes: 30, maxAttempts: 11 }).ok, false)

    const ok = scheduler.validateScheduleInput({ enabled: false, hour: 9, minute: 15, retryIntervalMinutes: 45, maxAttempts: 5 })
    assert.deepEqual(ok, {
      ok: true,
      value: { enabled: false, hour: 9, minute: 15, retryIntervalMinutes: 45, maxAttempts: 5 },
    })
  })

  it('getNextRun 准确反映暂停、未到时刻、等待重试与明日时刻', () => {
    // 默认开启 08:30
    store.saveSettings({
      schedule: { enabled: true, hour: 9, minute: 5, retryIntervalMinutes: 20, maxAttempts: 4 },
    })
    const st1 = scheduler.getNextRun()
    assert.equal(st1.enabled, true)
    assert.equal(st1.scheduleTime, '09:05')
    assert.equal(st1.retryIntervalMinutes, 20)
    assert.equal(st1.maxAttempts, 4)
    assert.ok(st1.nextRunAt)

    // 暂停自动调度
    store.saveSettings({
      schedule: { enabled: false, hour: 9, minute: 5, retryIntervalMinutes: 20, maxAttempts: 4 },
    })
    const st2 = scheduler.getNextRun()
    assert.equal(st2.enabled, false)
    assert.equal(st2.nextRunAt, null)
    assert.equal(st2.pending, false)
  })

  it('maybeRunDaily 遵守暂停开关,开启后仅签未签成账号(精准重试)', async () => {
    let calls = []
    adapters.register({
      id: '_sched_mock',
      name: 'SchedMock',
      credentialSchema: [],
      async checkin(cred) {
        calls.push(cred.tag)
        if (cred.fail) return { ok: false, expired: true, message: 'mock fail' }
        return { ok: true, already: false, message: 'mock ok' }
      },
    })

    store.addAccount({ platform: '_sched_mock', name: 'ok号', credential: { tag: 'ok', fail: false } })
    store.addAccount({ platform: '_sched_mock', name: 'bad号', credential: { tag: 'bad', fail: true } })

    // 1. 暂停自动调度时不执行
    store.saveSettings({
      schedule: { enabled: false, hour: 0, minute: 0, retryIntervalMinutes: 5, maxAttempts: 3 },
    })
    const skipped = await scheduler.maybeRunDaily()
    assert.equal(skipped, null)
    assert.equal(calls.length, 0)

    // 2. 开启后首次运行:两个账号都签
    store.saveSettings({
      schedule: { enabled: true, hour: 0, minute: 0, retryIntervalMinutes: 30, maxAttempts: 3 },
    })
    const first = await scheduler.maybeRunDaily()
    assert.equal(first.length, 2)
    assert.deepEqual(calls.sort(), ['bad', 'ok'])

    // 3. 清除上次尝试时间(跳过 30 分钟冷却),模拟重试:应只重试失败的 bad号
    calls = []
    const st = store.loadState()
    store.saveState({ ...st, lastAttemptAt: Date.now() - 60 * 60 * 1000 })
    const retry = await scheduler.maybeRunDaily()
    assert.equal(retry.length, 1)
    assert.equal(retry[0].accountName, 'bad号')
    assert.deepEqual(calls, ['bad'])
  })

  it('getNextRun 在当天收工后新增待签账号时给出 pending,不再误报明天', () => {
    const now = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`

    store.saveSettings({
      schedule: { enabled: true, hour: 0, minute: 0, retryIntervalMinutes: 30, maxAttempts: 5 },
    })
    // 模拟当天已跑过一次且当前无待签账号
    store.saveState({
      lastRunDate: today,
      lastAttemptDate: today,
      lastAttemptAt: Date.now() - 31 * 60 * 1000,
      lastAttempts: 1,
    })
    assert.equal(scheduler.getNextRun().pending, false)

    // 收工后又新增账号:应提示即将补签,而不是显示明天
    adapters.register({
      id: '_next_run_mock',
      name: 'NextRunMock',
      credentialSchema: [],
      async checkin() { return { ok: true, expired: false, message: 'ok' } },
    })
    store.addAccount({ platform: '_next_run_mock', name: '晚加号', credential: {} })

    const st = scheduler.getNextRun()
    assert.equal(st.pending, true)
    assert.equal(st.enabled, true)
  })

  it('runOne 单账号签到同时写入历史与账号状态', async () => {
    adapters.register({
      id: '_one_mock',
      name: 'OneMock',
      credentialSchema: [],
      async checkin() { return { ok: true, already: true, expired: false, message: '已签到' } },
    })
    const acc = store.addAccount({ platform: '_one_mock', name: '单号', credential: {} })

    const entry = await scheduler.runOne(acc)
    assert.equal(entry.ok, true)
    assert.equal(entry.already, true)
    assert.equal(store.getAccount(acc.id).lastCheckin.ok, true)

    const history = store.loadHistory(1)
    assert.equal(history[0].accountId, acc.id)
    assert.equal(history[0].message, '已签到')
  })

  it('runAllAccounts 等待进行中的任务并补齐剩余账号,结果覆盖全部账号', async () => {
    let release
    const gate = new Promise((resolve) => { release = resolve })
    let blocked = false
    adapters.register({
      id: '_flight_mock',
      name: 'FlightMock',
      credentialSchema: [],
      async checkin(cred) {
        // 只阻塞第一个慢账号,模拟自动任务进行中
        if (cred.tag === 'slow' && !blocked) {
          blocked = true
          await gate
        }
        return { ok: true, already: false, expired: false, message: 'ok' }
      },
    })

    const slow = store.addAccount({ platform: '_flight_mock', name: '慢号', credential: { tag: 'slow' } })
    store.addAccount({ platform: '_flight_mock', name: '快号', credential: { tag: 'fast' } })

    // 模拟自动任务只签了慢号,手动全量应等它结束后再补签快号
    const first = scheduler.runAll({ accounts: [slow] })
    const all = scheduler.runAllAccounts()
    release()

    assert.equal((await first).length, 1)
    const allResults = await all
    assert.equal(allResults.length, 2)
    assert.deepEqual(allResults.map((r) => r.accountName).sort(), ['快号', '慢号'])
  })
})
