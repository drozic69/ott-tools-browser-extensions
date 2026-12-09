# OTT Monitor - updates the extension folder from GitHub.
# Run by hand (double-click update_extension.bat) or on a schedule (see README).
# The extension notices the new files by itself and reloads when no job is running.
param(
  [string]$Url  = 'https://github.com/drozic69/ott-tools-browser-extensions/archive/refs/heads/main.zip',
  [string]$Dest = $PSScriptRoot
)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$tmp = Join-Path $env:TEMP ('ott-monitor-update-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  $zip = Join-Path $tmp 'src.zip'
  Invoke-WebRequest -Uri $Url -OutFile $zip -UseBasicParsing
  Expand-Archive -Path $zip -DestinationPath (Join-Path $tmp 'x') -Force
  # find the folder that holds the extension (its manifest.json says "OTT Monitor")
  $src = Get-ChildItem -Path (Join-Path $tmp 'x') -Recurse -Filter manifest.json |
    Where-Object { (Get-Content $_.FullName -Raw) -match '"name"\s*:\s*"OTT Monitor"' } |
    Select-Object -First 1
  if (-not $src) { throw 'No OTT Monitor extension folder found in the download.' }
  $new = (Get-Content $src.FullName -Raw | ConvertFrom-Json).version
  $cur = (Get-Content (Join-Path $Dest 'manifest.json') -Raw | ConvertFrom-Json).version
  if ([version]$new -le [version]$cur) { Write-Host "Already up to date ($cur)."; return }
  # copy everything except this script (it may be running)
  robocopy $src.DirectoryName $Dest /E /XF update_extension.ps1 update_extension.bat /NFL /NDL /NJH /NJS | Out-Null
  Write-Host "Updated $cur -> $new. The extension reloads itself within an hour (or press Reload in the extensions page)."
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
