#requires -version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$root=Join-Path $PSScriptRoot '..'
foreach ($file in @('docker-backup-policy.ps1','backup-docker.ps1','install-backup-task.ps1')) {
    $tokens=$null; $parseErrors=$null
    [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path (Join-Path $root 'scripts') $file),[ref]$tokens,[ref]$parseErrors)
    if ($parseErrors.Count -ne 0) { throw ('Sintaxe invalida: '+$file) }
}
. (Join-Path (Join-Path $root 'scripts') 'docker-backup-policy.ps1')
$project=Join-Path ([System.IO.Path]::GetTempPath()) 'autoflow-test'
Assert-AutoFlowBackupRoot $project (Join-Path $project 'backups')
foreach ($path in @((Join-Path $project 'data'),(Join-Path $project 'data\backups'),(Join-Path $project 'worktrees\stage5\backups'))) {
    $rejected=$false
    try { Assert-AutoFlowBackupRoot $project $path } catch { $rejected=$true }
    if (-not $rejected) { throw 'Destino inseguro aceito.' }
}
$valid=[pscustomobject]@{
    ok=$true;integrity='verified';backupId='autoflow-backup-2026-01-01T00-00-00.000Z'
    createdAt=[DateTime]::UtcNow.ToString('o');databaseBytes=4096;imageCount=2;vaultIncluded=$true
}
$receipt=ConvertFrom-AutoFlowBackupReceipt ($valid|ConvertTo-Json -Compress)
if ($receipt.state -ne 'verified' -or $receipt.backupId -ne $valid.backupId -or $receipt.imageCount -ne 2) { throw 'Recibo incorreto.' }
foreach ($invalid in @('{bad','{}','{"ok":true}',('x'*4097))) {
    $rejected=$false
    try { ConvertFrom-AutoFlowBackupReceipt $invalid | Out-Null } catch { $rejected=$true }
    if (-not $rejected) { throw 'Resposta invalida aceita.' }
}
$valid.backupId='../data'
$rejected=$false
try { ConvertFrom-AutoFlowBackupReceipt ($valid|ConvertTo-Json -Compress) | Out-Null } catch { $rejected=$true }
if (-not $rejected) { throw 'Identificador inseguro aceito.' }
$source=Get-Content -LiteralPath (Join-Path (Join-Path $root 'scripts') 'backup-docker.ps1') -Raw
if ($source -notmatch "'create-json'" -or $source -match "'(stop|restart|up|restore|start)'") { throw 'Comando Docker inesperado.' }
Write-Host 'OK: online backup syntax, safe destination, verified receipt and no stop/restart/restore command.'
