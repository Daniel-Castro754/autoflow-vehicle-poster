#requires -version 5.1
function Invoke-LocalDocker([string]$Arguments) {
    $docker=Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue
    if (-not $docker) { return @{Ok=$false;Output=''} }
    $p=New-Object System.Diagnostics.Process
    $p.StartInfo.FileName=$docker.Source
    $p.StartInfo.Arguments='--context desktop-linux '+$Arguments
    $p.StartInfo.UseShellExecute=$false
    $p.StartInfo.CreateNoWindow=$true
    $p.StartInfo.RedirectStandardOutput=$true
    $p.StartInfo.RedirectStandardError=$true
    try {
        [void]$p.Start()
        $stdout=$p.StandardOutput.ReadToEndAsync()
        $stderr=$p.StandardError.ReadToEndAsync()
        if (-not $p.WaitForExit(10000)) {
            # Kill only the CLI process started here, never Docker Desktop or a container.
            try { $p.Kill() } catch {}
            return @{Ok=$false;Output=''}
        }
        if (-not $stdout.Wait(1000) -or -not $stderr.Wait(1000)) { return @{Ok=$false;Output=''} }
        return @{Ok=($p.ExitCode -eq 0);Output=$stdout.Result.Trim()}
    } finally { $p.Dispose() }
}
