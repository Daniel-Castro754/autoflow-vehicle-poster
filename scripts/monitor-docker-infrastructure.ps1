#requires -version 5.1
[CmdletBinding()]
param([switch]$Status,[ValidateRange(1,65535)][int]$Port=3333,[ValidateRange(2,60)][int]$IntervalMinutes=2,[switch]$RecoverEngine,[switch]$ShareReport)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'docker-startup-policy.ps1')
. (Join-Path $PSScriptRoot 'docker-local-cli.ps1')
. (Join-Path $PSScriptRoot 'docker-monitor-policy.ps1')
. (Join-Path $PSScriptRoot 'docker-recovery-policy.ps1')
$root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ($root -match '[\\/]worktrees[\\/]' -or -not (Test-Path -LiteralPath (Join-Path $root 'data\autoflow.db') -PathType Leaf)) {
    throw 'Execute somente na instalacao principal.'
}
$dir=Join-Path $env:LOCALAPPDATA 'AutoFlow'
$path=Join-Path $dir 'docker-monitor-state.json'
$log=Join-Path $dir 'docker-monitor.log'
if ($Status) {
    $previous=Read-AutoFlowMonitorRecord $path
    if ($null -eq $previous) { Write-Output '{"state":"never_observed"}' }
    else { $previous | ConvertTo-Json -Compress }
    return
}
function Test-LocalApiReady {
    $response=$null
    $reader=$null
    try {
        $request=[System.Net.HttpWebRequest]::Create("http://127.0.0.1:$Port/api/health/ready")
        $request.Proxy=$null
        $request.AllowAutoRedirect=$false
        $request.Timeout=5000
        $request.ReadWriteTimeout=5000
        $response=$request.GetResponse()
        if ([int]$response.StatusCode -ne 200) { return $false }
        $reader=New-Object System.IO.StreamReader($response.GetResponseStream())
        $buffer=New-Object char[] 4097
        $length=$reader.ReadBlock($buffer,0,$buffer.Length)
        if ($length -gt 4096) { return $false }
        $body=(-join $buffer[0..([Math]::Max(0,$length-1))]) | ConvertFrom-Json
        return ($body.status -ceq 'ready')
    } catch { return $false }
    finally {
        if ($null -ne $reader) { $reader.Dispose() }
        if ($null -ne $response) { $response.Dispose() }
    }
}
$mutex=New-Object System.Threading.Mutex($false,'Local\AutoFlowDockerSessionStartup')
$locked=$false
try {
    try { $locked=$mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $locked=$true }
    if (-not $locked) { Write-Output '{"state":"busy"}'; return }
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $engine=Invoke-LocalDocker 'info --format "{{.ServerVersion}}"'
    $line=''
    $api=$false
    if ($engine.Ok) {
        $inspect=Invoke-LocalDocker 'inspect --format "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{index .Config.Labels \"com.docker.compose.project\"}}|{{index .Config.Labels \"com.docker.compose.service\"}}|{{.HostConfig.RestartPolicy.Name}}" autoflow-vehicle-poster'
        if ($inspect.Ok) {
            $line=$inspect.Output
            if ((Get-AutoFlowStartupState $line) -eq 'ready') { $api=Test-LocalApiReady }
        }
    }
    $state=Get-AutoFlowInfrastructureState $engine.Ok $line $api
    $previous=Read-AutoFlowMonitorRecord $path
    $record=New-AutoFlowMonitorRecord $state $previous ([DateTime]::UtcNow) $IntervalMinutes
    $recoveryPath=Join-Path $dir 'docker-recovery-attempts.json'
    $maintenancePath=Join-Path $dir 'docker-maintenance.flag'
    $desktop=Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
    $desktopRunning=$null -ne (Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue)
    $now=[DateTime]::UtcNow
    $journal=Read-AutoFlowRecoveryJournal $recoveryPath $now
    $decision=Get-AutoFlowEngineRecoveryDecision $record $journal.Attempts $now $RecoverEngine.IsPresent (Test-Path -LiteralPath $maintenancePath) $desktopRunning (Test-Path -LiteralPath $desktop -PathType Leaf) $journal.Valid
    if ($decision -eq 'launch_desktop') {
        # Recheck the engine, pause marker and desktop process immediately
        # before reserving a durable attempt. Never restart a container.
        $fresh=Invoke-LocalDocker 'info --format "{{.ServerVersion}}"'
        if ($fresh.Ok -or (Test-Path -LiteralPath $maintenancePath) -or (Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue)) {
            $decision='state_changed'
        } else {
            try {
                Save-AutoFlowRecoveryAttempt $recoveryPath $journal.Attempts ([DateTime]::UtcNow)
                if ((Test-Path -LiteralPath $maintenancePath) -or (Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue)) {
                    $decision='state_changed'
                } else {
                    Start-Process -FilePath $desktop -ErrorAction Stop | Out-Null
                    $decision='desktop_launch_requested'
                }
            } catch { $decision='launch_failed_or_unconfirmed' }
        }
    }
    $record | Add-Member -NotePropertyName recovery -NotePropertyValue $decision
    $json=$record | ConvertTo-Json -Compress
    Save-AutoFlowJsonAtomic $path $json
    if ($ShareReport) {
        # Only fixed observation metadata; no paths, credentials or CLI output.
        $shared=[pscustomobject]@{version=1;state=$state;checkedAt=$record.checkedAt;intervalMinutes=$IntervalMinutes;recovery=$decision}
        Save-AutoFlowJsonAtomic (Join-Path $root 'data\docker-monitor-report.json') ($shared | ConvertTo-Json -Compress)
    }
    if ($null -eq $previous -or $previous.state -cne $state -or $null -eq $previous.PSObject.Properties['recovery'] -or $previous.recovery -cne $decision) {
        if ((Test-Path -LiteralPath $log) -and (Get-Item -LiteralPath $log).Length -ge 262144) {
            Move-Item -LiteralPath $log -Destination ($log+'.1') -Force
        }
        Add-Content -LiteralPath $log -Value $json -Encoding UTF8
    }
    Write-Output $json
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
