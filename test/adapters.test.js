'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')

const adapters = require('../lib/adapters')
const trae = require('../lib/adapters/trae')
const qoder = require('../lib/adapters/qoder')
const zcode = require('../lib/adapters/zcode')
const minimax = require('../lib/adapters/minimax')
const { doCheckin } = require('../lib/checkin')

describe('lib/adapters 与 lib/checkin', () => {
  it('内置包含 AI 编程平台适配器且元信息规范', () => {
    const list = adapters.listAdapters()
    const ids = list.map((p) => p.id)
    for (const id of ['trae', 'workbuddy', 'qoder', 'zcode', 'minimax']) {
      assert.ok(ids.includes(id), `缺少内置平台 ${id}`)
    }

    for (const p of list) {
      assert.equal(typeof p.checkin, 'undefined', '元信息不应暴露 checkin 实现函数')
      assert.ok(Array.isArray(p.credentialSchema))
      assert.ok(p.name)
    }
  })

  it('注册非法适配器应抛错', () => {
    assert.throws(() => adapters.register(null), /无效的适配器/)
    assert.throws(() => adapters.register({ id: 'bad' }), /无效的适配器/)
  })

  it('doCheckin 正确分发到注册的适配器并兜底异常', async () => {
    adapters.register({
      id: '_test_ok',
      name: 'TestOK',
      credentialSchema: [{ key: 'key', label: 'KEY', required: true }],
      async checkin(cred) {
        return { ok: cred.key === 'good', expired: false, message: `got:${cred.key}` }
      },
    })
    adapters.register({
      id: '_test_throw',
      name: 'TestThrow',
      credentialSchema: [],
      async checkin() {
        throw new Error('boom')
      },
    })

    const okRes = await doCheckin({ id: '1', platform: '_test_ok', name: 't', credential: { key: 'good' } })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.message, 'got:good')

    const failRes = await doCheckin({ id: '2', platform: '_test_ok', name: 't', credential: { key: 'bad' } })
    assert.equal(failRes.ok, false)

    const throwRes = await doCheckin({ id: '3', platform: '_test_throw', name: 't', credential: {} })
    assert.equal(throwRes.ok, false)
    assert.match(throwRes.message, /签到异常:boom/)

    const unknownRes = await doCheckin({ id: '4', platform: 'unknown_xyz', name: 't', credential: {} })
    assert.equal(unknownRes.ok, false)
    assert.match(unknownRes.message, /未知平台/)
  })

  it('trae 适配器正确映射过期、已签到、缺少设备 ID 与正常签到', async () => {
    const realFetch = global.fetch
    const jsonRes = (status, body) => ({
      status,
      ok: status >= 200 && status < 300,
      json: async () => body,
    })
    try {
      // 1. token 过期
      global.fetch = async () => jsonRes(401, {})
      const expired = await trae.checkin({ token: 't' })
      assert.equal(expired.ok, false)
      assert.equal(expired.expired, true)

      // 2. 今日已签到:标记 already,不能算作本次签到成果
      global.fetch = async () => jsonRes(200, {
        data: { checked_in: true, enable: true, credits: 12, extra_credits: 1 },
      })
      const already = await trae.checkin({ token: 't' })
      assert.equal(already.ok, true)
      assert.equal(already.already, true)
      assert.match(already.message, /12/)

      // 3. claim 返回 9004:提示补齐 deviceId
      global.fetch = async (url) => (String(url).endsWith('/status')
        ? jsonRes(200, { data: { checked_in: false, enable: true } })
        : jsonRes(200, { data: { code: 9004, message: 'no device' } }))
      const noDevice = await trae.checkin({ token: 't' })
      assert.equal(noDevice.ok, false)
      assert.match(noDevice.message, /deviceId/)

      // 4. 正常签到:status → claim → status 共三次请求
      const calls = []
      global.fetch = async (url) => {
        calls.push(String(url))
        if (String(url).endsWith('/status')) {
          return jsonRes(200, { data: { checked_in: false, enable: true, credits: 3 } })
        }
        return jsonRes(200, { data: { code: 0 } })
      }
      const okRes = await trae.checkin({ token: 't' })
      assert.equal(okRes.ok, true)
      assert.equal(okRes.already, undefined)
      assert.match(okRes.message, /积分 3/)
      assert.equal(calls.filter((u) => u.endsWith('/claim')).length, 1)
      assert.equal(calls.filter((u) => u.endsWith('/status')).length, 2)
    } finally {
      global.fetch = realFetch
    }
  })

  it('qoder 适配器正确映射令牌失效、领取成功、已领取与无活动', async () => {
    const realFetch = global.fetch
    const jsonRes = (status, body) => ({
      status,
      ok: status >= 200 && status < 300,
      text: async () => JSON.stringify(body),
    })
    const now = Date.now()
    const exchangeOk = (url) => String(url).includes('/jobToken/exchange')
    try {
      // 1. PAT 无效
      global.fetch = async () => jsonRes(401, {})
      const bad = await qoder.checkin({ personalToken: 'bad' })
      assert.equal(bad.ok, false)
      assert.equal(bad.expired, true)

      // 2. 有可领活动:exchange → campaigns → claim
      global.fetch = async (url) => {
        const u = String(url)
        if (exchangeOk(u)) return jsonRes(200, { token: 'jwt' })
        if (u.includes('/me/campaigns/')) {
          return jsonRes(200, { data: { status: 'CLAIMED', benefit: { amount: 100 } } })
        }
        return jsonRes(200, {
          campaigns: [{
            campaignId: 'c1',
            actionType: 'CLAIM_BENEFIT',
            claimStatus: 'CLAIMABLE',
            startAt: now - 3600_000,
            endAt: now + 3600_000,
            benefit: { amount: 100 },
          }],
        })
      }
      const okRes = await qoder.checkin({ personalToken: 'pat' })
      assert.equal(okRes.ok, true)
      assert.equal(okRes.already, undefined)
      assert.match(okRes.message, /100/)

      // 3. 活动已领过:claimStatus 不是 CLAIMABLE,不能再去 POST claim
      global.fetch = async (url) => {
        if (exchangeOk(String(url))) return jsonRes(200, { token: 'jwt' })
        return jsonRes(200, {
          campaigns: [{
            campaignId: 'c1',
            actionType: 'CLAIM_BENEFIT',
            claimStatus: 'CLAIMED',
            startAt: now,
            endAt: now + 3600_000,
          }],
        })
      }
      const already = await qoder.checkin({ personalToken: 'pat' })
      assert.equal(already.ok, true)
      assert.equal(already.already, true)

      // 4. 完全没有签到活动
      global.fetch = async (url) => (exchangeOk(String(url))
        ? jsonRes(200, { token: 'jwt' })
        : jsonRes(200, { campaigns: [] }))
      const none = await qoder.checkin({ personalToken: 'pat' })
      assert.equal(none.ok, false)
      assert.match(none.message, /没有可领取/)
    } finally {
      global.fetch = realFetch
    }
  })

  it('minimax 适配器正确映射令牌失效、已签到、领取成功与已领过', async () => {
    const realFetch = global.fetch
    const jsonRes = (status, body) => ({
      status,
      ok: status >= 200 && status < 300,
      text: async () => JSON.stringify(body),
    })
    try {
      // 1. token 失效
      global.fetch = async () => jsonRes(401, {})
      const expired = await minimax.checkin({ accessToken: 't' })
      assert.equal(expired.expired, true)

      // 2. 今天已经领过:直接读签到表即可判定
      global.fetch = async () => jsonRes(200, {
        base_resp: { status_code: 0 },
        data: { days: [{ day_no: 3, points: 10, bonus_points: 5, status: 3, is_today: true }] },
      })
      const already = await minimax.checkin({ accessToken: 't' })
      assert.equal(already.ok, true)
      assert.equal(already.already, true)
      assert.match(already.message, /第 3 天/)

      // 3. 可领 → claim 成功;同时确认签名头已带上,否则网关直接 400
      const calls = []
      global.fetch = async (url, init) => {
        calls.push({ url: String(url), headers: (init && init.headers) || {} })
        if (String(url).includes('/signin/claim')) {
          return jsonRes(200, {
            base_resp: { status_code: 0 },
            data: { claim_result: 1, day_no: 4, points: 10 },
          })
        }
        return jsonRes(200, {
          base_resp: { status_code: 0 },
          data: { days: [{ day_no: 4, points: 10, status: 2, is_today: true }] },
        })
      }
      const okRes = await minimax.checkin({ accessToken: 't' })
      assert.equal(okRes.ok, true)
      assert.match(okRes.message, /第 4 天/)
      assert.ok(calls[0].headers['x-signature'])
      assert.ok(calls[0].headers['x-timestamp'])
      assert.match(calls[0].headers.authorization, /^Bearer /)

      // 4. claim 返回 2:今天已领过
      global.fetch = async (url) => {
        if (String(url).includes('/signin/claim')) {
          return jsonRes(200, { base_resp: { status_code: 0 }, data: { claim_result: 2, day_no: 4 } })
        }
        return jsonRes(200, {
          base_resp: { status_code: 0 },
          data: { days: [{ day_no: 4, points: 10, status: 2, is_today: true }] },
        })
      }
      const dup = await minimax.checkin({ accessToken: 't' })
      assert.equal(dup.ok, true)
      assert.equal(dup.already, true)
    } finally {
      global.fetch = realFetch
    }
  })

  it('zcode 适配器正确映射礼包领取、已领、客户端校验与无投放', async () => {
    const realFetch = global.fetch
    const jsonRes = (status, body) => ({
      status,
      ok: status >= 200 && status < 300,
      text: async () => JSON.stringify(body),
    })
    const feed = {
      data: {
        deliveries: [{
          banner: {
            buttons: [{ action: { type: 'claim_zcode_plan', args: { plan_id: 'plan-1' } } }],
            background: { args: { zcode_plan: { name: 'ZCODE WEEKEND BUILD' } } },
          },
        }],
      },
    }
    const withClaim = (body) => async (url) => (String(url).includes('/marketing/touch')
      ? jsonRes(200, feed)
      : jsonRes(200, body))
    try {
      // 1. 领取成功
      global.fetch = withClaim({ code: 0, msg: 'Plan claimed successfully.' })
      const okRes = await zcode.checkin({ sessionToken: 'jwt' })
      assert.equal(okRes.ok, true)
      assert.match(okRes.message, /WEEKEND/)

      // 2. 1003:今天已领过
      global.fetch = withClaim({ code: 1003, msg: 'already claimed' })
      const already = await zcode.checkin({ sessionToken: 'jwt' })
      assert.equal(already.ok, true)
      assert.equal(already.already, true)

      // 3. 3007:需要客户端安全校验,必须如实提示而不是报成功
      global.fetch = withClaim({ code: 3007, msg: 'captcha required' })
      const captcha = await zcode.checkin({ sessionToken: 'jwt' })
      assert.equal(captcha.ok, false)
      assert.match(captcha.message, /客户端/)

      // 4. 横幅没有投放
      global.fetch = async () => jsonRes(200, { data: { deliveries: [] } })
      const none = await zcode.checkin({ sessionToken: 'jwt' })
      assert.equal(none.ok, false)
      assert.match(none.message, /没有可领取/)

      // 5. 登录态失效
      global.fetch = async () => jsonRes(401, {})
      const expired = await zcode.checkin({ sessionToken: 'jwt' })
      assert.equal(expired.expired, true)
    } finally {
      global.fetch = realFetch
    }
  })
})
