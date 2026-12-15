'use strict'

const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const store = require('../lib/store')

describe('lib/store', () => {
  let tmpDir
  let prevDataDir

  beforeEach(() => {
    prevDataDir = process.env.DATA_DIR
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-store-'))
    process.env.DATA_DIR = tmpDir
  })

  afterEach(() => {
    if (prevDataDir === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = prevDataDir
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('支持账号的增、查、改、删且无残留临时文件', () => {
    assert.deepEqual(store.loadAccounts(), [])

    const a = store.addAccount({
      platform: 'trae',
      name: '主号',
      credential: { token: 'tok_1', deviceId: 'dev_1' },
    })
    assert.ok(a.id)
    assert.equal(store.getAccount(a.id).name, '主号')

    // 记录一次失败结果后更新凭证:应清除旧失败标注,保留原 id 与 createdAt
    store.updateAccountResult(a.id, { ok: false, expired: true, message: 'token 已过期' })
    assert.equal(store.getAccount(a.id).lastCheckin.ok, false)
    assert.equal(store.getAccount(a.id).lastCheckin.expired, true)

    const updated = store.updateAccount(a.id, {
      name: '主号-新',
      credential: { token: 'tok_2', deviceId: 'dev_2' },
    })
    assert.equal(updated.id, a.id)
    assert.equal(updated.createdAt, a.createdAt)
    assert.equal(updated.name, '主号-新')
    assert.equal(updated.credential.token, 'tok_2')
    assert.equal(updated.lastCheckin, undefined)

    // 记录成功结果后再仅改备注名:应保留成功标注
    store.updateAccountResult(a.id, { ok: true, already: false, message: '签到成功' })
    const renamed = store.updateAccount(a.id, { name: '主号-终版' })
    assert.equal(renamed.lastCheckin.ok, true)

    assert.equal(store.removeAccount(a.id), true)
    assert.equal(store.removeAccount(a.id), false)
    assert.equal(store.getAccount(a.id), null)

    const leftovers = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'))
    assert.deepEqual(leftovers, [])
  })

  it('损坏或非预期类型的 JSON 文件按兜底值安全读取', () => {
    fs.writeFileSync(path.join(tmpDir, 'accounts.json'), '{broken json', 'utf8')
    fs.writeFileSync(path.join(tmpDir, 'history.json'), '{"not":"array"}', 'utf8')
    fs.writeFileSync(path.join(tmpDir, 'state.json'), '[]', 'utf8')
    fs.writeFileSync(path.join(tmpDir, 'settings.json'), 'null', 'utf8')

    assert.deepEqual(store.loadAccounts(), [])
    assert.deepEqual(store.loadHistory(), [])
    assert.deepEqual(store.loadState(), {})
    assert.deepEqual(store.loadSettings(), {})

    // 写入恢复正常
    store.appendHistory({ accountId: '1', accountName: 'a', platform: 'trae', ok: true, message: 'ok' })
    assert.equal(store.loadHistory().length, 1)
  })

  it('历史记录自动裁剪到 200 条上限(最新在前)', () => {
    for (let i = 0; i < 210; i++) {
      store.appendHistory({ accountId: 'a1', accountName: `item-${i}`, platform: 'trae', ok: true, message: '' })
    }
    const all = store.loadHistory(500)
    assert.equal(all.length, 200)
    assert.equal(all[0].accountName, 'item-209')
    assert.equal(all[199].accountName, 'item-10')
  })
})
