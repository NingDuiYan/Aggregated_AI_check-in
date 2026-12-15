#!/usr/bin/env node
/**
 * TraeWork / Trae CN 每日签到 - 登录态提取脚本(本机运行)
 *
 * 功能:从 Trae 桌面端 storage.json 中读取并解密 iCubeAuthInfo://icube.cloudide
 *      字段,提取 accessToken 与 deviceId,输出到 stdout 供本机签到服务读取。
 *
 * 加密算法:AES-128-CBC + SHA-512 密钥派生 + SHA-512 完整性校验(与 Trae 客户端同源)
 *
 * 运行:node decrypt-token.js
 * 输出:
 *   TOKEN:<accessToken>        -> 由 server.js 保存为账号凭证
 *   DEVICE_ID:<deviceId>       -> 随 token 一并保存
 *
 * 安全提示:token 等同账号凭证,切勿提交到仓库、切勿粘贴分享。
 */
'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

// ============================================================
// 加密常量(与 Trae 客户端同源,逐字保留)
// ============================================================
const SALT_A = Uint8Array.from([
  82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251,
  124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203,
  84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78,
  8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37,
])

const SALT_B = Uint8Array.from([
  31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95,
  96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239,
  160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97,
  23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125,
])

const HEADER_AES = Buffer.from([116, 99, 5, 16, 0, 0])
const HEADER_AES_PRIVATE = Buffer.from([18, 57, 32, 32, 2, 3])

const AUTH_STORAGE_KEY = 'iCubeAuthInfo://icube.cloudide'
const DC_KEY_PREFIX = 'iCubeAuthInfo://icube-dc:'

/** 两个盐逐字节异或,得到实际派生盐 */
function xorSalt(a, b) {
  return Buffer.from(a.map((v, i) => v ^ (b[i] ?? 0)))
}

/** 根据 6 字节头部判断加密类型 */
function encryptionType(header) {
  if (header.equals(HEADER_AES)) return 'aes'
  if (header.equals(HEADER_AES_PRIVATE)) return 'aes-private'
  return null
}

/**
 * 解密 Trae 存储字段
 * @param {string} encoded - base64 编码的密文
 * @returns {string} 解密后的明文 JSON 字符串
 */
function decryptTraeStorageValue(encoded) {
  const buffer = Buffer.from(encoded, 'base64')
  if (buffer.length <= 102) {
    throw new Error('密文太短(<= 102 字节)')
  }

  const type = encryptionType(buffer.subarray(0, 6))
  if (!type) {
    throw new Error('不支持的加密头部格式')
  }

  // 密文结构:6 字节头部 + 32 字节随机数 + 密文
  const random = buffer.subarray(6, 38)
  const encrypted = buffer.subarray(38)

  // 密钥派生:SHA-512(SHA-512(random) + salt),前 16 字节为 key,后 16 字节为 IV
  const salt = xorSalt(SALT_A, SALT_B)
  const first = crypto.createHash('sha512').update(random).digest()
  const derived = crypto.createHash('sha512')
    .update(Buffer.concat([first, salt]))
    .digest()

  const key = derived.subarray(0, 16)
  const iv = derived.subarray(16, 32)

  const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv)
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()])

  if (decrypted.length < 64) {
    throw new Error('明文太短(< 64 字节),完整性校验失败')
  }

  // 前 64 字节为明文的 SHA-512 哈希,用于完整性校验
  const expectedHash = decrypted.subarray(0, 64)
  const plaintext = decrypted.subarray(64)
  const actualHash = crypto.createHash('sha512').update(plaintext).digest()

  if (!expectedHash.equals(actualHash)) {
    throw new Error('完整性校验失败(SHA-512 不匹配)')
  }

  return plaintext.toString('utf8')
}

/**
 * 枚举各平台 Trae 桌面端的 storage.json 候选路径
 * 应用名按优先级:SOLO 优先于 IDE,CN 优先于国际版
 * @returns {{appName: string, storagePath: string, machineIdPath: string}[]}
 */
function storageCandidates() {
  const home = os.homedir()
  const appData = process.env.APPDATA || ''
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config')

  const appNames = ['TRAE SOLO CN', 'Trae CN', 'TRAE SOLO', 'Trae']
  const roots = appNames.map((name) => {
    if (process.platform === 'darwin') {
      return path.join(home, 'Library', 'Application Support', name)
    }
    if (process.platform === 'win32') {
      return path.join(appData, name)
    }
    return path.join(xdg, name)
  })

  return roots.map((root, i) => ({
    appName: appNames[i],
    storagePath: path.join(root, 'User', 'globalStorage', 'storage.json'),
    machineIdPath: path.join(root, 'machineid'),
  }))
}

/**
 * 提取设备 ID,多级回退:icube-dc -> telemetry.devDeviceId -> SHA-256(machineId)
 * @param {object} storage - storage.json 解析结果
 * @param {string} machineIdFile - machineid 文件路径
 * @returns {string} 设备 ID
 */
function extractDeviceId(storage, machineIdFile) {
  const dcKey = Object.keys(storage).find((k) => k.startsWith(DC_KEY_PREFIX))
  if (dcKey) {
    return dcKey.slice(DC_KEY_PREFIX.length)
  }

  if (storage['telemetry.devDeviceId']) {
    return storage['telemetry.devDeviceId']
  }

  const machineId = storage['telemetry.machineId']
    || (fs.existsSync(machineIdFile) ? fs.readFileSync(machineIdFile, 'utf8').trim() : '')

  if (machineId) {
    return crypto.createHash('sha256').update(machineId).digest('hex').slice(0, 32)
  }

  return ''
}

function main() {
  // 支持通过环境变量手动指定 storage.json 路径
  const manualPath = process.env.TRAE_CHECKIN_STORAGE
  const candidates = manualPath
    ? [{
        appName: 'custom',
        storagePath: manualPath,
        machineIdPath: path.join(path.dirname(manualPath), '..', '..', 'machineid'),
      }]
    : storageCandidates()

  let lastError = '未找到 storage.json'

  // 多个客户端可能同时存在登录态,按文件修改时间从新到旧尝试,
  // 避免读到长期未启动、token 已过期的旧客户端
  const existing = candidates
    .filter((cand) => fs.existsSync(cand.storagePath))
    .sort((a, b) => fs.statSync(b.storagePath).mtimeMs - fs.statSync(a.storagePath).mtimeMs)

  if (!existing.length) {
    process.stderr.write(`[FAIL] 提取失败:${lastError}\n`)
    process.stderr.write('请确认已在本机安装并登录 TraeWork / Trae CN 桌面端\n')
    process.exitCode = 1
    return
  }

  for (const cand of existing) {
    try {
      const storage = JSON.parse(fs.readFileSync(cand.storagePath, 'utf8'))
      const encrypted = storage[AUTH_STORAGE_KEY]

      if (!encrypted || typeof encrypted !== 'string') {
        lastError = `storage.json 中缺少 ${AUTH_STORAGE_KEY} 字段(未登录?)`
        continue
      }

      // 旧版本可能直接存明文 JSON
      const plaintext = encrypted.startsWith('{')
        ? encrypted
        : decryptTraeStorageValue(encrypted)

      const auth = JSON.parse(plaintext)
      const token = auth.token || auth.accessToken

      if (!token) {
        lastError = '解密后未找到 token 字段'
        continue
      }

      const deviceId = extractDeviceId(storage, cand.machineIdPath)

      process.stdout.write(`TOKEN:${token}\n`)
      process.stdout.write(`DEVICE_ID:${deviceId}\n`)
      process.stderr.write(`[OK] 来自应用:${cand.appName},已提取登录态(切勿分享或提交仓库)\n`)
      return
    } catch (e) {
      lastError = e.message
    }
  }

  process.stderr.write(`[FAIL] 提取失败:${lastError}\n`)
  process.stderr.write('请确认已在本机安装并登录 TraeWork / Trae CN 桌面端\n')
  process.exitCode = 1
}

main()
