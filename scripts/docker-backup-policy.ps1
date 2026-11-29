#requires -version 5.1
function Assert-AutoFlowBackupRoot {
    param([string]$ProjectRoot,[string]$BackupRoot)
    $project=[System.IO.Path]::GetFullPath($ProjectRoot).TrimEnd('\','/')
    $destination=[System.IO.Path]::GetFullPath($BackupRoot).TrimEnd('\','/')
    $data=Join-Path $project 'data'
    $comparison=[System.StringComparison]::OrdinalIgnoreCase
    if ($project -match '[\\/]worktrees[\\/]' -or $destination -match '[\\/]worktrees[\\/]') {
        throw 'Nao use worktrees de teste para backups de producao.'
    }
    if ($destination.Equals($data,$comparison) -or $destination.StartsWith($data+'\',$comparison)) {
        throw 'O destino do backup nao pode ser data ou uma subpasta de data.'
    }
}
function ConvertFrom-AutoFlowBackupReceipt {
    param([string]$Text)
    if ($Text.Length -gt 4096) { throw 'Resposta de backup excedeu o limite.' }
    try {
        $receipt=$Text | ConvertFrom-Json
        if ($receipt.ok -isnot [bool] -or -not $receipt.ok -or $receipt.integrity -cne 'verified' -or
            $receipt.backupId -isnot [string] -or $receipt.backupId -cnotmatch '^autoflow-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z$' -or
            $receipt.createdAt -isnot [string] -or $receipt.vaultIncluded -isnot [bool] -or
            ($receipt.databaseBytes -isnot [int] -and $receipt.databaseBytes -isnot [long]) -or $receipt.databaseBytes -le 0 -or
            ($receipt.imageCount -isnot [int] -and $receipt.imageCount -isnot [long]) -or $receipt.imageCount -lt 0) { throw 'invalid' }
        $created=[DateTimeOffset]::Parse($receipt.createdAt)
        if ($created.UtcDateTime -gt [DateTime]::UtcNow.AddMinutes(1)) { throw 'invalid' }
        return [pscustomobject]@{
            version=1; state='verified'; backupId=$receipt.backupId
            createdAt=$created.UtcDateTime.ToString('o'); checkedAt=[DateTime]::UtcNow.ToString('o')
            databaseBytes=$receipt.databaseBytes; imageCount=$receipt.imageCount; vaultIncluded=$receipt.vaultIncluded
        }
    } catch { throw 'Resposta de backup invalida; nao considere a tentativa concluida.' }
}

# Construct the exact one-off invocation without running Docker. Keep this
# shared by production and tests, rather than searching comments or 'Stop'.
function Get-AutoFlowBackupDockerArgs {
    param([string]$ProjectRoot,[string]$BackupRoot)
    Assert-AutoFlowBackupRoot $ProjectRoot $BackupRoot
    $composePath=Join-Path $ProjectRoot 'compose.yaml'
    $mount="$($BackupRoot):/app/backups"
    return @('--context','desktop-linux','compose','-f',$composePath,'--project-directory',$ProjectRoot,
        'run','--rm','--no-deps','--no-build','--pull','never','-T','-v',$mount,'--entrypoint','node',
        'app','scripts/backup.mjs','create-json','/app/backups')
}
