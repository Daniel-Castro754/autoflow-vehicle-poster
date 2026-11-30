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
        if ($account.Count -eq 1 -and $null -ne $account[0].PSObject.Properties['activeCommands'] -and $null -ne $account[0].activeCommands) {
            $activeCommands=[int]$account[0].activeCommands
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
        elseif ($Recovery -and $IndividualProfileRecovery) {
            $seenProp=$account[0].PSObject.Properties['lastSeenAt']
            if ($null -ne $seenProp -and $seenProp.Value -is [string] -and $seenProp.Value.Trim().Length -gt 0) {
                $rawSeen=$seenProp.Value.Trim()
                if ($rawSeen -notmatch '(?:Z|[+-]\d\d:\d\d)$') { $rawSeen=($rawSeen -replace ' ','T')+'Z' }
                $parsedSeen=[DateTimeOffset]::MinValue
                if ([DateTimeOffset]::TryParse($rawSeen,[ref]$parsedSeen) -and ($Now - $parsedSeen.UtcDateTime).TotalMinutes -lt 5) {
                    $state='profile_still_online'
                }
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
