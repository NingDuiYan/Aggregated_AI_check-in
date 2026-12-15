#!/usr/bin/env node
/**
 * 本机 Trae 桌面端登录态读取
 * 实际解密由 scripts/decrypt-token.js 完成,这里只负责调用与输出解析
 */
'use strict'

const path = require('path')
const { execFile } = require('node:child_process')

/**
 * 调用 scripts/decrypt-token.js 读取本机 Trae 登录态
 * @returns {Promise<{token: string, deviceId: string}>}
 */
function readLocalTraeCredential() {
  const script = path.join(__dirname, '..', '..', 'scripts', 'decrypt-token.js')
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

module.exports = { readLocalTraeCredential }
