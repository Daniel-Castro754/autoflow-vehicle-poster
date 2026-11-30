#requires -version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$root=Join-Path $PSScriptRoot '..'
foreach ($file in @('brave-startup-policy.ps1','start-brave-session.ps1','install-brave-startup-task.ps1','install-brave-recovery-task.ps1')) {
    $tokens=$null; $errors=$null
    [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path (Join-Path $root 'scripts') $file),[ref]$tokens,[ref]$errors)
    if ($errors.Count -ne 0) { throw ('Sintaxe invalida: '+$file+' '+($errors -join '; ')) }
}
. (Join-Path (Join-Path $root 'scripts') 'brave-startup-policy.ps1')
$config='{"version":1,"organizationId":1,"profiles":[{"id":1,"name":"Alpha","directory":"Default","enabled":true},{"id":2,"name":"Beta","directory":"Profile 1","enabled":true},{"id":3,"name":"Gamma","directory":"Profile 2","enabled":false}]}' | ConvertFrom-Json
$local='{"profile":{"info_cache":{"Default":{"name":"Alpha"},"Profile 1":{"name":"Beta"},"Profile 2":{"name":"Gamma"}}}}' | ConvertFrom-Json
$snapshot='{"organizationCount":1,"organizationId":1,"policy":{"managed":0,"enabled":0,"revision":1},"accounts":[{"id":1,"browserProfile":"Alpha","platform":"facebook","status":"connected","paused":0,"ownerActive":1,"mode":"supervised","active":0,"review":0},{"id":2,"browserProfile":"Beta","platform":"facebook","status":"connected","paused":0,"ownerActive":1,"mode":"supervised","active":0,"review":2},{"id":3,"browserProfile":"Gamma","platform":"facebook","status":"connected","paused":0,"ownerActive":1,"mode":"supervised","active":0,"review":0}]}' | ConvertFrom-Json
function Assert-States($expected) {
    $actual=@(Get-AutoFlowBravePlan $config $local $snapshot | ForEach-Object {$_.state}) -join ','
    if ($actual -cne $expected) { throw ('Plano inesperado: '+$actual) }
}
Assert-States 'eligible,execution_or_review,disabled'
$snapshot.policy.managed=1
Assert-States 'central_disabled,execution_or_review,disabled'
$snapshot.policy.enabled=1
Assert-States 'eligible,execution_or_review,disabled'
$snapshot.accounts[0].mode='disabled'
Assert-States 'central_profile_disabled,execution_or_review,disabled'
$snapshot.accounts[0].mode='supervised'
$snapshot.accounts[0].ownerActive=0
Assert-States 'central_profile_disabled,execution_or_review,disabled'
$snapshot.accounts[0].ownerActive=1
$snapshot.policy.managed=0
$recovery=@(Get-AutoFlowBravePlan $config $local $snapshot -Recovery | ForEach-Object {$_.state}) -join ','
if ($recovery -cne 'central_management_required,execution_or_review,disabled') { throw 'Recuperacao em modo legado aceita.' }
$snapshot.policy.managed=1
$recovery=@(Get-AutoFlowBravePlan $config $local $snapshot -Recovery | ForEach-Object {$_.state}) -join ','
if ($recovery -cne 'eligible,execution_or_review,disabled') { throw 'Plano gerenciado incorreto.' }
$snapshot.policy.managed=0
function Assert-RecoveryFirst($expected) {
    $actual=@(Get-AutoFlowBravePlan $config $local $snapshot -Recovery)
    if ($actual[0].state -cne $expected -or $actual[1].state -cne 'execution_or_review' -or $actual[2].state -cne 'disabled') {
        throw ('Plano de recuperacao inesperado: '+($actual.state -join ','))
    }
}
$config | Add-Member -NotePropertyName legacyRecovery -NotePropertyValue $true
$snapshot | Add-Member -NotePropertyName legacyAutopilot -NotePropertyValue 1
Assert-RecoveryFirst 'consumer_not_confirmed_enabled'
$snapshot.accounts[0] | Add-Member -NotePropertyName lastConsumerAutoRun -NotePropertyValue 1
Assert-RecoveryFirst 'eligible'
$snapshot.accounts[0].lastConsumerAutoRun=0
Assert-RecoveryFirst 'consumer_not_confirmed_enabled'
$snapshot.accounts[0].lastConsumerAutoRun=$null
Assert-RecoveryFirst 'consumer_not_confirmed_enabled'
$snapshot.accounts[0].lastConsumerAutoRun=1
$snapshot.legacyAutopilot=0
Assert-RecoveryFirst 'legacy_autopilot_disabled'
$snapshot.legacyAutopilot=1
$snapshot.accounts[0].ownerActive=0
Assert-RecoveryFirst 'legacy_owner_inactive'
$snapshot.accounts[0].ownerActive=1
$snapshot.accounts[0].paused=1
Assert-RecoveryFirst 'server_paused'
$snapshot.accounts[0].paused=0
$snapshot.accounts[0].active=1
Assert-RecoveryFirst 'execution_or_review'
$snapshot.accounts[0].active=0
$snapshot.policy.managed=1
$snapshot.policy.enabled=0
Assert-RecoveryFirst 'central_disabled'
$snapshot.policy.enabled=1
$snapshot.policy.managed=0
$config.legacyRecovery=$false
Assert-RecoveryFirst 'central_management_required'
$config.legacyRecovery='true'
$rejected=$false
try { Get-AutoFlowBravePlan $config $local $snapshot -Recovery | Out-Null } catch {$rejected=$true}
if (-not $rejected) { throw 'Opt-in textual aceito.' }
$config.legacyRecovery=$false
Write-Host 'OK: legacy recovery requires explicit opt-in, enabled consumer, active owner and autopilot.'
$now=[DateTime]::UtcNow
if ((Get-AutoFlowBraveRecoveryState $null $now) -cne 'eligible') { throw 'Primeira tentativa bloqueada.' }
$prior=[pscustomobject]@{version=1;attemptAt=$now.AddMinutes(-3).ToString('o')}
if ((Get-AutoFlowBraveRecoveryState $prior $now) -cne 'recovery_cooldown') { throw 'Cooldown ignorado.' }
$prior.attemptAt=$now.AddMinutes(-21).ToString('o')
if ((Get-AutoFlowBraveRecoveryState $prior $now) -cne 'eligible') { throw 'Cooldown nao expirou.' }
$prior.attemptAt=$now.AddMinutes(1).ToString('o')
if ((Get-AutoFlowBraveRecoveryState $prior $now) -cne 'recovery_state_invalid') { throw 'Timestamp futuro aceito.' }

$snapshot.accounts[0].paused=1
Assert-States 'server_paused,execution_or_review,disabled'
$snapshot.accounts[0].paused=0; $snapshot.accounts[0].active=1
Assert-States 'execution_or_review,execution_or_review,disabled'
$snapshot.accounts[0].active=0; $snapshot.accounts[0].status='not_connected'
Assert-States 'connection_unconfirmed,execution_or_review,disabled'
$snapshot.accounts[0].status='connected'; $local.profile.info_cache.Default.name='Other'
Assert-States 'mapping_unconfirmed,execution_or_review,disabled'
$local.profile.info_cache.Default.name='Alpha'; $snapshot.accounts[0].browserProfile='Other'
Assert-States 'mapping_unconfirmed,execution_or_review,disabled'
$snapshot.accounts[0].browserProfile='Alpha'; $snapshot.organizationCount=2
$rejected=$false
try { Get-AutoFlowBravePlan $config $local $snapshot | Out-Null } catch {$rejected=$true}
if (-not $rejected) { throw 'Multiplas organizacoes aceitas.' }
$snapshot.organizationCount=1; $config.profiles[1].directory='Default'
$rejected=$false
try { Get-AutoFlowBravePlan $config $local $snapshot | Out-Null } catch {$rejected=$true}
if (-not $rejected) { throw 'Diretorio duplicado aceito.' }
$config.profiles[1].directory='..\Other'
$rejected=$false
try { Get-AutoFlowBravePlan $config $local $snapshot | Out-Null } catch {$rejected=$true}
if (-not $rejected) { throw 'Diretorio inseguro aceito.' }

# Central active command fencing and safe individual profile recovery
$config.profiles[1].directory='Profile 1'
$snapshot.policy.managed=1; $snapshot.policy.enabled=1
$snapshot.accounts[0] | Add-Member -NotePropertyName activeCommands -NotePropertyValue 1 -Force
Assert-States 'execution_or_review,execution_or_review,disabled'
$snapshot.accounts[0].activeCommands=0
$snapshot.accounts[0] | Add-Member -NotePropertyName lastSeenAt -NotePropertyValue $now.AddMinutes(-2).ToString('o') -Force
$indivOnline=@(Get-AutoFlowBravePlan $config $local $snapshot -Recovery -TargetProfileId 1 -IndividualProfileRecovery -Now $now | ForEach-Object {$_.state}) -join ','
if ($indivOnline -cne 'profile_still_online,not_targeted,not_targeted') { throw ('Perfil online deveria bloquear recuperacao individual: '+$indivOnline) }
$snapshot.accounts[0].lastSeenAt=$now.AddMinutes(-10).ToString('o')
$indivOffline=@(Get-AutoFlowBravePlan $config $local $snapshot -Recovery -TargetProfileId 1 -IndividualProfileRecovery -Now $now | ForEach-Object {$_.state}) -join ','
if ($indivOffline -cne 'eligible,not_targeted,not_targeted') { throw ('Perfil offline seguro deveria ser elegivel para recuperacao individual: '+$indivOffline) }
$unknownRejected=$false
try { Get-AutoFlowBravePlan $config $local $snapshot -Recovery -TargetProfileId 99 -IndividualProfileRecovery -Now $now | Out-Null } catch {$unknownRejected=$true}
if (-not $unknownRejected) { throw 'TargetProfileId desconhecido aceito.' }
Write-Host 'OK: Brave plan, explicit opt-in, active command fencing, safe individual recovery, mappings, tenant boundary, pause and unresolved work; no browser launched.'
