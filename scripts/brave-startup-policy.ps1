#requires -version 5.1
# Pure validation and planning. No browser state or account is mutated.
function Get-AutoFlowBravePlan {
    param(
        $Config,
        $LocalState,
        $Snapshot,
        [switch]$Recovery,
        [int]$TargetProfileId=0,
        [switch]$IndividualProfileRecovery,
        [switch]$BraveRunning,
        [string[]]$RunningProfileDirectories=@(),
        [DateTime]$Now=[DateTime]::UtcNow
    )
    if ($Config.version -ne 1 -or ($Config.organizationId -isnot [int] -and $Config.organizationId -isnot [long]) -or $Config.organizationId -lt 1 -or
        $Config.profiles -isnot [array] -or $Config.profiles.Count -lt 1 -or $Config.profiles.Count -gt 4) {
        throw 'Configuracao Brave invalida.'
    }
    if ($TargetProfileId -lt 0) {
        throw 'Perfil alvo Brave invalido.'
    }
    if ($Snapshot.organizationCount -ne 1 -or $Snapshot.organizationId -ne $Config.organizationId -or
        $Snapshot.accounts -isnot [array] -or $Snapshot.accounts.Count -gt 250) {
        throw 'Organizacao ou inventario de contas nao confirmado.'
    }
    if ($null -eq $Snapshot.PSObject.Properties['policy'] -or $null -eq $Snapshot.policy -or
        $Snapshot.policy.managed -notin @(0,1) -or $Snapshot.policy.enabled -notin @(0,1) -or
        ($Snapshot.policy.revision -isnot [int] -and $Snapshot.policy.revision -isnot [long]) -or $Snapshot.policy.revision -lt 0) {
        throw 'Politica central nao confirmada.'
    }
    # Optional, explicit legacy recovery opt-in. Existing configs remain unchanged.
    $legacyOption=$Config.PSObject.Properties['legacyRecovery']
    if ($null -ne $legacyOption -and $legacyOption.Value -isnot [bool]) {
        throw 'Configuracao legacyRecovery invalida.'
    }
    $legacyOptIn=($null -ne $legacyOption -and $legacyOption.Value -eq $true)
    # Optional, explicit opt-in for periodic individual profile recovery while Brave is running.
    $individualOption=$Config.PSObject.Properties['individualProfileRecovery']
    if ($null -ne $individualOption -and $individualOption.Value -isnot [bool]) {
        throw 'Configuracao individualProfileRecovery invalida.'
    }
    $individualOptIn=($null -ne $individualOption -and $individualOption.Value -eq $true)
    $effectiveIndividualRecovery=($IndividualProfileRecovery.IsPresent -or ($Recovery.IsPresent -and $BraveRunning.IsPresent -and $individualOptIn))
    $activeDirectories=@{}
    foreach ($dirName in @($RunningProfileDirectories)) {
        if ($dirName -is [string] -and $dirName.Trim().Length -gt 0) { $activeDirectories[$dirName.Trim()]=$true }
    }
    if ($BraveRunning.IsPresent -and $null -ne $LocalState -and $null -ne $LocalState.PSObject.Properties['profile'] -and $null -ne $LocalState.profile) {
        $lastActiveProp=$LocalState.profile.PSObject.Properties['last_active_profiles']
        if ($null -ne $lastActiveProp -and $lastActiveProp.Value -is [array]) {
            foreach ($dirName in $lastActiveProp.Value) {
                if ($dirName -is [string] -and $dirName.Trim().Length -gt 0) { $activeDirectories[$dirName.Trim()]=$true }
            }
        }
    }
    $legacyAutopilot=($null -ne $Snapshot.PSObject.Properties['legacyAutopilot'] -and $Snapshot.legacyAutopilot -eq 1)
    $ids=@{}; $dirs=@{}
    foreach ($p in $Config.profiles) {
        if (($p.id -isnot [int] -and $p.id -isnot [long]) -or $p.id -lt 1 -or $p.directory -isnot [string] -or
            $p.directory -cnotmatch '^(Default|Profile [1-9][0-9]{0,3})$' -or
            $p.name -isnot [string] -or $p.name.Length -lt 1 -or $p.name.Length -gt 120 -or
            $p.enabled -isnot [bool] -or $ids.ContainsKey($p.id) -or $dirs.ContainsKey($p.directory)) {
            throw 'Mapeamento Brave invalido ou duplicado.'
        }
        $ids[$p.id]=$true; $dirs[$p.directory]=$true
    }
    if ($TargetProfileId -gt 0 -and -not $ids.ContainsKey($TargetProfileId)) {
        throw 'Perfil alvo Brave nao encontrado.'
    }
    foreach ($p in $Config.profiles) {
        if ($TargetProfileId -gt 0 -and $p.id -ne $TargetProfileId) {
            [pscustomobject]@{id=$p.id;directory=$p.directory;state='not_targeted'}
            continue
        }
        $local=$LocalState.profile.info_cache.PSObject.Properties[$p.directory]
        $account=@($Snapshot.accounts | Where-Object { $_.id -eq $p.id })
        $activeCommands=0
        $localPause=''
        $facebookReady=$null
        $facebookReason=''
        if ($account.Count -eq 1) {
            if ($null -ne $account[0].PSObject.Properties['activeCommands'] -and $null -ne $account[0].activeCommands) {
                $activeCommands=[int]$account[0].activeCommands
            }
            if ($null -ne $account[0].PSObject.Properties['localPause'] -and $account[0].localPause -is [string]) {
                $localPause=$account[0].localPause.Trim()
            }
            if ($null -ne $account[0].PSObject.Properties['facebookReady'] -and $null -ne $account[0].facebookReady) {
                $facebookReady=[int]$account[0].facebookReady
            }
            if ($null -ne $account[0].PSObject.Properties['facebookReason'] -and $account[0].facebookReason -is [string]) {
                $facebookReason=$account[0].facebookReason.Trim()
            }
        }
        $state='eligible'
        if (-not $p.enabled) { $state='disabled' }
        elseif ($null -eq $local -or $local.Value.name -cne $p.name -or $account.Count -ne 1 -or
            $account[0].browserProfile -cne $p.name -or $account[0].platform -cne 'facebook') { $state='mapping_unconfirmed' }
        elseif ($account[0].active -ne 0 -or $account[0].review -ne 0 -or $activeCommands -ne 0) { $state='execution_or_review' }
        elseif ($account[0].paused -ne 0) { $state='server_paused' }
        elseif ($Recovery -and $Snapshot.policy.managed -eq 0 -and -not $legacyOptIn) { $state='central_management_required' }
        elseif ($Recovery -and $Snapshot.policy.managed -eq 0 -and -not $legacyAutopilot) { $state='legacy_autopilot_disabled' }
        elseif ($Recovery -and $Snapshot.policy.managed -eq 0 -and $account[0].ownerActive -ne 1) { $state='legacy_owner_inactive' }
        elseif ($Recovery -and $Snapshot.policy.managed -eq 0 -and
            ($null -eq $account[0].PSObject.Properties['lastConsumerAutoRun'] -or
             $account[0].lastConsumerAutoRun -ne 1)) { $state='consumer_not_confirmed_enabled' }
        elseif ($Snapshot.policy.managed -eq 1 -and $Snapshot.policy.enabled -ne 1) { $state='central_disabled' }
        elseif ($Snapshot.policy.managed -eq 1 -and ($account[0].ownerActive -ne 1 -or $account[0].mode -cnotin @('supervised','full'))) { $state='central_profile_disabled' }
        elseif ($account[0].status -cne 'connected') { $state='connection_unconfirmed' }
        elseif ($Recovery -and ($localPause -ceq 'authentication_required' -or $localPause -ceq 'facebook_not_ready' -or
            $facebookReady -eq 0 -or $facebookReason -ceq 'facebook_auth_required' -or $facebookReason -ceq 'facebook_checkpoint_required')) {
            $state='auth_or_security_required'
        }
        elseif ($Recovery -and $localPause.Length -gt 0 -and $localPause -cne 'none') {
            $state='local_paused'
        }
        elseif ($Recovery -and $effectiveIndividualRecovery) {
            $seenProp=$account[0].PSObject.Properties['lastSeenAt']
            $isRecentlyOnline=$false
            if ($null -ne $seenProp -and $seenProp.Value -is [string] -and $seenProp.Value.Trim().Length -gt 0) {
                $rawSeen=$seenProp.Value.Trim()
                if ($rawSeen -notmatch '(?:Z|[+-]\d\d:\d\d)$') { $rawSeen=($rawSeen -replace ' ','T')+'Z' }
                $parsedSeen=[DateTimeOffset]::MinValue
                if ([DateTimeOffset]::TryParse($rawSeen,[ref]$parsedSeen) -and ($Now - $parsedSeen.UtcDateTime).TotalMinutes -lt 5) {
                    $isRecentlyOnline=$true
                }
            }
            if ($isRecentlyOnline) {
                $state='profile_still_online'
            } elseif ($activeDirectories.ContainsKey($p.directory)) {
                # Never treat heartbeat absence alone as proof the Brave window is closed.
                $state='profile_window_possibly_open'
            }
        }
        [pscustomobject]@{id=$p.id;directory=$p.directory;state=$state}
    }
}


# A recovery attempt is charged before launching any window. Invalid, future
# or unreadable local state blocks automated recovery instead of resetting it.
function Get-AutoFlowBraveRecoveryState {
    param($Previous,[DateTime]$Now,[int]$CooldownMinutes=20)
    if ($null -eq $Previous) { return 'eligible' }
    if ($Previous.version -ne 1 -or $Previous.attemptAt -isnot [string]) { return 'recovery_state_invalid' }
    $last=[DateTimeOffset]::MinValue
    if (-not [DateTimeOffset]::TryParse($Previous.attemptAt,[ref]$last)) { return 'recovery_state_invalid' }
    if ($last.UtcDateTime -gt $Now) { return 'recovery_state_invalid' }
    if (($Now-$last.UtcDateTime).TotalMinutes -lt $CooldownMinutes) { return 'recovery_cooldown' }
    return 'eligible'
}
