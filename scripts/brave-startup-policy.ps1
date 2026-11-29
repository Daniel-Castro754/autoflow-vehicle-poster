#requires -version 5.1
# Pure validation and planning. No browser state or account is mutated.
function Get-AutoFlowBravePlan {
    param($Config,$LocalState,$Snapshot)
    if ($Config.version -ne 1 -or ($Config.organizationId -isnot [int] -and $Config.organizationId -isnot [long]) -or $Config.organizationId -lt 1 -or
        $Config.profiles -isnot [array] -or $Config.profiles.Count -lt 1 -or $Config.profiles.Count -gt 4) {
        throw 'Configuracao Brave invalida.'
    }
    if ($Snapshot.organizationCount -ne 1 -or $Snapshot.organizationId -ne $Config.organizationId -or
        $Snapshot.accounts -isnot [array] -or $Snapshot.accounts.Count -gt 250) {
        throw 'Organizacao ou inventario de contas nao confirmado.'
    }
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
    foreach ($p in $Config.profiles) {
        $local=$LocalState.profile.info_cache.PSObject.Properties[$p.directory]
        $account=@($Snapshot.accounts | Where-Object { $_.id -eq $p.id })
        $state='eligible'
        if (-not $p.enabled) { $state='disabled' }
        elseif ($null -eq $local -or $local.Value.name -cne $p.name -or $account.Count -ne 1 -or
            $account[0].browserProfile -cne $p.name -or $account[0].platform -cne 'facebook') { $state='mapping_unconfirmed' }
        elseif ($account[0].active -ne 0 -or $account[0].review -ne 0) { $state='execution_or_review' }
        elseif ($account[0].paused -ne 0) { $state='server_paused' }
        elseif ($account[0].status -cne 'connected') { $state='connection_unconfirmed' }
        [pscustomobject]@{id=$p.id;directory=$p.directory;state=$state}
    }
}
