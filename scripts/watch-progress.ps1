[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Label,
    [Parameter(Mandatory)][string]$Command,
    [string[]]$CommandArguments = @(),
    [string]$QuieraExe = (Join-Path $env:LOCALAPPDATA 'Quiera\quiera.exe'),
    [string]$Result
)

$progressId = [guid]::NewGuid().ToString('N')
$logFolder = Join-Path ([System.IO.Path]::GetTempPath()) 'Quiera-progress'
$null = New-Item -ItemType Directory -Path $logFolder -Force -ErrorAction Stop
$logFile = Join-Path $logFolder "$progressId.log"
[System.IO.File]::WriteAllText($logFile, '')
if (-not $Result) {
    $Result = $logFile
}

function Publish-Progress([string]$State, [string]$Detail) {
    if (-not (Test-Path -LiteralPath $QuieraExe -PathType Leaf)) { return }
    $process = $null
    try {
        $info = [System.Diagnostics.ProcessStartInfo]::new()
        $info.FileName = (Resolve-Path -LiteralPath $QuieraExe -ErrorAction Stop).ProviderPath
        $info.Arguments = '--progress'
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardInput = $true
        $payload = @{
            id = $progressId
            label = $Label
            state = $State
            detail = $Detail
            result = $Result
        } | ConvertTo-Json -Compress
        $process = [System.Diagnostics.Process]::Start($info)
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
        $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
        $process.StandardInput.Close()
        if (-not $process.WaitForExit(2500)) { $process.Kill() }
    } catch {
        Write-Verbose 'Quiera is unavailable. The command will run normally.'
    } finally {
        if ($process) { $process.Dispose() }
    }
}

Publish-Progress 'running' (Split-Path -Leaf $PWD.ProviderPath)
$exitCode = 1
try {
    $target = Get-Command -Name $Command -ErrorAction Stop | Select-Object -First 1
    & $target @CommandArguments 2>&1 | Tee-Object -FilePath $logFile
    $succeeded = $?
    if ($target.CommandType -eq 'Application' -or (-not $succeeded -and $LASTEXITCODE)) {
        $exitCode = $LASTEXITCODE
    } elseif ($succeeded) {
        $exitCode = 0
    }
} catch {
    $_ | Out-String | Add-Content -LiteralPath $logFile
    Write-Error -ErrorRecord $_ -ErrorAction Continue
} finally {
    if ($exitCode -eq 0) {
        Publish-Progress 'succeeded' 'Exit code 0'
    } else {
        Publish-Progress 'failed' "Exit code $exitCode"
    }
}
exit $exitCode
