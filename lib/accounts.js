#!/usr/bin/env node
/**
 * 账号领域逻辑:凭证脱敏与校验、按平台判重的新增/更新、本机 Trae 登录态读取
 * 从 server.js 抽出,避免路由文件同时承载业务规则与 HTTP 细节
 */
'use strict'

const path = require('path')
const { execFile } = require('node:child_process')

const store = require('./store')
const adapters = require('./adapters')

/**
 * 脱敏显示凭证:只暴露长度,避免 token 前缀外泄
 * @param {string} str
 * @returns {string}
 */
function mask(str) {
  if (!str) return '-'
  return `<已隐藏,共 ${str.length} 字符>`
}

/**
 * 按平台适配器 schema 生成通用脱敏展示文本
 * @param {object} account
 * @returns {string}
 */
function maskCredential(account) {
  const adapter = adapters.getAdapter(account.platform)
  const cred = account.credential || {}
  if (adapter?.credentialSchema?.length) {
    const field = adapter.credentialSchema.find((f) => String(cred[f.key] || '').trim())
      || adapter.credentialSchema[0]
    return `${field.key} ${mask(String(cred[field.key] || ''))}`
  }
  return `credential ${mask(String(cred.token || cred.cookie || ''))}`
}

/**
 * 按适配器 schema 裁剪、去空白并校验必填字段
 * @param {object} adapter
 * @param {object} rawCredential
 * @returns {object}
 */
function cleanAndValidateCredential(adapter, rawCredential) {
  const credential = rawCredential && typeof rawCredential === 'object' ? rawCredential : {}
  const cleaned = {}
  const missing = []
  for (const f of adapter.credentialSchema || []) {
    const val = String(credential[f.key] ?? '').trim()
    cleaned[f.key] = val
    if (f.required && !val) missing.push(f.label)
  }
  if (missing.length) {
    const err = new Error(`缺少必填字段:${missing.join('、')}`)
    err.status = 400
    throw err
  }
  return cleaned
}

/**
 * 校验并添加账号:按适配器 schema 做必填校验 + 平台内判重
 * @param {string} platform
 * @param {string} name
 * @param {object} credential
 * @returns {{existing: boolean, account: object}}
 */
function addAccountValidated(platform, name, credential) {
  const adapter = adapters.getAdapter(platform)
  if (!adapter) {
    const err = new Error(`未知平台:${platform}`)
    err.status = 400
    throw err
  }
  const cleaned = cleanAndValidateCredential(adapter, credential)

  if (adapter.dedupeKey) {
    const key = adapter.dedupeKey(cleaned)
    const exists = store.loadAccounts().find(
      (a) => a.platform === platform && adapter.dedupeKey(a.credential) === key,
    )
    if (exists) return { existing: true, account: exists }
  }

  return { existing: false, account: store.addAccount({ platform, name, credential: cleaned }) }
}

/**
 * 校验并更新已有账号(备注名 / 凭证),判重时排除账号自身
 * @param {string} id
 * @param {{name?: string, credential?: object}} patch
 * @returns {{existing?: boolean, account: object}}
 */
function updateAccountValidated(id, patch) {
  const current = store.getAccount(id)
  if (!current) {
    const err = new Error('账号不存在')
    err.status = 404
    throw err
  }
  const adapter = adapters.getAdapter(current.platform)
  const nextPatch = {}

  if (typeof patch.name === 'string' && patch.name.trim()) {
    nextPatch.name = patch.name.trim()
  }

  if (patch.credential !== undefined) {
    if (!adapter) {
      const err = new Error(`未知平台:${current.platform}`)
      err.status = 400
      throw err
    }
    const cleaned = cleanAndValidateCredential(adapter, patch.credential)
    if (adapter.dedupeKey) {
      const key = adapter.dedupeKey(cleaned)
      const conflict = store.loadAccounts().find(
        (a) => a.id !== id && a.platform === current.platform && adapter.dedupeKey(a.credential) === key,
      )
      if (conflict) return { existing: true, account: conflict }
    }
    nextPatch.credential = cleaned
  }

  const updated = store.updateAccount(id, nextPatch)
  return { existing: false, account: updated }
}

/**
 * 调用 scripts/decrypt-token.js 读取本机 Trae 桌面端登录态
 * @returns {Promise<{token: string, deviceId: string}>}
 */
function readLocalTraeCredential() {
  const script = path.join(__dirname, '..', 'scripts', 'decrypt-token.js')
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [script], { timeout: 15000 }, (err, stdout, stderr) => {
      if (err) {
        const line = String(stderr || '').split('\n').find((item) => item.startsWith('[FAIL]'))
        const reason = line ? line.replace('[FAIL] ', '').trim() : err.message
        const e = new Error(reason)
        e.status = 400
        return reject(e)
      }
      const token = (/^TOKEN:(.+)$/m.exec(stdout) || [])[1]
      const deviceId = ((/^DEVICE_ID:(.+)$/m.exec(stdout) || [])[1] || '').trim()
      if (!token || !token.trim()) {
        const e = new Error('未读取到 token,请先在 Trae 桌面端登录')
        e.status = 400
        return reject(e)
      }
      resolve({ token: token.trim(), deviceId })
    })
  })
}

/**
 * 以历史记录兜底推断各账号最近一次签到结果
 * 新历史带 accountId 可精确匹配;旧历史只记录账号名,重名账号共用同名记录
 * @param {Array} list 账号列表
 * @returns {Map<string, object>} 账号 ID → 签到结果
 */
function latestHistoryByAccount(list) {
  const byId = new Map()
  const byName = new Map()
  for (const item of store.loadHistory(200)) {
    const info = {
      ok: item.ok === true,
      already: item.already === true,
      message: item.message || '',
      time: item.time,
    }
    if (item.accountId && !byId.has(item.accountId)) byId.set(item.accountId, info)
    const nameKey = `${item.platform}:${item.accountName}`
    if (!byName.has(nameKey)) byName.set(nameKey, info)
  }

  const result = new Map()
  list.forEach((a) => {
    const item = byId.get(a.id) || byName.get(`${a.platform}:${a.name}`)
    if (item) result.set(a.id, item)
  })
  return result
}

module.exports = {
  mask,
  maskCredential,
  cleanAndValidateCredential,
  addAccountValidated,
  updateAccountValidated,
  readLocalTraeCredential,
  latestHistoryByAccount,
}
