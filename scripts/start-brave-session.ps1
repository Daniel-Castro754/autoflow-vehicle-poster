#requires -version 5.1
[CmdletBinding()]
param([switch]$PlanOnly,[ValidateRange(15,480)][int]$WaitSeconds=240)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'brave-startup-policy.ps1')
. (Join-Path $PSScriptRoot 'docker-local-cli.ps1')
. (Join-Path $PSScriptRoot 'docker-startup-policy.ps1')
. (Join-Path $PSScriptRoot 'docker-state-file.ps1')
$root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ($root -match '[\\/]worktrees[\\/]' -or -not (Test-Path -LiteralPath (Join-Path $root 'data\autoflow.db') -PathType Leaf)) { throw 'Use a instalacao principal.' }
$dir=Join-Path $env:LOCALAPPDATA 'AutoFlow'
$configPath=Join-Path $dir 'brave-startup.json'
$maintenance=Join-Path $dir 'docker-maintenance.flag'
$pause=Join-Path $dir 'brave-maintenance.flag'
$statusPath=Join-Path $dir 'brave-startup-status.json'
$mutex=New-Object System.Threading.Mutex($false,'Local\AutoFlowBraveStartup')
$locked=$false
function Write-BraveResult($state,$profiles=@()) {
    $result=[pscustomobject]@{version=1;state=$state;checkedAt=[DateTime]::UtcNow.ToString('o');profiles=@($profiles)}
    $json=$result | ConvertTo-Json -Depth 4 -Compress
    if (-not $PlanOnly) { Save-AutoFlowJsonAtomic $statusPath $json }
    Write-Output $json
}
function Test-Maintenance { return ((Test-Path -LiteralPath $maintenance) -or (Test-Path -LiteralPath $pause)) }
function Test-BraveRunning { return ($null -ne (Get-Process -Name 'brave' -ErrorAction SilentlyContinue)) }
function Test-BraveApi {
    $probe=Invoke-LocalDocker 'inspect --format "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{index .Config.Labels \"com.docker.compose.project\"}}|{{index .Config.Labels \"com.docker.compose.service\"}}|{{.HostConfig.RestartPolicy.Name}}" autoflow-vehicle-poster'
    if (-not $probe.Ok -or (Get-AutoFlowStartupState $probe.Output) -ne 'ready') { return $false }
    $response=$null
    $reader=$null
    try {
        $req=[System.Net.HttpWebRequest]::Create('http://127.0.0.1:3333/api/health/ready')
        $req.Proxy=$null; $req.AllowAutoRedirect=$false; $req.Timeout=5000; $req.ReadWriteTimeout=5000
        $response=$req.GetResponse()
        if ([int]$response.StatusCode -ne 200) { return $false }
        $reader=New-Object System.IO.StreamReader($response.GetResponseStream())
        $buffer=New-Object char[] 4097
        $length=$reader.ReadBlock($buffer,0,$buffer.Length)
        if ($length -lt 1 -or $length -gt 4096) { return $false }
        return (((-join $buffer[0..($length-1)]) | ConvertFrom-Json).status -ceq 'ready')
    } catch { return $false }
    finally {
        if ($null -ne $reader) { $reader.Dispose() }
        if ($null -ne $response) { $response.Dispose() }
    }
}
function Get-BraveSnapshot {
    # Fixed read-only query in the existing container. No secrets or external
    # browser data are read. No interpolation from config into SQL or commands.
    $js=@'
import {DatabaseSync} from 'node:sqlite'; const d=new DatabaseSync('/app/data/autoflow.db',{readOnly:true}); try { const o=d.prepare('SELECT id FROM organizations ORDER BY id LIMIT 2').all(); const accounts=o.length===1?d.prepare("SELECT a.id,a.browser_profile browserProfile,a.platform,a.status,COALESCE(a.automation_paused,0) paused,(SELECT COUNT(*) FROM publication_jobs j WHERE j.organization_id=a.organization_id AND j.social_account_id=a.id AND j.status='filling') active,(SELECT COUNT(*) FROM publication_jobs j WHERE j.organization_id=a.organization_id AND j.social_account_id=a.id AND j.status='awaiting_confirmation') review FROM social_accounts a WHERE a.organization_id=? ORDER BY a.id LIMIT 251").all(o[0].id):[]; console.log(JSON.stringify({organizationCount:o.length,organizationId:o.length===1?o[0].id:null,accounts})); } finally {d.close()}
'@
    # Base64 carries the constant source without Windows native quote parsing.
    # Node imports it as a data URL; no eval or shell is used.
    $encoded=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($js))
    $result=Invoke-LocalDocker ('exec autoflow-vehicle-poster node --input-type=module -e "import(''data:text/javascript;base64,'+$encoded+''')"')
    if (-not $result.Ok -or $result.Output.Length -gt 131072) { throw 'Inventario de contas indisponivel.' }
    return ($result.Output | ConvertFrom-Json)
}
function Read-BraveJson([string]$path,[int]$max) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or (Get-Item -LiteralPath $path).Length -gt $max) { throw 'Arquivo Brave ausente ou excede limite.' }
    return (Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json)
}
try {
    try { $locked=$mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $locked=$true }
    if (-not $locked) { Write-Output '{"state":"busy"}'; return }
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) { throw 'Configuracao local ausente.' }
    if (Test-Maintenance) { Write-BraveResult 'maintenance'; return }
    if (-not $PlanOnly -and (Test-BraveRunning)) { Write-BraveResult 'browser_already_running'; return }
    $config=Read-BraveJson $configPath 8192
    $data=Join-Path $env:LOCALAPPDATA 'BraveSoftware\Brave-Browser\User Data'
    $local=Read-BraveJson (Join-Path $data 'Local State') 16777216
    $deadline=[DateTime]::UtcNow.AddSeconds($WaitSeconds)
    do {
        if (Test-Maintenance) { Write-BraveResult 'maintenance'; return }
        if (Test-BraveApi) { break }
        if ($PlanOnly -or [DateTime]::UtcNow -ge $deadline) { Write-BraveResult 'api_unavailable'; exit 1 }
        Start-Sleep -Seconds 5
    } while ($true)
    $plan=@(Get-AutoFlowBravePlan $config $local (Get-BraveSnapshot))
    if ($PlanOnly) { Write-BraveResult 'plan_only' $plan; return }
    $candidates=@(
        (Join-Path $env:ProgramFiles 'BraveSoftware\Brave-Browser\Application\brave.exe')
        (Join-Path $env:LOCALAPPDATA 'BraveSoftware\Brave-Browser\Application\brave.exe')
    )
    if ($env:ProgramFiles -ne $env:ProgramFilesX86 -and [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')) {
        $candidates+=Join-Path ([Environment]::GetEnvironmentVariable('ProgramFiles(x86)')) 'BraveSoftware\Brave-Browser\Application\brave.exe'
    }
    $exe=$candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (-not $exe) { Write-BraveResult 'browser_missing'; exit 1 }
    if (Test-BraveRunning) { Write-BraveResult 'browser_already_running'; return }
    $results=@()
    foreach ($p in $plan) {
        $decision=$p.state
        if ($decision -eq 'eligible') {
            # Re-read both mappings and work immediately before each launch.
            # Opening a window is not permission to unpause or publish.
            if ((Test-Maintenance) -or -not (Test-BraveApi)) { $decision='launch_deferred' }
            else {
                $fresh=@(Get-AutoFlowBravePlan $config (Read-BraveJson (Join-Path $data 'Local State') 16777216) (Get-BraveSnapshot) | Where-Object {$_.id -eq $p.id})
                $decision=$fresh[0].state
                if ($decision -eq 'eligible') {
                    if (-not (Test-Path -LiteralPath (Join-Path $data $p.directory) -PathType Container)) { $decision='mapping_unconfirmed' }
                    elseif (Test-Maintenance) { $decision='launch_deferred' }
                    else {
                        Start-Process -FilePath $exe -ArgumentList ('--profile-directory="'+$p.directory+'" --new-window about:blank') | Out-Null
                        $decision='launch_requested'
                        Start-Sleep -Seconds 3
                    }
                }
            }
        }
        $results += [pscustomobject]@{id=$p.id;directory=$p.directory;state=$decision}
        # Persist partial results even if a later launch fails.
        $partial=[pscustomobject]@{version=1;state='in_progress';checkedAt=[DateTime]::UtcNow.ToString('o');profiles=$results}
        Save-AutoFlowJsonAtomic $statusPath ($partial | ConvertTo-Json -Depth 4 -Compress)
    }
    Write-BraveResult 'completed' $results
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
