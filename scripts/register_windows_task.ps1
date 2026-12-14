#requires -Version 5.1
<#
.SYNOPSIS
    註冊 Windows 排程工作：每 3 天自動執行一次展覽資料抓取
#>

$ScriptPath = Join-Path $PSScriptRoot "update_local.ps1"
$TaskName = "MedCareExpoAutoFetch"

$Action = New-ScheduledTaskAction `
    -Execute "powershell.exe" `
    -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$ScriptPath`""

$Trigger = New-ScheduledTaskTrigger -Daily -DaysInterval 3 -At "08:00AM"
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Trigger `
    -Settings $Settings `
    -Description "每 3 天自動抓取國內外輔具、長照、遠距與智慧醫療展覽資訊並更新網站資料" `
    -Force

Write-Host "✅ 已建立每 3 天自動抓取排程：$TaskName（每日上午 08:00 週期為每 3 天）"
