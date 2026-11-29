#requires -version 5.1
# Pure classification of a known Compose container; no Docker writes.
function Get-AutoFlowStartupState {
    param([string]$InspectLine)
    $parts = $InspectLine.Trim().Split('|')
    if ($parts.Count -ne 5 -or $parts[2] -ne 'autoflow-vehicle-poster' -or
        $parts[3] -ne 'app' -or $parts[4] -ne 'unless-stopped') {
        return 'unexpected_container'
    }
    if ($parts[0] -in @('created','exited','dead','paused','removing')) { return 'stopped' }
    if ($parts[0] -eq 'restarting') { return 'waiting' }
    if ($parts[0] -ne 'running') { return 'unexpected_container' }
    switch ($parts[1]) {
        'healthy' { return 'ready' }
        'starting' { return 'waiting' }
        'unhealthy' { return 'unhealthy' }
        default { return 'unexpected_container' }
    }
}
