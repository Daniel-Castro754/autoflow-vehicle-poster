#requires -version 5.1
# No container restart, stop, remove or create is authorized by this policy.
function Get-AutoFlowEngineRecoveryDecision {
    param($Record,$Attempts,[DateTime]$Now,[bool]$Enabled,[bool]$Maintenance,[bool]$DesktopRunning,[bool]$DesktopAvailable,[bool]$JournalValid)
    if (-not $Enabled) { return 'disabled' }
    if ($Maintenance) { return 'maintenance' }
    if ($Record.state -in @('unhealthy','api_unavailable','container_unavailable','unexpected_container')) { return 'manual_review' }
    if ($Record.state -ne 'engine_unavailable') { return 'observe' }
    if (-not $JournalValid) { return 'journal_invalid' }
    if ($DesktopRunning) { return 'desktop_already_running' }
    if (-not $DesktopAvailable) { return 'desktop_missing' }
    try {
        $checked=[DateTimeOffset]::Parse([string]$Record.checkedAt).UtcDateTime
        $since=[DateTimeOffset]::Parse([string]$Record.since).UtcDateTime
        if ($checked -gt $Now -or ($Now-$checked).TotalSeconds -gt 30 -or
            $since -gt $checked -or $Record.consecutive -lt 3 -or ($checked-$since).TotalMinutes -lt 4) {
            return 'awaiting_evidence'
        }
        $recent=@($Attempts | Where-Object { $_ -gt $Now.AddHours(-24) })
        if ($recent.Count -ge 3) { return 'daily_budget' }
        if (@($recent | Where-Object { $_ -gt $Now.AddHours(-1) }).Count -gt 0) { return 'cooldown' }
        return 'launch_desktop'
    } catch { return 'journal_invalid' }
}
function Read-AutoFlowRecoveryJournal {
    param([string]$Path,[DateTime]$Now)
    if (-not (Test-Path -LiteralPath $Path)) { return @{Valid=$true;Attempts=@()} }
    try {
        if (-not (Test-Path -LiteralPath $Path -PathType Leaf) -or (Get-Item -LiteralPath $Path).Length -gt 4096) { throw 'invalid' }
        $record=Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($record.version -ne 1 -or $record.attempts -isnot [array] -or $record.attempts.Count -gt 3) { throw 'invalid' }
        $attempts=@()
        foreach ($raw in $record.attempts) {
            if ($raw -isnot [string]) { throw 'invalid' }
            $time=[DateTimeOffset]::Parse($raw).UtcDateTime
            if ($time -gt $Now) { throw 'invalid' }
            if ($time -gt $Now.AddHours(-24)) { $attempts+= $time }
        }
        return @{Valid=$true;Attempts=$attempts}
    } catch { return @{Valid=$false;Attempts=@()} }
}
function Save-AutoFlowRecoveryAttempt {
    param([string]$Path,$Attempts,[DateTime]$Now)
    $times=@($Attempts | Where-Object { $_ -gt $Now.AddHours(-24) } | ForEach-Object { $_.ToUniversalTime().ToString('o') })
    if ($times.Count -ge 3) { throw 'Orcamento de recuperacao esgotado.' }
    $times+= $Now.ToUniversalTime().ToString('o')
    $json=([pscustomobject]@{version=1;attempts=$times} | ConvertTo-Json -Compress)
    $temp=$Path+'.tmp'
    [System.IO.File]::WriteAllText($temp,$json,[System.Text.UTF8Encoding]::new($false))
    if (Test-Path -LiteralPath $Path) { [System.IO.File]::Replace($temp,$Path,$null) }
    else { [System.IO.File]::Move($temp,$Path) }
}
