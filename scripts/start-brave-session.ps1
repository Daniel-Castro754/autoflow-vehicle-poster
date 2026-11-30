#requires -version 5.1
[CmdletBinding()]
param(
    [switch]$PlanOnly,
    [switch]$Recovery,
    [ValidateRange(0,999999)][int]$TargetProfileId=0,
    [switch]$AllowIndividualProfileLaunch,
    [ValidateRange(15,480)][int]$WaitSeconds=240
)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
if ($AllowIndividualProfileLaunch -and $TargetProfileId -lt 1) {
    throw 'Informe TargetProfileId valido ao usar AllowIndividualProfileLaunch.'
}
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
$attemptPath=Join-Path $dir 'brave-recovery-attempt.json'
if ($Recovery) { $statusPath=Join-Path $dir 'brave-recovery-status.json' }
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
function Get-BraveRunningProfileDirectories($localState) {
    # Pure read-only inspection of Local State active profile markers and Brave
    # process command lines. Never modifies or terminates any Brave process.
    $dirs=New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
    if ($null -ne $localState -and $null -ne $localState.PSObject.Properties['profile'] -and $null -ne $localState.profile) {
        $lastActive=$localState.profile.PSObject.Properties['last_active_profiles']
        if ($null -ne $lastActive -and $lastActive.Value -is [array]) {
            foreach ($entry in $lastActive.Value) {
                if ($entry -is [string] -and $entry.Trim().Length -gt 0) { [void]$dirs.Add($entry.Trim()) }
            }
        }
    }
    try {
        $procs=Get-CimInstance -ClassName Win32_Process -Filter "Name='brave.exe'" -ErrorAction SilentlyContinue
        foreach ($proc in @($procs)) {
            $cmd=[string]$proc.CommandLine
            if ($cmd -match '--profile-directory=(?:"([^"]+)"|([^\s]+))') {
                $matched=if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
                if ($matched -and $matched.Trim().Length -gt 0) { [void]$dirs.Add($matched.Trim()) }
            }
        }
    } catch {
        # Best-effort advisory evidence only.
    }
    return @($dirs)
}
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
import {DatabaseSync} from 'node:sqlite';
const d=new DatabaseSync('/app/data/autoflow.db',{readOnly:true});
try {
 d.exec('BEGIN');
 const o=d.prepare('SELECT id FROM organizations ORDER BY id LIMIT 2').all();
 const policy=o.length===1?d.prepare('SELECT central_managed managed,enabled,revision FROM autonomy_policies WHERE organization_id=?').get(o[0].id):null;
 const settings=o.length===1?d.prepare('SELECT autopilot_enabled legacyAutopilot FROM organization_settings WHERE organization_id=?').get(o[0].id):null;
 const hasCommands=Boolean(d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='central_execution_commands'").get());
 const hasPresence=Boolean(d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='central_executor_presence'").get());
 const cmdSubquery=hasCommands?"(SELECT COUNT(*) FROM central_execution_commands c WHERE c.organization_id=a.organization_id AND c.social_account_id=a.id AND c.delivery_state IN ('issued','delivered','acknowledged','started'))":"0";
 const presenceCols=hasPresence?",ep.local_pause localPause,ep.facebook_ready facebookReady,ep.facebook_reason facebookReason":",'' localPause,NULL facebookReady,'' facebookReason";
 const presenceJoin=hasPresence?"LEFT JOIN central_executor_presence ep ON ep.organization_id=a.organization_id AND ep.account_id=a.id":"";
 const accounts=o.length===1?d.prepare(`SELECT a.id,a.browser_profile browserProfile,a.platform,a.status,a.last_seen_at lastSeenAt,COALESCE(a.automation_paused,0) paused,a.last_consumer_auto_run lastConsumerAutoRun,COALESCE(u.active,0) ownerActive,COALESCE(p.mode,'disabled') mode,(SELECT COUNT(*) FROM publication_jobs j WHERE j.organization_id=a.organization_id AND j.social_account_id=a.id AND (j.status='filling' OR (j.lease_expires_at IS NOT NULL AND datetime(j.lease_expires_at)>CURRENT_TIMESTAMP))) active,(SELECT COUNT(*) FROM publication_jobs j WHERE j.organization_id=a.organization_id AND j.social_account_id=a.id AND j.status='awaiting_confirmation') review,${cmdSubquery} activeCommands${presenceCols} FROM social_accounts a LEFT JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id LEFT JOIN autonomy_profile_policies p ON p.account_id=a.id AND p.organization_id=a.organization_id AND p.owner_user_id=a.user_id AND p.browser_profile=a.browser_profile ${presenceJoin} WHERE a.organization_id=? ORDER BY a.id LIMIT 251`).all(o[0].id):[];
 d.exec('COMMIT');
 console.log(JSON.stringify({organizationCount:o.length,organizationId:o.length===1?o[0].id:null,policy,legacyAutopilot:settings?.legacyAutopilot??null,accounts}));
} finally {d.close()}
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
    $config=Read-BraveJson $configPath 8192
    $individualOptIn=($null -ne $config.PSObject.Properties['individualProfileRecovery'] -and $config.individualProfileRecovery -eq $true)
    $allowIndividual=($AllowIndividualProfileLaunch.IsPresent -or ($Recovery.IsPresent -and $individualOptIn))
    $braveRunningNow=(Test-BraveRunning)
    if (-not $PlanOnly -and -not $allowIndividual -and $braveRunningNow) { Write-BraveResult 'browser_already_running'; return }
    if ($Recovery -and -not $PlanOnly -and (Test-Path -LiteralPath $attemptPath)) {
        $previous=Read-BraveJson $attemptPath 4096
        if ($null -eq $previous) { Write-BraveResult 'recovery_state_invalid'; return }
        $recoveryState=Get-AutoFlowBraveRecoveryState $previous ([DateTime]::UtcNow)
        if ($recoveryState -cne 'eligible') { Write-BraveResult $recoveryState; return }
    }
    $data=Join-Path $env:LOCALAPPDATA 'BraveSoftware\Brave-Browser\User Data'
    $local=Read-BraveJson (Join-Path $data 'Local State') 16777216
    $deadline=[DateTime]::UtcNow.AddSeconds($WaitSeconds)
    do {
        if (Test-Maintenance) { Write-BraveResult 'maintenance'; return }
        if (Test-BraveApi) { break }
        if ($PlanOnly -or $Recovery -or [DateTime]::UtcNow -ge $deadline) { Write-BraveResult 'api_unavailable'; exit 1 }
        Start-Sleep -Seconds 5
    } while ($true)
    $braveRunningNow=(Test-BraveRunning)
    $runningDirs=if ($braveRunningNow) { @(Get-BraveRunningProfileDirectories $local) } else { @() }
    $useIndividualPlan=($AllowIndividualProfileLaunch.IsPresent -or ($Recovery.IsPresent -and $individualOptIn -and $braveRunningNow))
    $plan=@(Get-AutoFlowBravePlan $config $local (Get-BraveSnapshot) -Recovery:$Recovery -TargetProfileId $TargetProfileId -IndividualProfileRecovery:$useIndividualPlan -BraveRunning:$braveRunningNow -RunningProfileDirectories $runningDirs)
    if ($PlanOnly) { Write-BraveResult 'plan_only' $plan; return }
    $candidates=@(
        (Join-Path $env:ProgramFiles 'BraveSoftware\Brave-Browser\Application\brave.exe')
        (Join-Path $env:LOCALAPPDATA 'BraveSoftware\Brave-Browser\Application\brave.exe')
    )
    if ([Environment]::GetEnvironmentVariable('ProgramFiles(x86)')) {
        $candidates+=Join-Path ([Environment]::GetEnvironmentVariable('ProgramFiles(x86)')) 'BraveSoftware\Brave-Browser\Application\brave.exe'
    }
    $exe=$candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (-not $exe) { Write-BraveResult 'browser_missing'; exit 1 }
    if (-not $allowIndividual -and (Test-BraveRunning)) { Write-BraveResult 'browser_already_running'; return }
    $results=@()
    $recoveryCharged=$false
    foreach ($p in $plan) {
        $decision=$p.state
        if ($decision -eq 'eligible') {
            # Re-read both mappings and work immediately before each launch.
            # Opening a window is not permission to unpause or publish.
            if ((Test-Maintenance) -or -not (Test-BraveApi)) { $decision='launch_deferred' }
            else {
                $freshLocal=Read-BraveJson (Join-Path $data 'Local State') 16777216
                $freshBraveRunning=(Test-BraveRunning)
                $freshRunningDirs=if ($freshBraveRunning) { @(Get-BraveRunningProfileDirectories $freshLocal) } else { @() }
                $freshUseIndividual=($AllowIndividualProfileLaunch.IsPresent -or ($Recovery.IsPresent -and $individualOptIn -and $freshBraveRunning))
                $fresh=@(Get-AutoFlowBravePlan $config $freshLocal (Get-BraveSnapshot) -Recovery:$Recovery -TargetProfileId $TargetProfileId -IndividualProfileRecovery:$freshUseIndividual -BraveRunning:$freshBraveRunning -RunningProfileDirectories $freshRunningDirs | Where-Object {$_.id -eq $p.id})
                $decision=$fresh[0].state
                if ($decision -eq 'eligible') {
                    if (-not (Test-Path -LiteralPath (Join-Path $data $p.directory) -PathType Container)) { $decision='mapping_unconfirmed' }
                    elseif (Test-Maintenance) { $decision='launch_deferred' }
                    else {
                        if ($Recovery -and -not $recoveryCharged) {
                            # Durable cooldown before requesting the first window.
                            if (-not $allowIndividual -and (Test-BraveRunning)) { Write-BraveResult 'browser_already_running'; return }
                            Save-AutoFlowJsonAtomic $attemptPath (([pscustomobject]@{version=1;attemptAt=[DateTime]::UtcNow.ToString('o')}) | ConvertTo-Json -Compress)
                            $recoveryCharged=$true
                        }
                        # Never force-kill Brave or restart existing profile windows.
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
