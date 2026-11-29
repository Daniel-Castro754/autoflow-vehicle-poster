#requires -version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$root=Join-Path $PSScriptRoot '..'
foreach ($file in @('docker-state-file.ps1','docker-local-cli.ps1','docker-monitor-policy.ps1','monitor-docker-infrastructure.ps1','install-docker-monitor-task.ps1','start-docker-session.ps1')) {
    $tokens=$null; $parseErrors=$null
    [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path (Join-Path $root 'scripts') $file),[ref]$tokens,[ref]$parseErrors)
    if ($parseErrors.Count -ne 0) { throw ('Sintaxe invalida: '+$file) }
}
. (Join-Path (Join-Path $root 'scripts') 'docker-startup-policy.ps1')
. (Join-Path (Join-Path $root 'scripts') 'docker-monitor-policy.ps1')
. (Join-Path (Join-Path $root 'scripts') 'docker-state-file.ps1')
$healthy='running|healthy|autoflow-vehicle-poster|app|unless-stopped'
$cases=@(
    @($false,'',$false,'engine_unavailable'),
    @($true,'',$false,'container_unavailable'),
    @($true,$healthy,$true,'ready'),
    @($true,$healthy,$false,'api_unavailable'),
    @($true,'running|unhealthy|autoflow-vehicle-poster|app|unless-stopped',$true,'unhealthy'),
    @($true,'running|starting|autoflow-vehicle-poster|app|unless-stopped',$false,'waiting'),
    @($true,'exited|healthy|autoflow-vehicle-poster|app|unless-stopped',$true,'stopped'),
    @($true,'running|healthy|other|app|unless-stopped',$true,'unexpected_container')
)
foreach ($case in $cases) {
    $actual=Get-AutoFlowInfrastructureState $case[0] $case[1] $case[2]
    if ($actual -cne $case[3]) { throw ('Estado inesperado: '+$actual) }
}
$now=[DateTime]::UtcNow.AddMinutes(-5)
$first=New-AutoFlowMonitorRecord 'api_unavailable' $null $now
if ($first.consecutive -ne 1 -or -not $first.incident) { throw 'Primeira falha incorreta.' }
$second=New-AutoFlowMonitorRecord 'api_unavailable' $first $now.AddMinutes(2)
if ($second.consecutive -ne 2 -or $second.since -cne $first.since) { throw 'Contagem consecutiva incorreta.' }
$ready=New-AutoFlowMonitorRecord 'ready' $second $now.AddMinutes(4)
if ($ready.consecutive -ne 1 -or $ready.incident -or $ready.since -ceq $first.since) { throw 'Recuperacao incorreta.' }
foreach ($state in @('waiting','stopped')) {
    if ((New-AutoFlowMonitorRecord $state $second $now).incident) { throw 'Parada ou inicializacao nao e falha.' }
}
$path=Join-Path ([System.IO.Path]::GetTempPath()) ('autoflow-monitor-'+[Guid]::NewGuid().ToString('N')+'.json')
try {
    if ($null -ne (Read-AutoFlowMonitorRecord $path)) { throw 'Estado inexistente incorreto.' }
    Save-AutoFlowJsonAtomic $path ($second | ConvertTo-Json -Compress)
    $loaded=Read-AutoFlowMonitorRecord $path
    if ($null -eq $loaded -or $loaded.consecutive -ne 2 -or $loaded.state -cne 'api_unavailable') { throw 'Estado persistido invalido.' }
    Save-AutoFlowJsonAtomic $path ($ready | ConvertTo-Json -Compress)
    if ((Read-AutoFlowMonitorRecord $path).state -cne 'ready') { throw 'Substituicao do estado falhou.' }
    if ((Read-AutoFlowMonitorRecord ($path+'.previous')).state -cne 'api_unavailable') { throw 'Copia anterior invalida.' }
    Save-AutoFlowJsonAtomic $path ($first | ConvertTo-Json -Compress)
    if ((Read-AutoFlowMonitorRecord ($path+'.previous')).state -cne 'ready') { throw 'Copia anterior nao atualizada.' }
    if (Test-Path -LiteralPath ($path+'.tmp')) { throw 'Arquivo temporario remanescente.' }
    Set-Content -LiteralPath $path -Value '{bad-json' -Encoding UTF8
    if ($null -ne (Read-AutoFlowMonitorRecord $path)) { throw 'Estado corrompido aceito.' }
    $future=New-AutoFlowMonitorRecord 'ready' $null ([DateTime]::UtcNow.AddHours(1))
    $future | ConvertTo-Json -Compress | Set-Content -LiteralPath $path -Encoding UTF8
    if ($null -ne (Read-AutoFlowMonitorRecord $path)) { throw 'Estado futuro aceito.' }
} finally {
    Remove-Item -LiteralPath $path,($path+'.tmp'),($path+'.previous') -Force -ErrorAction SilentlyContinue
}
Write-Host 'OK: infrastructure monitor syntax, failure classification, consecutive observations, recovery and persisted state.'
