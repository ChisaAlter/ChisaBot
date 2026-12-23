param(
  [Parameter(Mandatory = $true)][string]$Installer
)

$ErrorActionPreference = "Stop"
$installDir = Join-Path $env:RUNNER_TEMP "chisabot-smoke-install"
if (Test-Path $installDir) { Remove-Item -Recurse -Force $installDir }

$install = Start-Process -FilePath $Installer -ArgumentList "/S", "/D=$installDir" -Wait -PassThru
if ($install.ExitCode -ne 0) { throw "NSIS installer exited with $($install.ExitCode)" }

$exe = Join-Path $installDir "ChisaBot.exe"
if (-not (Test-Path $exe)) { throw "Installed executable missing: $exe" }

$uninstaller = Get-ChildItem $installDir -Filter "Uninstall*.exe" | Select-Object -First 1
if (-not $uninstaller) { throw "Uninstaller missing in $installDir" }

$uninstall = Start-Process -FilePath $uninstaller.FullName -ArgumentList "/S" -Wait -PassThru
if ($uninstall.ExitCode -ne 0) { throw "NSIS uninstaller exited with $($uninstall.ExitCode)" }
Start-Sleep -Seconds 2
if (Test-Path $exe) { throw "Executable still present after uninstall: $exe" }

Write-Host "Windows installer smoke ok"
