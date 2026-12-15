#!/usr/bin/env node
/**
 * 添加/更新账号弹层与扫码绑定流程
 * 依赖 app.js 中的 platforms / accountsCache 与 refresh(),脚本需在 app.js 之前加载
 */
'use strict'

let bindPollTimer = null
let bindSessionId = null
let currentPlatform = null
let editingAccountId = null

/**
 * 重置二维码展示区(prefix 区分新增弹层与编辑弹层)
 * @param {string} [prefix='qr']
 */
function resetQrBox(prefix = 'qr') {
  const img = document.getElementById(`${prefix}Img`)
  const placeholder = document.getElementById(`${prefix}Placeholder`)
  if (!img || !placeholder) return
  img.style.display = 'none'
  img.removeAttribute('src')
  placeholder.textContent = '二维码生成中...'
  placeholder.style.display = 'block'
}

/** 取消进行中的绑定会话(关闭弹窗时调用,避免后台继续扫码) */
function cancelBindSession() {
  if (!bindSessionId) return
  const id = bindSessionId
  bindSessionId = null
  fetch(`/api/bind/workbuddy/cancel/${id}`, { method: 'POST' }).catch(() => {})
}

function closeModal(id) {
  document.getElementById(id).classList.remove('show')
  if (id === 'addModal' || id === 'editModal') {
    clearInterval(bindPollTimer)
    cancelBindSession()
    editingAccountId = null
  }
}

/** 按适配器 credentialSchema 渲染凭证字段 */
function credentialFieldsHtml(adapter, prefix = 'cred') {
  return (adapter.credentialSchema || []).map((f) => `
    <div class="field">
      <label>${esc(f.label)}${f.required ? '' : '(可选)'}</label>
      <input id="${prefix}_${esc(f.key)}" placeholder="${esc(f.placeholder || '')}">
    </div>`).join('')
}

// ---------- 添加账号(schema 驱动) ----------

function openAddModal() {
  editingAccountId = null
  currentPlatform = null
  document.getElementById('accountName').value = ''
  const grid = document.getElementById('platformGrid')
  grid.innerHTML = platforms.length
    ? platforms.map((p) => `
      <button type="button" class="platform-option" onclick="choosePlatform('${esc(p.id)}')">
        <span class="p-name">${esc(p.name)}</span>
        <span class="p-desc">${esc(p.description)}</span>
      </button>`).join('')
    : '<div class="empty">平台列表加载失败,请刷新页面重试</div>'
  document.getElementById('addStep1').style.display = 'block'
  document.getElementById('addStep2').style.display = 'none'
  document.getElementById('bindArea').style.display = 'none'
  document.getElementById('platformForm').style.display = 'block'
  resetQrBox()
  document.getElementById('addModal').classList.add('show')
}

function choosePlatform(id) {
  currentPlatform = platforms.find((p) => p.id === id)
  if (!currentPlatform) return

  const parts = []
  if (currentPlatform.supportsLocalRead) {
    parts.push(`<button type="button" class="btn-primary" id="localReadBtn" style="width:100%" onclick="saveLocalAccount('${esc(currentPlatform.id)}')">从本机读取登录态</button>
      <details class="manual-token"><summary>读取失败?手动填写</summary>
        ${credentialFieldsHtml(currentPlatform, 'cred')}
        <div class="modal-actions"><button type="button" class="btn-primary" onclick="saveAccount(this)">保存</button></div>
      </details>`)
  } else if (currentPlatform.bindSupported) {
    parts.push(`<button type="button" class="btn-primary" id="wbStartBtn" style="width:100%" onclick="startWbBind()">扫码绑定(推荐)</button>
      <details class="manual-token"><summary>已有 cookie?手动填写</summary>
        ${credentialFieldsHtml(currentPlatform, 'cred')}
        <div class="modal-actions"><button type="button" class="btn-primary" onclick="saveAccount(this)">保存</button></div>
      </details>`)
  } else {
    parts.push(`${credentialFieldsHtml(currentPlatform, 'cred')}
      <div class="modal-actions"><button type="button" class="btn-primary" onclick="saveAccount(this)">保存</button></div>`)
  }
  document.getElementById('platformForm').innerHTML = parts.join('')
  document.getElementById('addStep1').style.display = 'none'
  document.getElementById('addStep2').style.display = 'block'
}

function backToPlatformList() {
  clearInterval(bindPollTimer)
  cancelBindSession()
  document.getElementById('addStep2').style.display = 'none'
  document.getElementById('bindArea').style.display = 'none'
  document.getElementById('platformForm').style.display = 'block'
  resetQrBox()
  document.getElementById('addStep1').style.display = 'block'
}

/** 收集 schema 表单并保存账号 */
async function saveAccount(btn) {
  if (!currentPlatform) return
  const credential = {}
  let hasValue = false
  for (const f of currentPlatform.credentialSchema || []) {
    const input = document.getElementById(`cred_${f.key}`)
    credential[f.key] = input ? input.value.trim() : ''
    if (credential[f.key]) hasValue = true
  }
  if (!hasValue) return toast('请至少填写一项凭证', true)
  if (btn) { btn.disabled = true; btn.textContent = '保存中...' }
  try {
    const r = await api('/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platform: currentPlatform.id,
        name: document.getElementById('accountName').value.trim(),
        credential,
      }),
    })
    closeModal('addModal')
    toast(r.existing ? `账号「${r.name}」已存在` : `已添加「${r.name}」`)
    refresh()
  } catch (e) {
    toast(`保存失败:${e.message}`, true)
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '保存' }
  }
}

// ---------- 更新已有账号(改名 / 刷新凭证 / 重新扫码) ----------

function openEditModal(id) {
  const account = accountsCache.find((a) => a.id === id)
  const adapter = platforms.find((p) => p.id === account?.platform)
  if (!account || !adapter) return toast('无法加载该账号所属平台信息', true)

  editingAccountId = account.id
  document.getElementById('editAccountId').value = account.id
  document.getElementById('editAccountName').value = account.name

  const parts = []
  if (adapter.supportsLocalRead) {
    parts.push(`<button type="button" class="btn-primary" id="editLocalRefreshBtn" style="width:100%" onclick="refreshLocalAccount()">从本机刷新登录态</button>`)
  } else if (adapter.bindSupported) {
    parts.push(`<button type="button" class="btn-primary" id="editWbRebindBtn" style="width:100%" onclick="startWbRebind()">重新扫码更新 Cookie</button>`)
  }

  parts.push(`<div style="margin-top:14px">
    ${credentialFieldsHtml(adapter, 'editCred')}
    <div class="hint" style="margin-top:6px">若只修改备注名,下方凭证留空即可;填写凭证将覆盖原凭证。</div>
  </div>`)

  const body = document.getElementById('editFormBody')
  body.style.display = 'block'
  body.innerHTML = parts.join('')
  document.getElementById('editBindArea').style.display = 'none'
  document.getElementById('editFooter').style.display = 'flex'
  resetQrBox('editQr')
  document.getElementById('editModal').classList.add('show')
}

async function submitEditAccount(btn) {
  const id = document.getElementById('editAccountId').value
  const name = document.getElementById('editAccountName').value.trim()
  const account = accountsCache.find((a) => a.id === id)
  const adapter = platforms.find((p) => p.id === account?.platform)
  if (!account || !adapter) return

  const payload = {}
  if (name && name !== account.name) payload.name = name

  const cred = {}
  let hasCredInput = false
  for (const f of adapter.credentialSchema || []) {
    const input = document.getElementById(`editCred_${f.key}`)
    const val = input ? input.value.trim() : ''
    cred[f.key] = val
    if (val) hasCredInput = true
  }
  if (hasCredInput) payload.credential = cred

  if (!Object.keys(payload).length) {
    return toast('未做任何修改', true)
  }

  if (btn) { btn.disabled = true; btn.textContent = '保存中...' }
  try {
    const r = await api(`/api/accounts/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    closeModal('editModal')
    toast(`账号「${r.name}」已更新`)
    refresh()
  } catch (e) {
    toast(`更新失败:${e.message}`, true)
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '保存修改' }
  }
}

/** 从本机客户端刷新已有账号的登录态 */
async function refreshLocalAccount() {
  const id = document.getElementById('editAccountId').value
  const btn = document.getElementById('editLocalRefreshBtn')
  if (btn) { btn.disabled = true; btn.textContent = '读取中...' }
  try {
    const r = await api(`/api/accounts/${id}/refresh-local`, { method: 'POST' })
    closeModal('editModal')
    toast(`已从本机刷新「${r.name}」的登录态`)
    refresh()
  } catch (e) {
    toast(`刷新失败:${e.message}`, true)
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '从本机刷新登录态' }
  }
}

async function startWbRebind() {
  const id = document.getElementById('editAccountId').value
  const btn = document.getElementById('editWbRebindBtn')
  if (btn) btn.disabled = true
  try {
    const { sessionId } = await api('/api/bind/workbuddy/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: id }),
    })
    bindSessionId = sessionId
    document.getElementById('editFormBody').style.display = 'none'
    document.getElementById('editFooter').style.display = 'none'
    document.getElementById('editBindArea').style.display = 'block'
    pollBindStatus('edit')
  } catch (e) {
    toast(`发起扫码失败:${e.message}`, true)
  } finally {
    if (btn) btn.disabled = false
  }
}

function cancelEditBind() {
  clearInterval(bindPollTimer)
  cancelBindSession()
  document.getElementById('editBindArea').style.display = 'none'
  document.getElementById('editFormBody').style.display = 'block'
  document.getElementById('editFooter').style.display = 'flex'
  resetQrBox('editQr')
}

// ---------- 扫码流程(新增 & 重绑共用) ----------

/** 从本机客户端读取登录态并添加账号(平台是否支持由 supportsLocalRead 决定) */
async function saveLocalAccount(platform) {
  const btn = document.getElementById('localReadBtn')
  if (btn) { btn.disabled = true; btn.textContent = '读取中...' }
  try {
    const r = await api(`/api/accounts/${platform}/local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: document.getElementById('accountName').value.trim() }),
    })
    closeModal('addModal')
    toast(r.existing ? `账号「${r.name}」已存在` : `已添加「${r.name}」`)
    refresh()
  } catch (e) {
    toast(`读取失败:${e.message}`, true)
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '从本机读取登录态' }
  }
}

async function startWbBind() {
  const name = document.getElementById('accountName').value.trim()
  const btn = document.getElementById('wbStartBtn')
  btn.disabled = true
  try {
    const { sessionId } = await api('/api/bind/workbuddy/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    bindSessionId = sessionId
    document.getElementById('platformForm').style.display = 'none'
    document.getElementById('bindArea').style.display = 'block'
    pollBindStatus('add')
  } catch (e) {
    toast(`发起绑定失败:${e.message}`, true)
  } finally {
    btn.disabled = false
  }
}

/** 轮询绑定进度:mode 区分新增('add')与重绑('edit') */
function pollBindStatus(mode) {
  clearInterval(bindPollTimer)
  const suffix = mode === 'edit' ? 'editQr' : 'qr'
  const imgEl = document.getElementById(`${suffix}Img`)
  const placeholderEl = document.getElementById(`${suffix}Placeholder`)
  const statusEl = document.getElementById(`${suffix}Status`)

  bindPollTimer = setInterval(async () => {
    try {
      const s = await api(`/api/bind/workbuddy/status/${bindSessionId}`)
      if (s.qrImage) {
        // 后端可能返回官方 JPEG 原图,按实际 MIME 渲染
        imgEl.src = `data:${s.qrMime || 'image/png'};base64,${s.qrImage}`
        imgEl.style.display = 'block'
        placeholderEl.style.display = 'none'
      }

      if (s.status === 'success') {
        clearInterval(bindPollTimer)
        // 已成功,清掉会话标记,避免关闭弹窗时再发取消请求
        bindSessionId = null
        statusEl.textContent = s.updated
          ? `更新成功!账号「${s.accountName}」Cookie 已刷新`
          : `绑定成功!账号「${s.accountName}」已保存`
        statusEl.className = 'qr-status success'
        refresh()
        setTimeout(() => {
          closeModal(mode === 'edit' ? 'editModal' : 'addModal')
          statusEl.className = 'qr-status'
        }, 1500)
      } else if (s.status === 'timeout' || s.status === 'failed' || s.status === 'cancelled') {
        clearInterval(bindPollTimer)
        bindSessionId = null
        statusEl.textContent = s.error || '绑定失败,请重试'
        statusEl.className = 'qr-status error'
        imgEl.style.display = 'none'
        imgEl.removeAttribute('src')
        placeholderEl.textContent = '二维码已失效,请重新发起绑定'
        placeholderEl.style.display = 'block'
      }
    } catch (e) {
      clearInterval(bindPollTimer)
      statusEl.textContent = `查询进度失败:${e.message}`
      statusEl.className = 'qr-status error'
    }
  }, 2000)
}
