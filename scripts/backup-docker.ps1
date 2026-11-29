#requires -version 5.1
[CmdletBinding()]
param([string]$ProjectRoot="",[string]$BackupRoot="",[switch]$Status)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'docker-local-cli.ps1')
. (Join-Path $PSScriptRoot 'docker-startup-policy.ps1')
. (Join-Path $PSScriptRoot 'docker-state-file.ps1')
. (Join-Path $PSScriptRoot 'docker-backup-policy.ps1')
if (-not $ProjectRoot) { $ProjectRoot=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path }
$ProjectRoot=[System.IO.Path]::GetFullPath($ProjectRoot)
if (-not $BackupRoot) { $BackupRoot=Join-Path $ProjectRoot 'backups' }
$BackupRoot=[System.IO.Path]::GetFullPath($BackupRoot)
Assert-AutoFlowBackupRoot $ProjectRoot $BackupRoot
$composePath=Join-Path $ProjectRoot 'compose.yaml'
$dataPath=Join-Path $ProjectRoot 'data'
if (-not (Test-Path -LiteralPath $composePath -PathType Leaf) -or
    -not (Test-Path -LiteralPath (Join-Path $dataPath 'autoflow.db') -PathType Leaf)) { throw 'Instalacao principal ausente.' }
$dir=Join-Path $env:LOCALAPPDATA 'AutoFlow'
$statusPath=Join-Path $dir 'docker-backup-status.json'
$successPath=Join-Path $dir 'docker-backup-last-verified.json'
if ($Status) {
    foreach ($item in @($statusPath,$successPath)) {
        if (Test-Path -LiteralPath $item -PathType Leaf) { Get-Content -LiteralPath $item -Raw -Encoding UTF8 }
    }
    return
}
$mutex=New-Object System.Threading.Mutex($false,'Local\AutoFlowDockerBackup')
$locked=$false
try {
    try { $locked=$mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $locked=$true }
    if (-not $locked) { throw 'Backup ja em andamento.' }
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $started=[DateTime]::UtcNow.ToString('o')
    try {
        Save-AutoFlowJsonAtomic $statusPath ([pscustomobject]@{version=1;state='running';startedAt=$started}|ConvertTo-Json -Compress)
        if (Test-Path -LiteralPath (Join-Path $dir 'docker-maintenance.flag')) { throw 'Manutencao ativa.' }
        $engine=Invoke-LocalDocker 'info --format "{{.ServerVersion}}"'
        if (-not $engine.Ok) { throw 'Docker local indisponivel.' }
        $inspect=Invoke-LocalDocker 'inspect --format "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{index .Config.Labels \"com.docker.compose.project\"}}|{{index .Config.Labels \"com.docker.compose.service\"}}|{{.HostConfig.RestartPolicy.Name}}" autoflow-vehicle-poster'
        if (-not $inspect.Ok -or (Get-AutoFlowStartupState $inspect.Output) -ne 'ready') { throw 'Container nao esta saudavel.' }
        # Compose run has no --no-build option. Require the existing local
        # image before invoking run, and never request a build or pull.
        $image=Invoke-LocalDocker 'image inspect --format "{{.Id}}" autoflow-vehicle-poster:local'
        if (-not $image.Ok -or $image.Output -cnotmatch '^sha256:[0-9a-f]{64}$') { throw 'Imagem local ausente ou invalida.' }
        New-Item -ItemType Directory -Force -Path $BackupRoot | Out-Null
        $docker=Get-Command docker.exe -CommandType Application -ErrorAction Stop
        # Use only the one-off backup invocation defined in the tested policy.
        $argsForDocker=Get-AutoFlowBackupDockerArgs $ProjectRoot $BackupRoot
        $output=& $docker.Source @argsForDocker
        if ($LASTEXITCODE -ne 0) { throw 'Criacao/verificacao do backup falhou.' }
        $receipt=ConvertFrom-AutoFlowBackupReceipt ($output -join "\n")
        if (-not (Test-Path -LiteralPath (Join-Path (Join-Path $BackupRoot $receipt.backupId) 'manifest.json') -PathType Leaf)) {
            throw 'Copia confirmada nao localizada no destino.'
        }
        $json=$receipt|ConvertTo-Json -Compress
        Save-AutoFlowJsonAtomic $successPath $json
        Save-AutoFlowJsonAtomic $statusPath $json
        Write-Output $json
    } catch {
        Save-AutoFlowJsonAtomic $statusPath ([pscustomobject]@{version=1;state='failed';startedAt=$started;checkedAt=[DateTime]::UtcNow.ToString('o')}|ConvertTo-Json -Compress)
        throw 'Backup nao confirmado. Consulte a tarefa e preserve a ultima copia verificada.'
    }
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
