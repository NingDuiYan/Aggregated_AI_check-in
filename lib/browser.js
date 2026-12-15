#!/usr/bin/env node
/**
 * 浏览器实例管理:平台适配器与 WorkBuddy 扫码绑定共用
 * 优先复用本机 Chrome/Edge,避免缺 Playwright 内核时失败
 */
'use strict'

const { chromium } = require('playwright')

// 共享浏览器实例空闲多久后自动关闭,避免 Chromium 常驻占内存
const SHARED_BROWSER_IDLE_MS = 10 * 60 * 1000

/**
 * 启动无头浏览器,依次尝试本机 Chrome、Edge,最后回退到 Playwright 自带内核
 * @returns {Promise<import('playwright').Browser>}
 */
async function launchBrowser() {
  for (const channel of ['chrome', 'msedge', undefined]) {
    try {
      return await chromium.launch({ channel, headless: true })
    } catch {
      // 当前内核不可用,尝试下一个
    }
  }
  throw new Error('未找到可用的 Chrome/Edge 内核')
}

// 每次签到都冷启动一个 Chromium 要 1-2 秒,多账号时开销明显;
// 改为懒加载共享实例:首个浏览器型签到时拉起,空闲一段时间后自动关闭
let sharedBrowser = null
let sharedIdleTimer = null

/**
 * 获取共享浏览器实例(空闲超时自动关闭)
 * @returns {Promise<import('playwright').Browser>}
 */
async function getSharedBrowser() {
  if (!sharedBrowser || !sharedBrowser.isConnected()) {
    if (sharedBrowser) {
      await sharedBrowser.close().catch(() => {})
    }
    sharedBrowser = await launchBrowser()
  }
  clearTimeout(sharedIdleTimer)
  sharedIdleTimer = setTimeout(() => { closeSharedBrowser() }, SHARED_BROWSER_IDLE_MS)
  sharedIdleTimer.unref?.()
  return sharedBrowser
}

/**
 * 关闭共享浏览器实例(服务退出时调用)
 * @returns {Promise<void>}
 */
async function closeSharedBrowser() {
  clearTimeout(sharedIdleTimer)
  sharedIdleTimer = null
  const browser = sharedBrowser
  sharedBrowser = null
  if (browser) {
    await browser.close().catch(() => {})
  }
}

module.exports = { launchBrowser, getSharedBrowser, closeSharedBrowser }
