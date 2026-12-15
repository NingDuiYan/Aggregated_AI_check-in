#!/usr/bin/env node
/**
 * 签到分发:按账号平台调用对应适配器
 * 平台的具体实现见 lib/adapters/,入参为账号对象,返回统一结果结构
 */
'use strict'

const { getAdapter } = require('./adapters')

/**
 * 按平台分发签到
 * @param {{id: string, platform: string, name: string, credential: object}} account
 * @returns {Promise<{ok: boolean, expired: boolean, already?: boolean, message: string}>}
 */
async function doCheckin(account) {
  try {
    const adapter = getAdapter(account.platform)
    if (!adapter) {
      return { ok: false, expired: false, message: `未知平台:${account.platform}` }
    }
    return await adapter.checkin(account.credential)
  } catch (e) {
    return { ok: false, expired: false, message: `签到异常:${e.message}` }
  }
}

module.exports = { doCheckin }
