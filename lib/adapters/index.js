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
 *   readLocalCredential 可选,()=>credential(同步或 Promise 均可),本机读取实现;
 *                    提供后即可用通用路由 /api/accounts/:platform/local 一键添加/刷新
 *   bindSupported    可选,支持扫码绑定
 *   dedupeKey        可选,(credential)=>string,相同 key 视为同一账号,防止重复添加
 *   dayStart         可选,(now)=>number,平台「当天」轮次起点;轮次跨自然日的平台
 *                    (如 Qoder 每天 10:00 换轮)必须提供,否则调度会按自然日误判已签状态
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
    supportsLocalRead: a.supportsLocalRead === true || typeof a.readLocalCredential === 'function',
    bindSupported: a.bindSupported === true,
  }))
}

// 注册内置平台(仅 AI 编程/编辑器类,不接模型社区与聊天工具)
register(require('./trae'))
register(require('./workbuddy'))
register(require('./qoder'))
register(require('./zcode'))
register(require('./minimax'))

module.exports = { register, getAdapter, listAdapters }
