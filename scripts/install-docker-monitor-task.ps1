#requires -version 5.1
[CmdletBinding()]
param([switch]$PlanOnly,[ValidateRange(2,60)][int]$IntervalMinutes=2,[ValidateRange(1,65535)][int]$Port=3333,[switch]$RecoverEngine,[switch]$ShareReport)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$scriptPath=Join-Path $PSScriptRoot 'monitor-docker-infrastructure.ps1'
$taskName='AutoFlow - Monitor Infraestrutura'
if ($root -match '[\\/]worktrees[\\/]' -or -not (Test-Path -LiteralPath (Join-Path $root 'data\autoflow.db') -PathType Leaf) -or -not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
    throw 'Execute somente na instalacao principal.'
}
$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().Name
if ($PlanOnly) {
    [pscustomobject]@{Task=$taskName;IntervalMinutes=$IntervalMinutes;Port=$Port;RecoverEngine=$RecoverEngine.IsPresent;ShareReport=$ShareReport.IsPresent;User=$user;Script=$scriptPath;Install=$false}
    return
}
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    throw 'Tarefa ja existe. Revise antes de substituir.'
}
$action=New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument (
    '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$scriptPath+'" -Port '+$Port+' -IntervalMinutes '+$IntervalMinutes+$(if ($RecoverEngine) {' -RecoverEngine'} else {''})+$(if ($ShareReport) {' -ShareReport'} else {''})
) -WorkingDirectory $root
$trigger=New-ScheduledTaskTrigger -Once -At ([DateTime]::Now.AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes)
$principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Monitor do Docker e API local; recuperacao do Desktop somente quando autorizada.' | Out-Null
Write-Host 'Monitor instalado. Primeira verificacao prevista apos um minuto.'
