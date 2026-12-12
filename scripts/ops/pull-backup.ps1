# Run on a Windows recovery host. Restic receives a binary SSH stream. No plaintext
# archive is staged and the server never receives the repository key.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$')][string]$Source,
    [string]$Vault = "$HOME\ChisaBotBackups",
    [ValidateSet('Pull','Check','List','Restore')][string]$Action = 'Pull',
    [ValidatePattern('^[a-f0-9]{8,64}$')][string]$Snapshot,
    [string]$RestoreTo
)
$ErrorActionPreference = 'Stop'
$Vault = (Resolve-Path -LiteralPath $Vault).ProviderPath
$Repo = Join-Path $Vault 'repo'
$Key = Join-Path $Vault 'key.dpapi'
$Bin = Join-Path $Vault 'restic.exe'
$SSH = "$env:SystemRoot\System32\OpenSSH\ssh.exe"
$Options = @('-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','UpdateHostKeys=no',
    '-o','ForwardAgent=no','-o','ClearAllForwardings=yes','-o','ConnectTimeout=15',
    '-o','ServerAliveInterval=20','-o','ServerAliveCountMax=4',$Source)
$Root = '/opt/chisabot-backups/full'
$State = '/opt/chisabot-updater/backup-state.mjs'
function Invoke-BackupSource([string]$Command) {
    $response = & $SSH @Options $Command
    if ($LASTEXITCODE -ne 0) { throw "Backup source failed ($LASTEXITCODE)" }
    $response
}
function Invoke-Vault([string[]]$Arguments) {
    $output = & $Bin --no-cache -r $Repo @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Restic $($Arguments[0]) failed ($LASTEXITCODE)" }
    $output
}
function Test-RestoredBatch([string]$Id, [string]$Completed, [int]$Expected) {
    # Read back the entire encrypted stream. bsdtar extracts just the inventory
    # to a pipe, and rejects malformed or truncated archives.
    $reader = New-Object System.Diagnostics.Process
    $reader.StartInfo.FileName = $Bin
    $reader.StartInfo.Arguments = "--no-cache -r `"$Repo`" dump $Id /instance.tar"
    $reader.StartInfo.UseShellExecute = $false
    $reader.StartInfo.RedirectStandardOutput = $true
    $tar = New-Object System.Diagnostics.Process
    $tar.StartInfo.FileName = "$env:SystemRoot\System32\tar.exe"
    $tar.StartInfo.Arguments = '-xOf - ./backup-manifest.json'
    $tar.StartInfo.UseShellExecute = $false
    $tar.StartInfo.RedirectStandardInput = $true
    $tar.StartInfo.RedirectStandardOutput = $true
    $tar.StartInfo.EnvironmentVariables.Remove('RESTIC_PASSWORD')
    try {
        [void]$tar.Start()
        $inventory = $tar.StandardOutput.ReadToEndAsync()
        [void]$reader.Start()
        try { $reader.StandardOutput.BaseStream.CopyTo($tar.StandardInput.BaseStream) }
        finally { $tar.StandardInput.Close() }
        $reader.WaitForExit()
        $tar.WaitForExit()
        if ($reader.ExitCode -or $tar.ExitCode) { throw 'Snapshot readback failed' }
        $manifest = $inventory.Result | ConvertFrom-Json
        if ($manifest.kind -ne 'full' -or $manifest.state -ne 'complete' -or
            $manifest.completedAt -ne $Completed -or $manifest.artifacts.Count -ne $Expected) {
            throw 'Snapshot inventory mismatch'
        }
    } finally {
        foreach ($child in @($reader,$tar)) {
            if ($child.StartTime -and !$child.HasExited) { $child.Kill() }
            $child.Dispose()
        }
    }
}

Add-Type -AssemblyName System.Security
$lock = [IO.File]::Open("$Vault\pull.lock",'OpenOrCreate','ReadWrite','None')
try {
    if (!(Test-Path -LiteralPath $Key)) {
        if ((Test-Path -LiteralPath $Repo) -or $Action -ne 'Pull') { throw 'Existing repository key required' }
        $bytes = New-Object byte[] 32
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        try {
            $rng.GetBytes($bytes)
            [IO.File]::WriteAllBytes($Key,[Security.Cryptography.ProtectedData]::Protect($bytes,$null,'CurrentUser'))
        } finally { $rng.Dispose(); [Array]::Clear($bytes,0,$bytes.Length) }
    }
    $env:RESTIC_PASSWORD = [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect(
        [IO.File]::ReadAllBytes($Key),$null,'CurrentUser'))
    if ($Action -eq 'Check') { Invoke-Vault @('check','--read-data'); return }
    if ($Action -eq 'List') { Invoke-Vault @('snapshots','--tag','chisabot-full'); return }
    if ($Action -eq 'Restore') {
        if (!$Snapshot -or !$RestoreTo -or (Test-Path -LiteralPath $RestoreTo)) {
            throw 'Restore requires a snapshot and a new, private destination'
        }
        Invoke-Vault @('restore',$Snapshot,'--target',$RestoreTo,'--verify')
        return
    }
    if (!(Test-Path -LiteralPath $Repo)) { Invoke-Vault @('init') | Out-Null }
    $status = Invoke-BackupSource "node $State status $Root 30" | ConvertFrom-Json
    if (!$status.ok -or !$status.artifacts) { throw 'No current, complete backup' }
    $findBatch = @'
const fs=require("fs");
for(const d of fs.readdirSync(".")){
 if(!/^full-backup-\d{8}T\d{6}Z-\d+$/.test(d)||!fs.lstatSync(d).isDirectory())continue;
 const f=d+"/backup-manifest.json";
 if(!fs.existsSync(f))continue;
 const m=JSON.parse(fs.readFileSync(f,"utf8"));
 if(m.completedAt===process.argv[2]&&m.state==="complete"&&m.kind==="full"){
  console.log(d,m.artifacts.reduce((n,a)=>n+a.bytes,0));
 }
}
'@
    $date = ([datetimeoffset]$status.completedAt).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    $batch = $findBatch | & $SSH @Options "cd $Root && node - $date"
    if ($LASTEXITCODE) { throw 'Backup inventory unavailable' }
    if ($batch -isnot [string] -or $batch -notmatch '^(full-backup-\d{8}T\d{6}Z-\d+) ([0-9]+)$') {
        throw 'No unique backup matches the verified inventory'
    }
    $job = $Matches[1]
    $size = [long]$Matches[2]
    $existing = @(Invoke-Vault @('snapshots','--json','--tag',"chisabot-full,$job") | ConvertFrom-Json | ForEach-Object { $_ } | Where-Object { $_.id })
    if ($existing.Count) {
        $id = $existing[-1].id
        if ($status.offsite -eq 'ready') { Write-Output "Already protected $date"; return }
    } else {
        $disk = New-Object IO.DriveInfo([IO.Path]::GetPathRoot($Vault))
        if ($disk.AvailableFreeSpace -lt (51GB + 1.1 * $size)) { throw 'Insufficient recovery volume headroom' }
        $stream = "cd $Root/$job && exec nice -n 10 tar --sort=name --exclude=./offsite-receipt.json -cf - ."
        $argsList = @('backup','--json','--tag','chisabot-full','--tag',$job,'--stdin-filename','instance.tar',
            '--stdin-from-command','--',$SSH) + $Options + @($stream)
        $summary = Invoke-Vault $argsList | ForEach-Object { $_ | ConvertFrom-Json } | Where-Object { $_.message_type -eq 'summary' }
        $id = $summary.snapshot_id
        if ($summary.total_bytes_processed -lt $size) { throw 'Incomplete backup stream' }
    }
    if ($id -notmatch '^[a-f0-9]{64}$') { throw 'Missing snapshot ID' }
    Test-RestoredBatch $id $date $status.artifacts
    $receipt = @{message_type='summary';snapshot_id=$id} | ConvertTo-Json -Compress
    $receipt | & $SSH @Options "node $State offsite-receipt $Root/$job /dev/stdin && node $State status $Root 30 --require-offsite"
    if ($LASTEXITCODE) { throw 'Receipt verification failed' }
    # This dedicated repository retains three verified batches, even when the
    # recovery computer was offline for several days. Never expire by age.
    Invoke-Vault @('forget','--tag','chisabot-full','--keep-last','3','--prune','--max-repack-size','512M') | Out-Null
} finally {
    Remove-Item Env:RESTIC_PASSWORD -ErrorAction SilentlyContinue
    $lock.Dispose()
}
