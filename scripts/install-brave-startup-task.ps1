#requires -version 5.1
[CmdletBinding()]
param([switch]$PlanOnly,[switch]$Enable)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$script=Join-Path $PSScriptRoot 'start-brave-session.ps1'
$task='AutoFlow - Inicializacao Brave'
if ($root -match '[\\/]worktrees[\\/]' -or -not (Test-Path -LiteralPath (Join-Path $root 'data\autoflow.db') -PathType Leaf) -or -not (Test-Path -LiteralPath $script -PathType Leaf)) { throw 'Use a instalacao principal.' }
if ($PlanOnly -eq $Enable) { throw 'Escolha -PlanOnly ou -Enable.' }
$configPath=Join-Path (Join-Path $env:LOCALAPPDATA 'AutoFlow') 'brave-startup.json'
if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { throw 'Configure primeiro brave-startup.json.' }
$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().Name
if ($PlanOnly) {
    [pscustomobject]@{Task=$task;Trigger='AtLogOn';User=$user;Script=$script;Install=$false}
    return
}
if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) { throw 'Tarefa ja existe; nao sera substituida.' }
# Validate actual mappings and infrastructure without opening any browser.
$planOutput=& $script -PlanOnly
$plan=$planOutput | ConvertFrom-Json
if ($plan.state -cne 'plan_only' -or @($plan.profiles | Where-Object {$_.state -eq 'eligible'}).Count -eq 0) { throw 'Nenhum perfil elegivel no plano.' }
$action=New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument (
    '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$script+'"'
) -WorkingDirectory $root
$trigger=New-ScheduledTaskTrigger -AtLogOn -User $user
$principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Abre perfis Brave explicitamente autorizados apos login, sem retomar consumidores ou trabalhos.' | Out-Null
Write-Host 'Tarefa instalada. Nenhum navegador foi aberto.'
