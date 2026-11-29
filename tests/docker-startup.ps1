#requires -version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$root=Join-Path $PSScriptRoot '..'
foreach ($file in @('docker-startup-policy.ps1','start-docker-session.ps1','install-docker-startup-task.ps1')) {
    $tokens=$null; $parseErrors=$null
    [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path (Join-Path $root 'scripts') $file),[ref]$tokens,[ref]$parseErrors)
    if ($parseErrors.Count -ne 0) { throw ('Sintaxe invalida: '+$file) }
}
. (Join-Path (Join-Path $root 'scripts') 'docker-startup-policy.ps1')
$cases=@(
    @('running|healthy|autoflow-vehicle-poster|app|unless-stopped','ready'),
    @('running|starting|autoflow-vehicle-poster|app|unless-stopped','waiting'),
    @('restarting|none|autoflow-vehicle-poster|app|unless-stopped','waiting'),
    @('running|unhealthy|autoflow-vehicle-poster|app|unless-stopped','unhealthy'),
    @('exited|healthy|autoflow-vehicle-poster|app|unless-stopped','stopped'),
    @('paused|healthy|autoflow-vehicle-poster|app|unless-stopped','stopped'),
    @('running|healthy|other-project|app|unless-stopped','unexpected_container'),
    @('running|healthy|autoflow-vehicle-poster|db|unless-stopped','unexpected_container'),
    @('running|healthy|autoflow-vehicle-poster|app|always','unexpected_container'),
    @('running|none|autoflow-vehicle-poster|app|unless-stopped','unexpected_container'),
    @('invalid','unexpected_container')
)
foreach ($case in $cases) {
    $actual=Get-AutoFlowStartupState $case[0]
    if ($actual -cne $case[1]) { throw ('Estado inesperado: '+$case[0]+' -> '+$actual) }
}
Write-Host 'OK: Windows startup syntax, Compose identity, health states and manual stop protection.'
