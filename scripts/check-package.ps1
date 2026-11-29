# Package contents check (D66, acceptance criterion 3): both platform .vsix files carry only
# what the extension needs at runtime. A new packaged file has to be added here on purpose.
# Used by ci.yml and release.yml (D69). Exits with 1 and one ::error:: line per bad file.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-package.ps1

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$allowed = '^extension/(changelog\.md|LICENSE\.txt|package\.json|package\.nls\.json|readme\.md|scripts/(reporter|alert)\.ps1|media/(icon\.png|[\w-]+\.svg|walkthrough/[\w-]+\.md)|out/src/[\w/]+\.js)$'
$denied = '^extension/out/src/core/release\.js$'

$packages = @(Get-ChildItem out/projects-monitor-win32-*.vsix)
if ($packages.Count -ne 2) { Write-Output "::error::Expected 2 platform .vsix files in out/, found $($packages.Count)"; exit 1 }

$bad = @()
foreach ($vsix in $packages) {
  $zip = [IO.Compression.ZipFile]::OpenRead($vsix.FullName)
  try {
    $files = $zip.Entries | Where-Object { $_.FullName -like 'extension/*' -and $_.Name } | ForEach-Object FullName
    $bad += $files | Where-Object { $_ -notmatch $allowed -or $_ -match $denied } | ForEach-Object { "$($vsix.Name): $_" }
    Write-Output "$($vsix.Name): $($files.Count) files"
  } finally { $zip.Dispose() }
}
if ($bad) { $bad | ForEach-Object { Write-Output "::error::Unexpected file in package: $_" }; exit 1 }
