#requires -version 5.1
[CmdletBinding()]
param([switch]$CheckOnly,[ValidateRange(15,480)][int]$WaitSeconds=240)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'docker-startup-policy.ps1')
$root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (-not (Test-Path -LiteralPath (Join-Path $root 'compose.yaml') -PathType Leaf)) { throw 'Compose ausente.' }
if (-not (Test-Path -LiteralPath (Join-Path $root 'data\autoflow.db') -PathType Leaf)) { throw 'Banco da instalacao principal ausente.' }
$logDir=Join-Path $env:LOCALAPPDATA 'AutoFlow'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logPath=Join-Path $logDir 'docker-session.log'
function Write-StartupLog([string]$Message) {
    if ((Test-Path -LiteralPath $logPath) -and (Get-Item -LiteralPath $logPath).Length -ge 262144) {
        Move-Item -LiteralPath $logPath -Destination ($logPath+'.1') -Force
    }
    $line=('{0:o} {1}' -f [DateTime]::UtcNow,$Message)
    Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8
    Write-Host $line
}
. (Join-Path $PSScriptRoot 'docker-local-cli.ps1')
$mutex=New-Object System.Threading.Mutex($false,'Local\AutoFlowDockerSessionStartup')
$locked=$false
try {
    try { $locked=$mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $locked=$true }
    if (-not $locked) { Write-Host 'Inicializacao ja em andamento.'; exit 0 }
    $deadline=[DateTime]::UtcNow.AddSeconds($WaitSeconds)
    $engine=Invoke-LocalDocker 'info --format "{{.ServerVersion}}"'
    if (-not $engine.Ok -and -not $CheckOnly) {
        if (Test-Path -LiteralPath (Join-Path $logDir 'docker-maintenance.flag')) {
            Write-StartupLog 'Manutencao ativa; inicio do Docker Desktop suspenso.'
            exit 2
        }
        $desktop=Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
        if (-not (Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue)) {
            if (-not (Test-Path -LiteralPath $desktop -PathType Leaf)) { throw 'Docker Desktop nao encontrado no caminho padrao.' }
            if (Test-Path -LiteralPath (Join-Path $logDir 'docker-maintenance.flag')) { exit 2 }
            Start-Process -FilePath $desktop | Out-Null
            Write-StartupLog 'Docker Desktop solicitado.'
        }
    }
    $lastState=''
    do {
        $engine=Invoke-LocalDocker 'info --format "{{.ServerVersion}}"'
        $state='engine_unavailable'
        if ($engine.Ok) {
            $result=Invoke-LocalDocker 'inspect --format "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{index .Config.Labels \"com.docker.compose.project\"}}|{{index .Config.Labels \"com.docker.compose.service\"}}|{{.HostConfig.RestartPolicy.Name}}" autoflow-vehicle-poster'
            $state=if($result.Ok){Get-AutoFlowStartupState $result.Output}else{'container_unavailable'}
        }
        if ($state -ne $lastState) { Write-StartupLog ('Estado: '+$state); $lastState=$state }
        if ($state -eq 'ready') { exit 0 }
        # A manually stopped container is intentionally not started here.
        if ($state -in @('stopped','unexpected_container')) { exit 2 }
        if ($CheckOnly) { exit 1 }
        Start-Sleep -Seconds 5
    } while ([DateTime]::UtcNow -lt $deadline)
    Write-StartupLog 'Prazo de verificacao encerrado; nenhuma reinicializacao forcada.'
    exit 1
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
