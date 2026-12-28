# Locates a static ffmpeg.exe binary and stages it at resources/bin/ffmpeg.exe
$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$TargetDir = Join-Path $RepoRoot "resources\bin"
$TargetFfmpeg = Join-Path $TargetDir "ffmpeg.exe"

if (-not (Test-Path $TargetDir)) {
    New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
}

if (Test-Path $TargetFfmpeg) {
    $len = (Get-Item $TargetFfmpeg).Length
    if ($len -gt 10MB) {
        Write-Host "[NoteForge] Static ffmpeg.exe already staged at $TargetFfmpeg ($len bytes)"
        exit 0
    }
}

$Candidates = @()

# 1. Prefer WinGet Gyan.FFmpeg static build
$wingetPkgs = Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages\Gyan.FFmpeg*\*\bin\ffmpeg.exe") -ErrorAction SilentlyContinue
if ($wingetPkgs) {
    $Candidates += $wingetPkgs | Sort-Object Length -Descending | ForEach-Object { $_.FullName }
}

# 2. Other WinGet FFmpeg packages (e.g. yt-dlp.FFmpeg)
$otherWinget = Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages\*FFmpeg*\*\bin\ffmpeg.exe") -ErrorAction SilentlyContinue
if ($otherWinget) {
    $Candidates += $otherWinget | Sort-Object Length -Descending | ForEach-Object { $_.FullName }
}

# 3. System PATH
$pathCmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
if ($pathCmd -and $pathCmd.Source) {
    $Candidates += $pathCmd.Source
}

# 4. Standard chocolatey/scoop/program files locations
$extraPaths = @(
    "C:\ffmpeg\bin\ffmpeg.exe",
    "C:\ProgramData\chocolatey\bin\ffmpeg.exe",
    (Join-Path $env:USERPROFILE "scoop\shims\ffmpeg.exe")
)
foreach ($p in $extraPaths) {
    if (Test-Path $p) { $Candidates += $p }
}

$SourceFfmpeg = $null
foreach ($c in $Candidates) {
    if ($c -and (Test-Path $c)) {
        $SourceFfmpeg = $c
        break
    }
}

if (-not $SourceFfmpeg) {
    Write-Host "[NoteForge] Installing Gyan.FFmpeg via winget..."
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if ($winget) {
        & winget install --id Gyan.FFmpeg -e --silent --accept-package-agreements --accept-source-agreements | Out-Host
        $wingetPkgs = Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages\Gyan.FFmpeg*\*\bin\ffmpeg.exe") -ErrorAction SilentlyContinue
        if ($wingetPkgs) {
            $SourceFfmpeg = ($wingetPkgs | Select-Object -First 1).FullName
        }
    }
}

if (-not $SourceFfmpeg -or -not (Test-Path $SourceFfmpeg)) {
    throw "Could not find ffmpeg.exe. Please install Gyan.FFmpeg or place ffmpeg.exe in resources/bin/ffmpeg.exe."
}

Write-Host "[NoteForge] Copying $SourceFfmpeg -> $TargetFfmpeg"
Copy-Item -Path $SourceFfmpeg -Destination $TargetFfmpeg -Force

& $TargetFfmpeg -version | Select-Object -First 2 | Out-Host
if ($LASTEXITCODE -ne 0) {
    throw "Staged ffmpeg.exe failed to execute."
}
