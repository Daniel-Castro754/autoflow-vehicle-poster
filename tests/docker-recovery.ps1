#requires -version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$root=Join-Path $PSScriptRoot '..'
foreach ($file in @('docker-state-file.ps1','docker-recovery-policy.ps1','docker-monitor-policy.ps1','monitor-docker-infrastructure.ps1','install-docker-monitor-task.ps1','start-docker-session.ps1')) {
    $tokens=$null; $parseErrors=$null
    [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path (Join-Path $root 'scripts') $file),[ref]$tokens,[ref]$parseErrors)
    if ($parseErrors.Count -ne 0) { throw ('Sintaxe invalida: '+$file) }
}
. (Join-Path (Join-Path $root 'scripts') 'docker-monitor-policy.ps1')
. (Join-Path (Join-Path $root 'scripts') 'docker-recovery-policy.ps1')
$now=[DateTime]::UtcNow
$first=New-AutoFlowMonitorRecord 'engine_unavailable' $null $now.AddMinutes(-4)
$second=New-AutoFlowMonitorRecord 'engine_unavailable' $first $now.AddMinutes(-2)
$third=New-AutoFlowMonitorRecord 'engine_unavailable' $second $now
function Assert-Decision($record,$attempts,$expected,[bool]$enabled=$true,[bool]$maintenance=$false,[bool]$running=$false,[bool]$available=$true,[bool]$valid=$true) {
    $actual=Get-AutoFlowEngineRecoveryDecision $record $attempts $now $enabled $maintenance $running $available $valid
    if ($actual -cne $expected) { throw ('Esperado '+$expected+'; recebido '+$actual) }
}
Assert-Decision $third @() 'launch_desktop'
Assert-Decision $second @() 'awaiting_evidence'
Assert-Decision $third @() 'disabled' $false
Assert-Decision $third @() 'maintenance' $true $true
Assert-Decision $third @() 'desktop_already_running' $true $false $true
Assert-Decision $third @() 'desktop_missing' $true $false $false $false
Assert-Decision $third @() 'journal_invalid' $true $false $false $true $false
Assert-Decision $third @($now.AddMinutes(-10)) 'cooldown'
Assert-Decision $third @($now.AddHours(-2),$now.AddHours(-3),$now.AddHours(-4)) 'daily_budget'
Assert-Decision $third @($now.AddHours(-25),$now.AddHours(-2)) 'launch_desktop'
foreach ($state in @('unhealthy','api_unavailable','container_unavailable','unexpected_container')) {
    Assert-Decision (New-AutoFlowMonitorRecord $state $null $now) @() 'manual_review'
}
foreach ($state in @('ready','waiting','stopped')) {
    Assert-Decision (New-AutoFlowMonitorRecord $state $null $now) @() 'observe'
}
$gap=New-AutoFlowMonitorRecord 'engine_unavailable' $first $now.AddHours(1)
if ($gap.consecutive -ne 1) { throw 'Falhas antigas nao podem ser acumuladas.' }
$path=Join-Path ([System.IO.Path]::GetTempPath()) ('autoflow-recovery-'+[Guid]::NewGuid().ToString('N')+'.json')
try {
    $journal=Read-AutoFlowRecoveryJournal $path $now
    if (-not $journal.Valid -or $journal.Attempts.Count -ne 0) { throw 'Journal inicial invalido.' }
    Save-AutoFlowRecoveryAttempt $path @() $now.AddHours(-2)
    $journal=Read-AutoFlowRecoveryJournal $path $now
    if (-not $journal.Valid -or $journal.Attempts.Count -ne 1) { throw 'Primeira reserva nao persistida.' }
    Save-AutoFlowRecoveryAttempt $path $journal.Attempts $now.AddMinutes(-10)
    $journal=Read-AutoFlowRecoveryJournal $path $now
    if (-not $journal.Valid -or $journal.Attempts.Count -ne 2) { throw 'Segunda reserva nao persistida.' }
    Assert-Decision $third $journal.Attempts 'cooldown'
    $backup=Read-AutoFlowRecoveryJournal ($path+'.previous') $now
    if (-not $backup.Valid -or $backup.Attempts.Count -ne 1) { throw 'Copia anterior invalida.' }
    Save-AutoFlowRecoveryAttempt $path $journal.Attempts $now
    $journal=Read-AutoFlowRecoveryJournal $path $now
    if (-not $journal.Valid -or $journal.Attempts.Count -ne 3) { throw 'Terceira reserva nao persistida.' }
    $backup=Read-AutoFlowRecoveryJournal ($path+'.previous') $now
    if (-not $backup.Valid -or $backup.Attempts.Count -ne 2) { throw 'Copia anterior nao atualizada.' }
    Assert-Decision $third $journal.Attempts 'daily_budget'
    if (Test-Path -LiteralPath ($path+'.tmp')) { throw 'Arquivo temporario remanescente.' }
    Set-Content -LiteralPath $path -Value '{bad-json' -Encoding UTF8
    if ((Read-AutoFlowRecoveryJournal $path $now).Valid) { throw 'Journal corrompido aceito.' }
} finally {
    Remove-Item -LiteralPath $path,($path+'.tmp'),($path+'.previous') -Force -ErrorAction SilentlyContinue
}
Write-Host 'OK: engine recovery opt-in, maintenance, fresh evidence, persistent budget, cooldown and no container restart.'
