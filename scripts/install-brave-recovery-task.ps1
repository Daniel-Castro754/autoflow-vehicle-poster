#requires -version 5.1
[CmdletBinding()]
param([switch]$PlanOnly,[switch]$Enable)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$script=Join-Path $PSScriptRoot 'start-brave-session.ps1'
$task='AutoFlow - Recuperacao Brave'
if ($PlanOnly -eq $Enable) { throw 'Escolha -PlanOnly ou -Enable.' }
if ($root -match '[\\/]worktrees[\\/]' -or -not (Test-Path -LiteralPath (Join-Path $root 'data\autoflow.db') -PathType Leaf) -or -not (Test-Path -LiteralPath $script -PathType Leaf)) { throw 'Use a instalacao principal.' }
$configPath=Join-Path (Join-Path $env:LOCALAPPDATA 'AutoFlow') 'brave-startup.json'
if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { throw 'Configure primeiro brave-startup.json.' }
$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().Name
if ($PlanOnly) {
    [pscustomobject]@{Task=$task;User=$user;IntervalMinutes=5;CooldownMinutes=20;DurationDays=365;Install=$false}
    return
}
if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) { throw 'Tarefa ja existe; nao sera substituida.' }
$planOutput=& $script -PlanOnly -Recovery
$plan=$planOutput | ConvertFrom-Json
if ($plan.state -cne 'plan_only' -or @($plan.profiles | Where-Object {$_.state -eq 'eligible'}).Count -eq 0) { throw 'Nenhum perfil gerenciado elegivel no plano. Nenhuma tarefa instalada.' }
$action=New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument (
    '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$script+'" -Recovery'
) -WorkingDirectory $root
# Explicit opt-in, interactive user only, finite schedule; never opens a
# second browser while any Brave process exists. No forced close/restart.
$trigger=New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 365)
$principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Recuperacao opt-in, apenas se Brave fechado e politica central autorizar; respeita manutencao e cooldown.' | Out-Null
Write-Host 'Tarefa de recuperacao instalada. Nenhum navegador foi aberto.'
