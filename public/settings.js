#!/usr/bin/env node
/**
 * 系统设置:定时调度与通知推送
 * 依赖 app.js 中的 api / toast,脚本需在 app.js 之前加载
 */
'use strict'

let notifySettings = { onlyFail: false, channels: [] }

async function loadSettings() {
  try {
    const data = await api('/api/settings')
    notifySettings = data
    renderScheduleSettings(data.schedule)
    renderSettings(data)
  } catch {
    // 设置加载失败不阻塞页面
  }
}

function renderScheduleSettings(schedule) {
  if (!schedule) return
  document.getElementById('schedEnabled').checked = schedule.enabled !== false
  document.getElementById('schedHour').value = schedule.hour ?? 8
  document.getElementById('schedMinute').value = schedule.minute ?? 30
  document.getElementById('schedRetry').value = schedule.retryIntervalMinutes ?? 30
  document.getElementById('schedMax').value = schedule.maxAttempts ?? 3
  syncScheduleCardState()
}

function syncScheduleCardState() {
  const enabled = document.getElementById('schedEnabled').checked
  document.getElementById('scheduleCard').classList.toggle('schedule-disabled', !enabled)
}

async function saveScheduleSettings(btn) {
  const payload = {
    enabled: document.getElementById('schedEnabled').checked,
    hour: Number(document.getElementById('schedHour').value),
    minute: Number(document.getElementById('schedMinute').value),
    retryIntervalMinutes: Number(document.getElementById('schedRetry').value),
    maxAttempts: Number(document.getElementById('schedMax').value),
  }
  if (btn) { btn.disabled = true; btn.textContent = '保存中...' }
  try {
    await api('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schedule: payload }),
    })
    toast(payload.enabled ? '调度设置已保存并立即生效' : '已暂停自动调度')
    loadNextRun()
  } catch (e) {
    toast(`保存失败:${e.message}`, true)
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '保存调度设置' }
  }
}

function renderSettings(data) {
  document.getElementById('onlyFail').checked = data.onlyFail === true
  document.getElementById('notifyChannels').innerHTML = (data.channels || []).map((ch) => `
    <div class="notify-channel">
      <div class="channel-name">${esc(ch.label)}</div>
      ${ch.fields.map((f) => `
        <div class="field">
          <label>${esc(f.label)}${f.configured ? '(已配置)' : ''}</label>
          <input id="nf_${esc(ch.id)}_${esc(f.key)}" placeholder="${f.secret && f.configured ? '已配置,留空保持不变' : ''}" ${f.secret ? 'type="password"' : ''}>
        </div>`).join('')}
    </div>`).join('')
}

async function saveSettings() {
  const channels = {}
  for (const ch of notifySettings.channels || []) {
    const entry = {}
    for (const f of ch.fields) {
      const input = document.getElementById(`nf_${ch.id}_${f.key}`)
      entry[f.key] = input ? input.value.trim() : ''
    }
    channels[ch.id] = entry
  }
  try {
    await api('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ onlyFail: document.getElementById('onlyFail').checked, channels }),
    })
    toast('通知设置已保存')
    loadSettings()
  } catch (e) {
    toast(`保存失败:${e.message}`, true)
  }
}

/** 发送测试通知(使用已保存的配置) */
async function testNotify() {
  try {
    const r = await api('/api/notify/test', { method: 'POST' })
    if (!r.ok) return toast(r.error || '发送失败', true)
    const lines = (r.results || []).map((x) => `${x.label}:${x.ok ? '已发送' : `失败 ${x.error}`}`)
    toast(`测试通知:${lines.join(';')}`, (r.results || []).some((x) => !x.ok))
  } catch (e) {
    toast(e.message, true)
  }
}
