#!/usr/bin/env node
/**
 * 页面主逻辑:公共工具、账号列表、签到历史与手动签到
 * 弹层/扫码见 bind.js,系统设置见 settings.js
 */
'use strict'

let toastTimer = null
let platforms = []
let accountsCache = []

// 平台标签配色:内置平台固定,新平台按 id 哈希分配中性色板
const TAG_CLASS = { trae: 'tag-trae', workbuddy: 'tag-wb' }
const TAG_FALLBACK = ['tag-neutral-1', 'tag-neutral-2', 'tag-neutral-3']

/**
 * 按平台 id 选择标签样式,避免新增平台时复用别的平台配色
 * @param {string} id
 * @returns {string}
 */
function tagClassFor(id) {
  if (TAG_CLASS[id]) return TAG_CLASS[id]
  let hash = 0
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) % TAG_FALLBACK.length
  return TAG_FALLBACK[hash]
}

/** 平台展示名与标签样式(平台列表加载后启用,未加载时回退内置映射) */
function platformMeta(id) {
  const p = platforms.find((x) => x.id === id)
  const name = p ? p.name : (id === 'trae' ? 'Trae' : id === 'workbuddy' ? 'WorkBuddy' : id)
  return { name, tagClass: tagClassFor(id) }
}

/** HTML 转义,防注入(含引号,可用于单/双引号属性) */
function esc(str) {
  const div = document.createElement('div')
  div.textContent = String(str ?? '')
  return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

/** 显示 toast 提示(清除前一次定时器,防止连续提示被提前隐藏) */
function toast(msg, isError) {
  const el = document.getElementById('toast')
  el.textContent = msg
  el.style.display = 'block'
  el.classList.toggle('is-error', Boolean(isError))
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { el.style.display = 'none' }, 3500)
}

async function api(path, options) {
  const res = await fetch(path, options)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

/** 刷新账号列表 */
async function loadAccounts() {
  const list = document.getElementById('accountList')
  try {
    const data = await api('/api/accounts')
    accountsCache = data
    if (!data.length) {
      list.innerHTML = '<div class="empty">还没有账号,点上方「添加账号」</div>'
      return
    }
    list.innerHTML = data.map((a) => {
      const pm = platformMeta(a.platform)
      const badge = a.lastCheckin && !a.lastCheckin.ok
        ? `<span class="fail-badge" title="${esc(a.lastCheckin.message)}">${a.lastCheckin.expired ? '凭证过期' : '签到失败'}</span>`
        : ''
      return `
      <div class="card account-card">
        <div class="account-row">
          <span class="platform-tag ${pm.tagClass}">${esc(pm.name)}</span>
          <div class="account-info">
            <div class="account-name-row">
              <span class="account-name">${esc(a.name)}</span>
              ${badge}
            </div>
            <div class="account-cred">${esc(a.credentialMasked)}</div>
          </div>
          <div class="card-actions">
            <button class="btn-ghost" onclick="checkinOne(this, '${esc(a.id)}')">立即签到</button>
            <button class="btn-ghost" onclick="openEditModal('${esc(a.id)}')">更新凭证</button>
            <button class="btn-danger" onclick="removeAccount('${esc(a.id)}')">删除</button>
          </div>
        </div>
      </div>`
    }).join('')
  } catch (e) {
    list.innerHTML = `<div class="empty">加载失败:${esc(e.message)}</div>`
  }
}

/** 刷新签到历史 */
async function loadHistory() {
  const el = document.getElementById('historyList')
  try {
    const items = await api('/api/history')
    if (!items.length) {
      el.innerHTML = '<div class="empty">暂无记录</div>'
      return
    }
    el.innerHTML = items.map((h) => {
      const t = new Date(h.time).toLocaleString('zh-CN', { hour12: false })
      const mark = h.already
        ? '<span class="h-skip">已签到</span>'
        : h.ok
          ? '<span class="h-ok">成功</span>'
          : '<span class="h-fail">失败</span>'
      return `<div class="history-item"><span class="h-time">${esc(t)}</span>${mark}<span class="h-msg">${esc(platformMeta(h.platform).name)} / ${esc(h.accountName)} - ${esc(h.message)}</span></div>`
    }).join('')
  } catch (e) {
    el.innerHTML = `<div class="empty">加载失败:${esc(e.message)}</div>`
  }
}

/**
 * 展示下次自动签到时间并同步页头调度说明
 */
async function loadNextRun() {
  const el = document.getElementById('nextRun')
  const metaEl = document.getElementById('mastheadMeta')
  const subEl = document.getElementById('mastheadSub')
  try {
    const s = await api('/api/status')
    if (s.enabled === false) {
      el.textContent = '自动调度已暂停'
      el.classList.remove('is-pending')
      if (metaEl) {
        metaEl.innerHTML = '<span class="meta-dot"></span>自动调度已暂停'
        metaEl.classList.add('is-paused')
      }
      if (subEl) subEl.textContent = '多平台账号自动签到聚合(当前自动调度已暂停,可随时手动签到或在下方恢复)'
      return
    }

    const timeLabel = s.scheduleTime || '08:30'
    if (metaEl) {
      metaEl.innerHTML = `<span class="meta-dot"></span>${esc(timeLabel)} 自动执行`
      metaEl.classList.remove('is-paused')
    }
    if (subEl) {
      subEl.textContent = `多平台账号自动签到聚合,每天 ${timeLabel} 自动执行,服务启动后会自动补签当天(保持本服务运行)`
    }

    if (s.pending) {
      el.textContent = '即将自动补签'
      el.classList.add('is-pending')
      return
    }
    const t = new Date(s.nextRunAt)
    const pad = (n) => String(n).padStart(2, '0')
    el.textContent = `下次自动签到 ${pad(t.getMonth() + 1)}/${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`
    el.classList.remove('is-pending')
  } catch {
    el.textContent = '下次自动签到 --'
  }
}

async function loadPlatforms() {
  try {
    platforms = await api('/api/platforms')
  } catch {
    platforms = []
  }
}

// ---------- 签到统计 ----------

let statsDays = 7

/**
 * 生成统计卡片 HTML:概览 + 每日趋势 + 平台拆分
 * @param {object} s - /api/stats 响应
 * @returns {string}
 */
function statsHtml(s) {
  if (!s.totals.total) {
    return `<div class="empty">近 ${s.days} 天还没有签到记录</div>`
  }

  const kpis = `<div class="stats-kpis">
    <div class="stats-kpi"><span class="kpi-value">${s.totals.successRate}%</span><span class="kpi-label">成功率</span></div>
    <div class="stats-kpi"><span class="kpi-value">${s.totals.ok}</span><span class="kpi-label">成功次数</span></div>
    <div class="stats-kpi"><span class="kpi-value fail">${s.totals.fail}</span><span class="kpi-label">失败次数</span></div>
    <div class="stats-kpi"><span class="kpi-value">${s.totals.total}</span><span class="kpi-label">总次数</span></div>
  </div>`

  // 柱高按当天总次数占最大值的比例,绿色部分表示成功占比
  const maxTotal = Math.max(1, ...s.daily.map((d) => d.total))
  const bars = s.daily.map((d, i) => {
    const totalHeight = Math.round((d.total / maxTotal) * 100)
    const okHeight = d.total ? Math.round((d.ok / d.total) * 100) : 0
    const showLabel = s.days <= 7 || i % 5 === 0 || i === s.daily.length - 1
    const bar = d.total
      ? `<div class="stats-bar" style="height:${totalHeight}%"><div class="stats-bar-ok" style="height:${okHeight}%"></div></div>`
      : ''
    return `<div class="stats-day" title="${esc(d.date)} 成功 ${d.ok} / 失败 ${d.fail}">
      <div class="stats-bar-slot">${bar}</div>
      <span class="stats-day-label">${showLabel ? esc(d.date.slice(5)) : ''}</span>
    </div>`
  }).join('')

  const rows = s.byPlatform.map((p) => `<tr>
    <td><span class="platform-tag ${tagClassFor(p.platform)}">${esc(p.name)}</span></td>
    <td>${p.total}</td>
    <td class="ok">${p.ok}</td>
    <td class="fail">${p.fail}</td>
    <td>${p.successRate}%</td>
  </tr>`).join('')

  return `${kpis}
    <div class="stats-bars">${bars}</div>
    <table class="stats-table">
      <thead><tr><th>平台</th><th>次数</th><th>成功</th><th>失败</th><th>成功率</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`
}

/** 加载并渲染签到统计 */
async function loadStats() {
  const el = document.getElementById('statsCard')
  if (!el) return
  try {
    el.innerHTML = statsHtml(await api(`/api/stats?days=${statsDays}`))
    document.getElementById('statsBtn7')?.classList.toggle('is-active', statsDays === 7)
    document.getElementById('statsBtn30')?.classList.toggle('is-active', statsDays === 30)
  } catch (e) {
    el.innerHTML = `<div class="empty">加载失败:${esc(e.message)}</div>`
  }
}

/**
 * 切换统计窗口
 * @param {number} days
 */
function switchStatsDays(days) {
  if (statsDays === days) return
  statsDays = days
  loadStats()
}

async function refresh() {
  await loadPlatforms()
  loadAccounts()
  loadStats()
  loadHistory()
  loadNextRun()
  loadSettings()
}

// ---------- 签到与删除操作 ----------

async function checkinOne(btn, id) {
  btn.disabled = true
  btn.textContent = '签到中...'
  try {
    const r = await api(`/api/accounts/${id}/checkin`, { method: 'POST' })
    toast(r.ok ? r.message : `签到失败:${r.message}`, !r.ok)
    loadAccounts()
    loadStats()
    loadHistory()
  } catch (e) {
    toast(e.message, true)
  } finally {
    btn.disabled = false
    btn.textContent = '立即签到'
  }
}

async function checkinAll() {
  const btn = document.getElementById('btnCheckinAll')
  btn.disabled = true
  btn.textContent = '签到中...'
  try {
    const results = await api('/api/checkin/all', { method: 'POST' })
    const okCount = results.filter((r) => r.ok).length
    const alreadyCount = results.filter((r) => r.already).length
    const newCount = okCount - alreadyCount
    toast(`全部签到完成:本次签到 ${newCount} 个,已签到 ${alreadyCount} 个,失败 ${results.length - okCount} 个`)
    refresh()
  } catch (e) {
    toast(e.message, true)
  } finally {
    btn.disabled = false
    btn.textContent = '全部签到'
  }
}

async function removeAccount(id) {
  if (!confirm('确定删除该账号?')) return
  try {
    await api(`/api/accounts/${id}`, { method: 'DELETE' })
    toast('已删除')
    refresh()
  } catch (e) {
    toast(e.message, true)
  }
}

refresh()
// 定时刷新账号状态与历史,自动签到结束后卡片徽标无需手动刷新页面
setInterval(() => {
  if (document.hidden) return
  loadAccounts()
  loadStats()
  loadHistory()
  loadNextRun()
}, 60 * 1000)
