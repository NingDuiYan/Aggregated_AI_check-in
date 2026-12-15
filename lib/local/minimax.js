#!/usr/bin/env node
/**
 * 本机 MiniMax Code 登录态读取
 * 客户端把 OAuth 凭据放在 ~/.minimax/auth/<buildEnv>/<region>/mcode-public/auth.json:
 *   { schemaVersion, records: { "<service>\0<account>": { accessToken, refreshToken, expiresAtMs, generation } } }
 * 这里只读 access token,不刷新也不回写——refresh token 是一次性的,
 * 服务端替用户刷新会让客户端自己的登录态失效
 */
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// 旧版本客户端用的客户端标识与数据目录名
const CLIENT_ID = 'mcode-public'
const DATA_DIR_NAMES = ['.minimax', '.mavis']

/**
 * 构造带 HTTP 状态码的错误,便于路由层统一返回 400
 * @param {string} message
 * @returns {Error}
 */
function badRequest(message) {
  const e = new Error(message)
  e.status = 400
  return e
}

/** 列出目录下的子项,读不到返回空数组 */
function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

/**
 * 定位客户端数据目录:环境变量优先,其次 ~/.minimax,老版本 ~/.mavis 兜底
 * @returns {string}
 */
function dataDir() {
  const forced = String(process.env.MINIMAX_DATA_DIR || '').trim()
  if (forced) return forced
  for (const name of DATA_DIR_NAMES) {
    const dir = path.join(os.homedir(), name)
    if (fs.existsSync(dir)) return dir
  }
  return path.join(os.homedir(), '.minimax')
}

/**
 * 找出本机所有命名空间下的 auth.json
 * @param {string} root 数据目录(测试可注入)
 * @returns {Array<{file: string, region: string}>}
 */
function findAuthFiles(root) {
  const auth = path.join(root, 'auth')
  const found = []
  for (const buildEnv of safeReaddir(auth)) {
    for (const region of safeReaddir(path.join(auth, buildEnv))) {
      const file = path.join(auth, buildEnv, region, CLIENT_ID, 'auth.json')
      if (fs.existsSync(file)) found.push({ file, region })
    }
  }
  return found
}

/**
 * 读一个 auth.json,取出所有可用的 access token 记录
 * @param {string} file
 * @returns {Array<object>}
 */
function readRecords(file) {
  try {
    const payload = JSON.parse(fs.readFileSync(file, 'utf8'))
    const records = payload?.records
    if (!records || typeof records !== 'object') return []
    return Object.values(records).filter(
      (r) => r && typeof r === 'object' && typeof r.accessToken === 'string' && r.accessToken,
    )
  } catch {
    return []
  }
}

/**
 * 读取本机 MiniMax Code 的 access token
 * 多个命名空间/记录时取过期时间最晚的一条,相当于客户端当前在用的那次登录
 * @param {{dir?: string}} [options] dir 可指定数据目录(测试用)
 * @returns {{accessToken: string, region: string}}
 */
function readLocalMinimaxCredential(options = {}) {
  const root = options.dir || dataDir()
  const files = findAuthFiles(root)
  if (!files.length) {
    throw badRequest('未找到 MiniMax Code 登录数据,请先在本机客户端登录')
  }

  const candidates = []
  files.forEach(({ file, region }) => {
    readRecords(file).forEach((record) => {
      candidates.push({
        accessToken: record.accessToken,
        expiresAtMs: Number(record.expiresAtMs) || 0,
        generation: Number(record.generation) || 0,
        region: region === 'cn' ? 'cn' : 'en',
      })
    })
  })
  if (!candidates.length) {
    throw badRequest('MiniMax Code 登录数据里没有 access token,请重新登录客户端')
  }

  // 过期时间最晚的优先,其次看客户端自己记录的代次
  candidates.sort((a, b) => b.expiresAtMs - a.expiresAtMs || b.generation - a.generation)
  const best = candidates[0]
  if (best.expiresAtMs && best.expiresAtMs <= Date.now()) {
    throw badRequest('MiniMax Code 登录已过期,请打开客户端刷新登录后再试')
  }
  return { accessToken: best.accessToken, region: best.region }
}

module.exports = { readLocalMinimaxCredential }
