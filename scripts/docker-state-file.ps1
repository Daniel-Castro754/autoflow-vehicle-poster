#requires -version 5.1
# Callers serialize writers with the existing session mutex.
function Save-AutoFlowJsonAtomic {
    param([string]$Path,[string]$Json)
    $temp=$Path+'.tmp'
    $backup=$Path+'.previous'
    [System.IO.File]::WriteAllText($temp,$Json,[System.Text.UTF8Encoding]::new($false))
    if (Test-Path -LiteralPath $Path) {
        # Windows PowerShell 5.1 can bind $null as an empty string in
        # File.Replace. Supply an actual backup path on the same volume.
        [System.IO.File]::Replace($temp,$Path,$backup)
    } else {
        [System.IO.File]::Move($temp,$Path)
    }
}
