param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [ValidateSet("currentuser", "allusers")][string]$Mode = "currentuser"
)

$ErrorActionPreference = "Stop"
$appGuid = "dc7472ad-6d9e-53b4-9573-caff95c8eec5"
$softwareKey = "Software\$appGuid"
$uninstallKey = "Software\Microsoft\Windows\CurrentVersion\Uninstall\$appGuid"
$installDir = Join-Path $env:RUNNER_TEMP "chisabot-smoke-install-$Mode"
if (Test-Path $installDir) { Remove-Item -Recurse -Force $installDir }

if ($Mode -eq "currentuser") {
  $hive = "HKCU:"
  $otherHive = "HKLM:"
} else {
  $hive = "HKLM:"
  $otherHive = "HKCU:"
}

$install = Start-Process -FilePath $Installer -ArgumentList "/S", "/$Mode", "/D=$installDir" -Wait -PassThru
if ($install.ExitCode -ne 0) { throw "NSIS installer exited with $($install.ExitCode)" }

$exe = Join-Path $installDir "ChisaBot.exe"
if (-not (Test-Path $exe)) { throw "Installed executable missing: $exe" }

$uninstaller = Get-ChildItem $installDir -Filter "Uninstall*.exe" | Select-Object -First 1
if (-not $uninstaller) { throw "Uninstaller missing in $installDir" }

if (-not (Test-Path "$hive\$softwareKey")) { throw "Install registry key missing ($Mode): $hive\$softwareKey" }
$installLocation = (Get-ItemProperty -Path "$hive\$softwareKey" -Name InstallLocation).InstallLocation
if ($installLocation -ne $installDir) { throw "InstallLocation mismatch ($Mode): $installLocation != $installDir" }
if (-not (Test-Path "$hive\$uninstallKey")) { throw "Uninstall registry key missing ($Mode): $hive\$uninstallKey" }
$uninstallString = (Get-ItemProperty -Path "$hive\$uninstallKey" -Name UninstallString).UninstallString
if ($uninstallString -notmatch "/$Mode") { throw "UninstallString missing /$Mode ($Mode): $uninstallString" }
if (Test-Path "$otherHive\$softwareKey") { throw "Unexpected install registry key in $otherHive ($Mode)" }
if (Test-Path "$otherHive\$uninstallKey") { throw "Unexpected uninstall registry key in $otherHive ($Mode)" }

$uninstall = Start-Process -FilePath $uninstaller.FullName -ArgumentList "/S", "/$Mode" -Wait -PassThru
if ($uninstall.ExitCode -ne 0) { throw "NSIS uninstaller exited with $($uninstall.ExitCode)" }
Start-Sleep -Seconds 2
if (Test-Path $exe) { throw "Executable still present after uninstall: $exe" }
if (Test-Path "$hive\$uninstallKey") { throw "Uninstall registry key still present after uninstall ($Mode)" }
if (Test-Path "$hive\$softwareKey") { throw "Install registry key still present after uninstall ($Mode)" }

Write-Host "Windows installer smoke ok ($Mode)"
