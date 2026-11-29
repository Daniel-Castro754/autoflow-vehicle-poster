#requires -version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$root=Join-Path $PSScriptRoot '..'
foreach ($file in @('brave-startup-policy.ps1','start-brave-session.ps1','install-brave-startup-task.ps1')) {
    $tokens=$null; $errors=$null
    [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path (Join-Path $root 'scripts') $file),[ref]$tokens,[ref]$errors)
    if ($errors.Count -ne 0) { throw ('Sintaxe invalida: '+$file+' '+($errors -join '; ')) }
}
. (Join-Path (Join-Path $root 'scripts') 'brave-startup-policy.ps1')
$config='{"version":1,"organizationId":1,"profiles":[{"id":1,"name":"Alpha","directory":"Default","enabled":true},{"id":2,"name":"Beta","directory":"Profile 1","enabled":true},{"id":3,"name":"Gamma","directory":"Profile 2","enabled":false}]}' | ConvertFrom-Json
$local='{"profile":{"info_cache":{"Default":{"name":"Alpha"},"Profile 1":{"name":"Beta"},"Profile 2":{"name":"Gamma"}}}}' | ConvertFrom-Json
$snapshot='{"organizationCount":1,"organizationId":1,"accounts":[{"id":1,"browserProfile":"Alpha","platform":"facebook","status":"connected","paused":0,"active":0,"review":0},{"id":2,"browserProfile":"Beta","platform":"facebook","status":"connected","paused":0,"active":0,"review":2},{"id":3,"browserProfile":"Gamma","platform":"facebook","status":"connected","paused":0,"active":0,"review":0}]}' | ConvertFrom-Json
function Assert-States($expected) {
    $actual=@(Get-AutoFlowBravePlan $config $local $snapshot | ForEach-Object {$_.state}) -join ','
    if ($actual -cne $expected) { throw ('Plano inesperado: '+$actual) }
}
Assert-States 'eligible,execution_or_review,disabled'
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
Write-Host 'OK: Brave plan, explicit opt-in, mappings, tenant boundary, pause and unresolved work; no browser launched.'
