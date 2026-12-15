#!/usr/bin/env node
/**
 * 数据存储:账号列表、签到历史、调度状态与应用设置的 JSON 文件读写
 * 账号凭证明文保存在 data/ 下,仅限本机使用,已加入 .gitignore
 *
 * 写入统一走「临时文件 + rename」原子替换,进程中途被杀不会留下半截 JSON;
 * 所有读写均为同步操作,单线程下天然不会互相覆盖,无需加锁。
 */
'use strict'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

// 历史记录最多保留条数
const HISTORY_LIMIT = 200

/**
 * 获取数据目录:支持通过环境变量 DATA_DIR 覆盖(便于隔离测试/自定义存放位置)
 * @returns {string}
 */
function getDataDir() {
  return process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR)
    : path.join(__dirname, '..', 'data')
}

function dataFile(name) {
  return path.join(getDataDir(), name)
}

/** 确保数据目录存在 */
function ensureDataDir() {
  const dir = getDataDir()
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
}

/**
 * 读取 JSON 文件,不存在、内容损坏或类型不符时返回兜底值
 * @param {string} name 文件名
 * @param {*} fallback 兜底值
 * @param {(val: *) => boolean} [validate] 类型校验
 * @returns {*}
 */
function readJsonSafe(name, fallback, validate) {
  ensureDataDir()
  const file = dataFile(name)
  if (!fs.existsSync(file)) return fallback
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (validate && !validate(parsed)) return fallback
    return parsed
  } catch {
    // 一个坏文件不该拖垮整个服务,按兜底数据处理
    return fallback
  }
}

/**
 * 原子写入 JSON:先写临时文件再 rename,避免写入中途崩溃产生半截文件
 * @param {string} name 文件名
 * @param {*} data
 */
function writeJsonAtomic(name, data) {
  ensureDataDir()
  const file = dataFile(name)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * 读取全部账号
 * @returns {Array<{id: string, platform: string, name: string, credential: object, createdAt: string}>}
 */
function loadAccounts() {
  return readJsonSafe('accounts.json', [], Array.isArray)
}

/**
 * 按 id 查找单个账号
 * @param {string} id
 * @returns {object|null}
 */
function getAccount(id) {
  return loadAccounts().find((a) => a.id === id) || null
}

/**
 * 追加账号
 * @param {{platform: string, name: string, credential: object}} input
 * @returns {object} 新增的账号(含生成的 id)
 */
function addAccount(input) {
  const accounts = loadAccounts()
  const account = {
    id: crypto.randomUUID(),
    platform: input.platform,
    name: input.name || `${input.platform}-${new Date().toISOString().slice(0, 10)}`,
    credential: input.credential,
    createdAt: new Date().toISOString(),
  }
  accounts.push(account)
  writeJsonAtomic('accounts.json', accounts)
  return account
}

/**
 * 更新账号备注名或凭证(保留原 id 与 createdAt)
 * 更新凭证时若旧状态为失败,清除旧的失败标注,避免界面继续误报过期
 * @param {string} id 账号 ID
 * @param {{name?: string, credential?: object}} patch
 * @returns {object|null} 更新后的账号,不存在返回 null
 */
function updateAccount(id, patch) {
  const accounts = loadAccounts()
  const target = accounts.find((a) => a.id === id)
  if (!target) return null

  if (typeof patch.name === 'string' && patch.name.trim()) {
    target.name = patch.name.trim()
  }
  if (patch.credential && isPlainObject(patch.credential)) {
    target.credential = patch.credential
    if (target.lastCheckin && target.lastCheckin.ok === false) {
      delete target.lastCheckin
    }
  }
  target.updatedAt = new Date().toISOString()
  writeJsonAtomic('accounts.json', accounts)
  return target
}

/**
 * 记录账号最近一次签到结果(用于账号卡片上的失败标注)
 * @param {string} id 账号 ID
 * @param {{ok: boolean, already?: boolean, expired?: boolean, message: string}} result 签到结果
 */
function updateAccountResult(id, result) {
  const accounts = loadAccounts()
  const target = accounts.find((a) => a.id === id)
  if (!target) return
  target.lastCheckin = {
    ok: result.ok === true,
    already: result.already === true,
    expired: result.expired === true,
    message: result.message || '',
    time: new Date().toISOString(),
  }
  writeJsonAtomic('accounts.json', accounts)
}

/**
 * 按 id 删除账号
 * @param {string} id
 * @returns {boolean} 是否删除成功
 */
function removeAccount(id) {
  const accounts = loadAccounts()
  const next = accounts.filter((a) => a.id !== id)
  if (next.length === accounts.length) return false
  writeJsonAtomic('accounts.json', next)
  return true
}

/**
 * 追加签到历史(自动裁剪到 HISTORY_LIMIT)
 * @param {{accountId?: string, accountName: string, platform: string, ok: boolean, message: string}} entry
 */
function appendHistory(entry) {
  const list = readJsonSafe('history.json', [], Array.isArray)
  list.unshift({ ...entry, time: new Date().toISOString() })
  writeJsonAtomic('history.json', list.slice(0, HISTORY_LIMIT))
}

/**
 * 读取签到历史
 * @param {number} [limit=50] 返回条数
 * @returns {Array}
 */
function loadHistory(limit = 50) {
  return readJsonSafe('history.json', [], Array.isArray).slice(0, limit)
}

/**
 * 读取调度状态(最近自动签到日期、重试次数等)
 * @returns {object} 状态对象,无文件时返回空对象
 */
function loadState() {
  return readJsonSafe('state.json', {}, isPlainObject)
}

/**
 * 保存调度状态
 * @param {object} state
 */
function saveState(state) {
  writeJsonAtomic('state.json', state)
}

/**
 * 读取应用设置(通知渠道与调度配置等)
 * @returns {object} 无文件时返回空对象
 */
function loadSettings() {
  return readJsonSafe('settings.json', {}, isPlainObject)
}

/**
 * 保存应用设置
 * @param {object} settings
 */
function saveSettings(settings) {
  writeJsonAtomic('settings.json', settings)
}

module.exports = {
  getDataDir,
  loadAccounts,
  getAccount,
  addAccount,
  updateAccount,
  removeAccount,
  updateAccountResult,
  appendHistory,
  loadHistory,
  loadState,
  saveState,
  loadSettings,
  saveSettings,
}
