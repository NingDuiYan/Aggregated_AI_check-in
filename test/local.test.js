'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const zcodeLocal = require('../lib/local/zcode')
const minimaxLocal = require('../lib/local/minimax')

/**
 * 按 ZCode 的 enc:v1 格式加密一个值,用于验证解密链路
 * @param {string} plain
 * @returns {string}
 */
function encryptV1(plain) {
  const key = zcodeLocal.deriveV1Key()
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `enc:v1:${iv.toString('base64url')}.${tag.toString('base64url')}.${data.toString('base64url')}`
}

describe('lib/local/zcode', () => {
  it('明文 token 原样返回并剥掉 Bearer 前缀', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-local-'))
    try {
      fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify({
        zcodejwttoken: 'Bearer abc.def.ghi',
      }))
      assert.deepEqual(zcodeLocal.readLocalZcodeCredential({ dir }), { sessionToken: 'abc.def.ghi' })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('能解开 enc:v1 加密的会话 token', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-local-'))
    try {
      fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify({
        zcodejwttoken: encryptV1('Bearer enc.token.value'),
      }))
      assert.deepEqual(zcodeLocal.readLocalZcodeCredential({ dir }), { sessionToken: 'enc.token.value' })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('数据文件缺失、字段无法解密或格式不认识时抛出 400 便于前端提示', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-local-'))
    try {
      assert.throws(() => zcodeLocal.readLocalZcodeCredential({ dir }), (e) => e.status === 400)

      fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify({ zcodejwttoken: 'enc:v1:bad' }))
      assert.throws(() => zcodeLocal.readLocalZcodeCredential({ dir }), (e) => e.status === 400)

      // 没有配置 ZCODE_CREDENTIAL_SECRET 时,enc:v2:env 一定解不开
      fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify({
        zcodejwttoken: 'enc:v2:env:0123456789abcdef01234567:aXY.dGFn.ZGF0YQ',
      }))
      assert.throws(() => zcodeLocal.readLocalZcodeCredential({ dir }), (e) => e.status === 400)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('decryptValue 对非密文原样返回,对未知前缀返回 null', () => {
    const ctx = { credentialsFile: path.join(os.tmpdir(), 'none.json') }
    assert.equal(zcodeLocal.decryptValue('plain-token', ctx), 'plain-token')
    assert.equal(zcodeLocal.decryptValue('enc:v9:xxx', ctx), null)
    assert.equal(zcodeLocal.decryptValue(undefined, ctx), null)
  })
})

describe('lib/local/minimax', () => {
  /**
   * 按客户端的目录结构写入 auth.json
   * @param {string} root 数据目录
   * @param {string} region en / cn
   * @param {object} records
   */
  function writeAuth(root, region, records) {
    const dir = path.join(root, 'auth', 'prod', region, 'mcode-public')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ schemaVersion: 1, records }))
  }

  it('取过期时间最晚的一条记录,并带上所在站点', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-local-'))
    try {
      const now = Date.now()
      writeAuth(dir, 'en', {
        'com.minimax.mcode.oauth.prod.en\0old': { accessToken: 'old', expiresAtMs: now + 1000, generation: 1 },
        'com.minimax.mcode.oauth.prod.en\0new': { accessToken: 'new', expiresAtMs: now + 3600_000, generation: 2 },
      })
      assert.deepEqual(minimaxLocal.readLocalMinimaxCredential({ dir }), { accessToken: 'new', region: 'en' })

      const cnDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-local-'))
      try {
        writeAuth(cnDir, 'cn', { key: { accessToken: 'cn-token', expiresAtMs: now + 60_000 } })
        assert.deepEqual(minimaxLocal.readLocalMinimaxCredential({ dir: cnDir }), { accessToken: 'cn-token', region: 'cn' })
      } finally {
        fs.rmSync(cnDir, { recursive: true, force: true })
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('没有登录数据或登录已过期时抛出 400', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-local-'))
    try {
      assert.throws(() => minimaxLocal.readLocalMinimaxCredential({ dir }), (e) => e.status === 400)

      writeAuth(dir, 'en', { key: { accessToken: 'expired', expiresAtMs: Date.now() - 60_000 } })
      assert.throws(() => minimaxLocal.readLocalMinimaxCredential({ dir }), (e) => e.status === 400)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
