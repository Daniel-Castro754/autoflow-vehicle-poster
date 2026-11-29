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
# Verify the real argument vector, not arbitrary strings such as
# $ErrorActionPreference='Stop' (PowerShell regex matching ignores case).
$backupRoot=Join-Path $project 'backups with spaces'
$actual=@(Get-AutoFlowBackupDockerArgs $project $backupRoot)
$expected=@('--context','desktop-linux','compose','-f',(Join-Path $project 'compose.yaml'),
    '--project-directory',$project,'run','--rm','--no-deps','--pull','never','-T',
    '-v',"$($backupRoot):/app/backups",'--entrypoint','node','app','scripts/backup.mjs','create-json','/app/backups')
if ($actual.Count -ne $expected.Count) { throw 'Quantidade inesperada de argumentos Docker.' }
for ($i=0;$i -lt $expected.Count;$i++) {
    if ($actual[$i] -cne $expected[$i]) { throw ('Argumento Docker inesperado na posicao '+$i) }
}
# Check that the wrapper invokes the tested builder and splats its result.
if ($source -notmatch '(?m)^\s*\$argsForDocker=Get-AutoFlowBackupDockerArgs \$ProjectRoot \$BackupRoot\s*$' -or
    $source -notmatch '(?m)^\s*\$output=& \$docker\.Source @argsForDocker\s*$') {
    throw 'O script nao usa os argumentos Docker testados.'
}
$tokens=$null; $parseErrors=$null
$ast=[System.Management.Automation.Language.Parser]::ParseInput($source,[ref]$tokens,[ref]$parseErrors)
$probes=@($ast.FindAll({param($node) $node -is [System.Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq 'Invoke-LocalDocker'},$true))
if ($probes.Count -ne 3 -or $probes[0].CommandElements.Count -ne 2 -or
    $probes[1].CommandElements.Count -ne 2 -or $probes[2].CommandElements.Count -ne 2 -or $probes[0].CommandElements[1].Value -cnotmatch '^info --format ' -or
    $probes[1].CommandElements[1].Value -cnotmatch '^inspect --format .* autoflow-vehicle-poster
    throw 'Sondagem Docker inesperada.'
}
Write-Host 'OK: online backup syntax, safe destination, verified receipt and no stop/restart/restore command.'
 -or
    $probes[2].CommandElements[1].Value -cne 'image inspect --format "{{.Id}}" autoflow-vehicle-poster:local') {
    throw 'Sondagem Docker inesperada.'
}
Write-Host 'OK: online backup syntax, safe destination, verified receipt and no stop/restart/restore command.'
