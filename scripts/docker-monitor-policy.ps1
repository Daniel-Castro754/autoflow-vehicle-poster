#requires -version 5.1
function Get-AutoFlowInfrastructureState {
    param([bool]$EngineAvailable,[string]$InspectLine,[bool]$ApiReady)
    if (-not $EngineAvailable) { return 'engine_unavailable' }
    if (-not $InspectLine) { return 'container_unavailable' }
    $state=Get-AutoFlowStartupState $InspectLine
    if ($state -eq 'ready' -and -not $ApiReady) { return 'api_unavailable' }
    return $state
}
function New-AutoFlowMonitorRecord {
    param([string]$State,$Previous,[DateTime]$Now,[ValidateRange(2,60)][int]$IntervalMinutes=2)
    $allowed=@('ready','waiting','stopped','unhealthy','unexpected_container','engine_unavailable','container_unavailable','api_unavailable')
    if ($State -cnotin $allowed) { throw 'Estado de monitoramento invalido.' }
    $same=$null -ne $Previous -and $Previous.state -ceq $State
    if ($same) {
        try {
            $last=[DateTimeOffset]::Parse([string]$Previous.checkedAt).UtcDateTime
            $gap=($Now.ToUniversalTime()-$last).TotalMinutes
            if ($gap -lt 0 -or $gap -gt (2*$IntervalMinutes+1)) { $same=$false }
        } catch { $same=$false }
    }
    $count=1
    $since=$Now.ToUniversalTime().ToString('o')
    if ($same) {
        $count=[int][Math]::Min(1000000,1+[int]$Previous.consecutive)
        $since=[string]$Previous.since
    }
    return [pscustomobject]@{
        version=1; state=$State; consecutive=$count
        since=$since; checkedAt=$Now.ToUniversalTime().ToString('o')
        incident=($State -in @('unhealthy','engine_unavailable','container_unavailable','api_unavailable','unexpected_container'))
    }
}
function Read-AutoFlowMonitorRecord {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    try {
        if ((Get-Item -LiteralPath $Path).Length -gt 4096) { return $null }
        $record=Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($record.version -ne 1 -or $record.state -cnotin @('ready','waiting','stopped','unhealthy','unexpected_container','engine_unavailable','container_unavailable','api_unavailable') -or
            $record.consecutive -lt 1 -or $record.consecutive -gt 1000000) { return $null }
        $checked=[DateTimeOffset]::Parse([string]$record.checkedAt)
        $since=[DateTimeOffset]::Parse([string]$record.since)
        if ($since -gt $checked -or $checked.UtcDateTime -gt [DateTime]::UtcNow.AddSeconds(5)) { return $null }
        return $record
    } catch { return $null }
}
