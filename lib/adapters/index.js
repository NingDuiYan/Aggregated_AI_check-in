#!/usr/bin/env node
/**
 * 平台适配器注册表
 *
 * 适配器接口约定:
 *   id               平台唯一标识(存入账号的 platform 字段)
 *   name             展示名
 *   description      平台说明(前端平台选择卡片)
 *   credentialSchema 凭证字段描述 [{key,label,required,placeholder}],前端据此自动渲染表单
 *   supportsLocalRead 可选,支持从本机读取登录态(如 Trae 桌面端)
 *   bindSupported    可选,支持扫码绑定
 *   dedupeKey        可选,(credential)=>string,相同 key 视为同一账号,防止重复添加
 *   checkin(credential) -> {ok, expired, already?, message}
 *
 * 新增平台:在本目录新建适配器文件并 require 注册即可,前端零改动
 */
'use strict'

/** @type {Map<string, object>} */
const registry = new Map()

/**
 * 注册适配器
 * @param {object} adapter
 */
function register(adapter) {
  if (!adapter || !adapter.id || typeof adapter.checkin !== 'function') {
    throw new Error('无效的适配器:缺少 id 或 checkin')
  }
  registry.set(adapter.id, adapter)
}

/**
 * 按平台 ID 获取适配器
 * @param {string} id
 * @returns {object|null}
 */
function getAdapter(id) {
  return registry.get(id) || null
}

/**
 * 平台列表(仅输出前端需要的元信息,不含 checkin 实现与凭证)
 * @returns {Array<{id: string, name: string, description: string, credentialSchema: Array, supportsLocalRead: boolean, bindSupported: boolean}>}
 */
function listAdapters() {
  return [...registry.values()].map((a) => ({
    id: a.id,
    name: a.name,
    description: a.description || '',
    credentialSchema: (a.credentialSchema || []).map((f) => ({ ...f })),
    supportsLocalRead: a.supportsLocalRead === true,
    bindSupported: a.bindSupported === true,
  }))
}

// 注册内置平台
register(require('./trae'))
register(require('./workbuddy'))
register(require('./modelscope'))
register(require('./astudio'))
register(require('./custom'))

module.exports = { register, getAdapter, listAdapters }
