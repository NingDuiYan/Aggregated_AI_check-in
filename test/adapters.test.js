'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')

const adapters = require('../lib/adapters')
const trae = require('../lib/adapters/trae')
const modelscope = require('../lib/adapters/modelscope')
const astudio = require('../lib/adapters/astudio')
const custom = require('../lib/adapters/custom')
const { doCheckin } = require('../lib/checkin')

/**
 * 构造同时支持 json() 与 text() 的响应桩(AStudio 走 text 解析)
 * @param {number} status
 * @param {object|null} body
 */
function stubResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => (body === null ? '' : JSON.stringify(body)),
  }
}

describe('lib/adapters 与 lib/checkin', () => {
  it('内置包含 trae 与 workbuddy 适配器且元信息规范', () => {
    const list = adapters.listAdapters()
    const ids = list.map((p) => p.id)
    assert.ok(ids.includes('trae'))
    assert.ok(ids.includes('workbuddy'))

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

  it('modelscope 适配器按令牌/ Cookie 分别组头并映射过期与业务失败', async () => {
    const realFetch = global.fetch
    try {
      // 1. 令牌走 Bearer
      let seen = null
      global.fetch = async (url, init) => {
        seen = { url: String(url), headers: init.headers }
        return stubResponse(200, { Success: true, Data: { Name: '魔搭用户' } })
      }
      const okRes = await modelscope.checkin({ token: 'ms-abcdef' })
      assert.equal(okRes.ok, true)
      assert.match(okRes.message, /魔搭用户/)
      assert.equal(seen.headers.Authorization, 'Bearer ms-abcdef')
      assert.equal(seen.headers.Cookie, undefined)

      // 2. 非令牌按整串 Cookie 发送
      global.fetch = async (url, init) => {
        seen = { headers: init.headers }
        return stubResponse(200, { Success: true })
      }
      await modelscope.checkin({ token: 'm_session_id=abc; csrf=1' })
      assert.equal(seen.headers.Cookie, 'm_session_id=abc; csrf=1')
      assert.equal(seen.headers.Authorization, undefined)

      // 3. 登录态失效
      global.fetch = async () => stubResponse(403, { Code: 10019901001, Message: '禁止访问' })
      const expired = await modelscope.checkin({ token: 'ms-x' })
      assert.equal(expired.ok, false)
      assert.equal(expired.expired, true)

      // 4. HTTP 200 但业务失败不能算签成
      global.fetch = async () => stubResponse(200, { Success: false, Message: '请先绑定阿里云账号' })
      const bizFail = await modelscope.checkin({ token: 'ms-x' })
      assert.equal(bizFail.ok, false)
      assert.match(bizFail.message, /绑定阿里云/)
    } finally {
      global.fetch = realFetch
    }
  })

  it('astudio 适配器能识别待领取弹窗、已到账与登录失效', async () => {
    const realFetch = global.fetch
    const requests = []
    try {
      // 1. 有每日积分弹窗:先查 pending,再 complete 一次
      global.fetch = async (url) => {
        const path = String(url)
        requests.push(path)
        if (path.includes('client-popups/pending')) {
          return stubResponse(200, {
            code: 0,
            flag: true,
            data: [{ componentType: 'DAILY_REWARD_DIALOG', popupId: 'p1', instanceKey: 'k1', payload: { points: 100 } }],
          })
        }
        return stubResponse(200, { code: 0, flag: true, data: {} })
      }
      const claimed = await astudio.checkin({ accountId: 'a1', token: 't1', ssoSessionId: 's1' })
      assert.equal(claimed.ok, true)
      assert.equal(claimed.already, undefined)
      assert.match(claimed.message, /\+100/)
      assert.equal(requests.filter((u) => u.includes('client-popups/complete')).length, 1)

      // 2. 没有弹窗:说明当日积分已到账
      global.fetch = async () => stubResponse(200, { code: 0, flag: true, data: [] })
      const already = await astudio.checkin({ accountId: 'a1', token: 't1' })
      assert.equal(already.ok, true)
      assert.equal(already.already, true)

      // 3. 网关 80000 = 登录态失效,需标记过期
      global.fetch = async () => stubResponse(200, { code: 80000, flag: false, desc: '登录异常，请重新登录' })
      const expired = await astudio.checkin({ accountId: 'a1', token: 't1' })
      assert.equal(expired.ok, false)
      assert.equal(expired.expired, true)
    } finally {
      global.fetch = realFetch
    }
  })

  it('custom 适配器按配置发请求并按关键词判定结果', async () => {
    const realFetch = global.fetch
    try {
      // 1. 地址非法直接拒绝,不发请求
      const badUrl = await custom.checkin({ url: 'example.com/api' })
      assert.equal(badUrl.ok, false)
      assert.match(badUrl.message, /http/)

      // 2. 请求头不是合法 JSON
      const badJson = await custom.checkin({ url: 'https://x.test/c', headers: '{cookie:1}' })
      assert.equal(badJson.ok, false)
      assert.match(badJson.message, /请求头/)

      // 3. 命中过期关键词
      global.fetch = async () => stubResponse(200, { msg: '未登录' })
      const expired = await custom.checkin({ url: 'https://x.test/c', expiredKeyword: '未登录' })
      assert.equal(expired.ok, false)
      assert.equal(expired.expired, true)

      // 4. 命中成功关键词才算签成
      let seenInit = null
      global.fetch = async (url, init) => {
        seenInit = init
        return stubResponse(200, { msg: '签到成功 +5' })
      }
      const okRes = await custom.checkin({
        url: 'https://x.test/c',
        method: 'post',
        headers: '{"cookie":"a=b"}',
        successKeyword: '签到成功',
      })
      assert.equal(okRes.ok, true)
      assert.equal(seenInit.method, 'POST')
      assert.equal(seenInit.headers.Cookie || seenInit.headers.cookie, 'a=b')
      assert.equal(seenInit.body, '{}')

      // 5. HTTP 2xx 但未命中成功关键词视为失败
      global.fetch = async () => stubResponse(200, { msg: '请稍后再试' })
      const noKeyword = await custom.checkin({ url: 'https://x.test/c', successKeyword: '签到成功' })
      assert.equal(noKeyword.ok, false)
      assert.match(noKeyword.message, /成功关键词/)
    } finally {
      global.fetch = realFetch
    }
  })
})
