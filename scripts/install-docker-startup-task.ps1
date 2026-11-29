#requires -version 5.1
[CmdletBinding()]
param([switch]$PlanOnly)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$scriptPath=Join-Path $PSScriptRoot 'start-docker-session.ps1'
$taskName='AutoFlow - Inicializacao Docker'
if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) { throw 'Script de inicializacao ausente.' }
if (-not (Test-Path -LiteralPath (Join-Path $root 'compose.yaml') -PathType Leaf)) { throw 'Compose ausente.' }
if (-not (Test-Path -LiteralPath (Join-Path $root 'data\autoflow.db') -PathType Leaf)) {
    throw 'Execute na instalacao principal, com banco existente; nunca em worktree de teste.'
}
if ($root -match '[\\/]worktrees[\\/]') { throw 'Nao instale tarefas de worktrees de teste.' }
$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().Name
if ($PlanOnly) {
    [pscustomobject]@{Task=$taskName;Trigger='AtLogOn';User=$user;Script=$scriptPath;RunLevel='Limited';Install=$false}
    return
}
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    throw 'Tarefa ja existe. Revise a configuracao antes de substitui-la.'
}
$action=New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument (
    '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$scriptPath+'"'
) -WorkingDirectory $root
$trigger=New-ScheduledTaskTrigger -AtLogOn -User $user
$principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Inicia Docker Desktop apos login e verifica AutoFlow existente, sem atualizar ou reiniciar containers.' | Out-Null
Write-Host 'Tarefa instalada para o proximo login. Nenhuma execucao imediata foi solicitada.'
