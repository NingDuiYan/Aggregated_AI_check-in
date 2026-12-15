# 卸载 Windows 计划任务(不删除 data/ 与 logs/)
#
# 用法(PowerShell):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/service/uninstall.ps1
param(
  [string]$TaskName = 'AutoCheckinServer'
)

$ErrorActionPreference = 'Stop'

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) {
  Write-Host "计划任务不存在,无需卸载:$TaskName" -ForegroundColor Yellow
  exit 0
}

# 先停任务再删,避免删除瞬间又被触发
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false

Write-Host "已卸载计划任务:$TaskName" -ForegroundColor Green
Write-Host "  若服务仍在运行(任务只结束了启动器),请手动结束对应 node 进程后重试"
