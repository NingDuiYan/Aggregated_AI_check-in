# 注册 Windows 计划任务:登录后自动隐藏启动签到服务,异常退出自动重启
#
# 用法(PowerShell):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/service/install.ps1 -Port 3000
# 卸载:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/service/uninstall.ps1
param(
  [int]$Port = 3000,
  [string]$TaskName = 'AutoCheckinServer'
)

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$vbsPath = Join-Path $scriptDir 'start-hidden.vbs'
# scripts/service -> 项目根
$projectRoot = Split-Path -Parent (Split-Path -Parent $scriptDir)

if (-not (Test-Path $vbsPath)) {
  throw "未找到启动脚本:$vbsPath"
}

# 日志目录必须存在,否则 VBS 里的重定向会失败
$logsDir = Join-Path $projectRoot 'logs'
New-Item -ItemType Directory -Force -Path $logsDir | Out-Null

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"{0}" {1}' -f $vbsPath, $Port)
# 登录后触发:需要用户在会话中(浏览器签到依赖当前用户环境与网络配置)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet `
  -Hidden `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Description "个人签到服务:登录后自动启动 http://127.0.0.1:$Port" `
  -Force | Out-Null

Write-Host "已注册计划任务:$TaskName" -ForegroundColor Green
Write-Host "  端口:$Port"
Write-Host "  日志:$logsDir\service.log"
Write-Host "  立即启动:Start-ScheduledTask -TaskName $TaskName"
Write-Host "  停止服务:Stop-ScheduledTask -TaskName $TaskName"
Write-Host "  卸载:scripts/service/uninstall.ps1"
