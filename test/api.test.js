'use strict'

const { describe, it, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const store = require('../lib/store')
const adapters = require('../lib/adapters')
const { startServer } = require('../server')

describe('server HTTP API 集成测试', () => {
  let tmpDir
  let prevDataDir
  let srv
  let baseUrl

  before(async () => {
    prevDataDir = process.env.DATA_DIR
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-api-'))
    process.env.DATA_DIR = tmpDir
    // 用假平台验证签到链路,避免测试真的访问外部接口
    adapters.register({
      id: '_api_mock',
      name: 'ApiMock',
      credentialSchema: [{ key: 'key', label: 'KEY', required: true }],
      async checkin(cred) {
        return cred.key === 'bad'
          ? { ok: false, expired: true, message: 'mock 过期' }
          : { ok: true, already: false, message: 'mock 成功' }
      },
    })
    srv = await startServer({ port: 0, host: '127.0.0.1', enableScheduler: false })
    baseUrl = `http://127.0.0.1:${srv.port}`
  })

  after(async () => {
    if (srv) await srv.close()
    if (prevDataDir === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = prevDataDir
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  async function reqJson(urlPath, options = {}) {
    const res = await fetch(`${baseUrl}${urlPath}`, options)
    const data = await res.json().catch(() => ({}))
    return { status: res.status, data }
  }

  it('静态页面与拆分资源正常返回', async () => {
    for (const file of ['/', '/app.css', '/app.js']) {
      const res = await fetch(`${baseUrl}${file}`)
      assert.equal(res.status, 200, `${file} 应返回 200`)
    }
  })

  it('平台列表、添加校验、去重、更新凭证与删除全链路正常', async () => {
    const { status: pStatus, data: platforms } = await reqJson('/api/platforms')
    assert.equal(pStatus, 200)
    assert.ok(platforms.some((p) => p.id === 'trae'))
    assert.ok(platforms.some((p) => p.id === 'workbuddy'))

    // 未知平台与缺必填字段
    assert.equal((await reqJson('/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'nope', credential: {} }),
    })).status, 400)

    assert.equal((await reqJson('/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'trae', credential: {} }),
    })).status, 400)

    // 添加首个账号
    const add1 = await reqJson('/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'trae', name: '大号', credential: { token: 'secret_token_11111', deviceId: 'd1' } }),
    })
    assert.equal(add1.status, 200)
    assert.equal(add1.data.existing, false)

    // 同 token 去重
    const dup = await reqJson('/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'trae', credential: { token: 'secret_token_11111' } }),
    })
    assert.equal(dup.status, 200)
    assert.equal(dup.data.existing, true)

    // 添加第二个账号用于冲突测试
    const add2 = await reqJson('/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'trae', name: '小号', credential: { token: 'secret_token_22222' } }),
    })
    assert.equal(add2.status, 200)

    // 列表脱敏不包含完整 token
    const list = await reqJson('/api/accounts')
    assert.equal(list.data.length, 2)
    assert.ok(!JSON.stringify(list.data).includes('secret_token_11111'))

    // PUT 仅改备注名
    const rename = await reqJson(`/api/accounts/${add1.data.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '大号改名' }),
    })
    assert.equal(rename.status, 200)
    assert.equal(rename.data.name, '大号改名')

    // PUT 更新凭证为与另一账号冲突的 token → 409
    const conflict = await reqJson(`/api/accounts/${add1.data.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: { token: 'secret_token_22222' } }),
    })
    assert.equal(conflict.status, 409)

    // PUT 正常更新凭证
    const upd = await reqJson(`/api/accounts/${add1.data.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: { token: 'secret_token_33333' } }),
    })
    assert.equal(upd.status, 200)
    assert.equal(store.getAccount(add1.data.id).credential.token, 'secret_token_33333')

    // 删除账号
    const del = await reqJson(`/api/accounts/${add2.data.id}`, { method: 'DELETE' })
    assert.equal(del.status, 200)
    assert.equal(del.data.ok, true)
  })

  it('通知与调度设置支持独立保存、secret 留空保留与参数校验', async () => {
    // 1. 保存通知设置
    const s1 = await reqJson('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        onlyFail: true,
        channels: { serverchan: { sendKey: 'SCTkey99999' } },
      }),
    })
    assert.equal(s1.status, 200)

    // 2. 单独保存调度设置不应覆盖通知配置
    const s2 = await reqJson('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schedule: { enabled: true, hour: 9, minute: 45, retryIntervalMinutes: 15, maxAttempts: 4 },
      }),
    })
    assert.equal(s2.status, 200)
    assert.equal(s2.data.schedule.hour, 9)
    assert.equal(s2.data.schedule.minute, 45)

    // 3. /api/status 实时反映新的调度时间
    const st = await reqJson('/api/status')
    assert.equal(st.status, 200)
    assert.equal(st.data.scheduleTime, '09:45')

    // 4. 非法调度参数返回 400
    const bad = await reqJson('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schedule: { enabled: true, hour: 99, minute: 0, retryIntervalMinutes: 15, maxAttempts: 4 },
      }),
    })
    assert.equal(bad.status, 400)

    // 5. GET /api/settings:secret 不回显,通知配置与调度配置都在
    const got = await reqJson('/api/settings')
    assert.equal(got.status, 200)
    assert.equal(got.data.onlyFail, true)
    assert.equal(got.data.schedule.hour, 9)
    assert.ok(!JSON.stringify(got.data).includes('SCTkey99999'))
    const scField = got.data.channels.find((c) => c.id === 'serverchan').fields[0]
    assert.equal(scField.configured, true)
    assert.equal(store.loadSettings().notify.channels.serverchan.sendKey, 'SCTkey99999')
  })

  it('本机同源校验:拦截跨站 Origin 写请求(403),放行同源请求(200)', async () => {
    const blocked = await fetch(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ onlyFail: false, channels: {} }),
    })
    assert.equal(blocked.status, 403)

    const allowed = await fetch(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
      },
      body: JSON.stringify({ onlyFail: false, channels: {} }),
    })
    assert.equal(allowed.status, 200)
  })

  it('单账号签到写历史且凭证脱敏不暴露前缀', async () => {
    const add = await reqJson('/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: '_api_mock', name: '签到号', credential: { key: 'abcdefghijklmnop' } }),
    })
    assert.equal(add.status, 200)

    const list = await reqJson('/api/accounts')
    const item = list.data.find((a) => a.id === add.data.id)
    assert.ok(!item.credentialMasked.includes('abcdefgh'), '不应暴露凭证前缀')
    assert.match(item.credentialMasked, /已隐藏/)

    const before = await reqJson('/api/history')
    const res = await reqJson(`/api/accounts/${add.data.id}/checkin`, { method: 'POST' })
    assert.equal(res.status, 200)
    assert.equal(res.data.ok, true)

    const after = await reqJson('/api/history')
    assert.equal(after.data.length, before.data.length + 1)
    assert.equal(after.data[0].accountId, add.data.id)
    assert.equal(store.getAccount(add.data.id).lastCheckin.ok, true)
  })

  it('取消不存在的绑定会话返回 404', async () => {
    const res = await reqJson('/api/bind/workbuddy/cancel/not-exist', { method: 'POST' })
    assert.equal(res.status, 404)
  })
})
