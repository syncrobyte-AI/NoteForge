# Provisions an isolated Python 3.12 (or 3.11) .venv for NoteForge without modifying global Python.
$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

$VenvPython = Join-Path $RepoRoot ".venv\Scripts\python.exe"

function Test-CompatibleVenv {
    param([string]$PythonExe)
    if (-not (Test-Path $PythonExe)) { return $false }
    try {
        $ver = & $PythonExe -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')" 2>$null
        return ($ver -eq "3.12" -or $ver -eq "3.11")
    } catch {
        return $false
    }
}

function Find-Uv {
    $cmd = Get-Command uv -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }

    $candidates = @(
        (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\uv.exe"),
        (Join-Path $env:USERPROFILE ".local\bin\uv.exe"),
        (Join-Path $env:USERPROFILE ".cargo\bin\uv.exe")
    )
    $pyScripts = Get-ChildItem -Path (Join-Path $env:APPDATA "Python\Python*\Scripts\uv.exe") -ErrorAction SilentlyContinue
    if ($pyScripts) {
        $candidates += $pyScripts.FullName
    }
    $localPyScripts = Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA "Programs\Python\Python*\Scripts\uv.exe") -ErrorAction SilentlyContinue
    if ($localPyScripts) {
        $candidates += $localPyScripts.FullName
    }

    foreach ($c in $candidates) {
        if ($c -and (Test-Path $c)) { return $c }
    }
    return $null
}

if (-not (Test-CompatibleVenv $VenvPython)) {
    if (Test-Path (Join-Path $RepoRoot ".venv")) {
        Write-Host "[NoteForge] Removing incompatible .venv..."
        Remove-Item -Recurse -Force (Join-Path $RepoRoot ".venv")
    }

    $Created = $false
    foreach ($pyVer in @("-3.12", "-3.11")) {
        try {
            $exePath = & py $pyVer -c "import sys; print(sys.executable)" 2>$null
            if ($LASTEXITCODE -eq 0 -and $exePath) {
                Write-Host "[NoteForge] Creating .venv using py $pyVer ($exePath)..."
                & py $pyVer -m venv .venv
                if ($LASTEXITCODE -eq 0) {
                    $Created = $true
                    break
                }
            }
        } catch {}
    }

    if (-not $Created) {
        $uvExe = Find-Uv
        if (-not $uvExe) {
            Write-Host "[NoteForge] Installing uv (Astral) to provision Python 3.12..."
            $winget = Get-Command winget -ErrorAction SilentlyContinue
            if ($winget) {
                & winget install --id astral-sh.uv -e --silent --accept-package-agreements --accept-source-agreements | Out-Host
                $uvExe = Find-Uv
            }
            if (-not $uvExe) {
                Write-Host "[NoteForge] Falling back to pip install --user uv..."
                & py -m pip install --user --upgrade uv | Out-Host
                $uvExe = Find-Uv
            }
        }
        if (-not $uvExe) {
            throw "Unable to locate or install uv to provision Python 3.12."
        }
        Write-Host "[NoteForge] Creating Python 3.12 .venv using $uvExe..."
        & $uvExe venv .venv --python 3.12 --seed
        if ($LASTEXITCODE -ne 0) {
            throw "uv failed to create .venv with Python 3.12."
        }
    }
} else {
    Write-Host "[NoteForge] Reusing existing compatible .venv ($VenvPython)"
}

if (-not (Test-CompatibleVenv $VenvPython)) {
    throw "Provisioned .venv Python is not 3.11 or 3.12."
}

Write-Host "[NoteForge] Upgrading pip..."
& $VenvPython -m pip install --upgrade pip

Write-Host "[NoteForge] Installing backend/requirements.txt..."
& $VenvPython -m pip install -r (Join-Path $RepoRoot "backend\requirements.txt")
if ($LASTEXITCODE -ne 0) {
    throw "Failed to install backend/requirements.txt"
}

Write-Host "[NoteForge] Installing basic-pitch==0.4.0 --no-deps (ONNX-only, zero TensorFlow)..."
& $VenvPython -m pip install --no-deps basic-pitch==0.4.0
if ($LASTEXITCODE -ne 0) {
    throw "Failed to install basic-pitch==0.4.0"
}

Write-Host "[NoteForge] Verifying basic-pitch ONNX Runtime..."
& $VenvPython -c "import basic_pitch, onnxruntime; assert not basic_pitch.TF_PRESENT; assert basic_pitch.ONNX_PRESENT; print('[NoteForge] Python venv ready:', basic_pitch.__file__)"
if ($LASTEXITCODE -ne 0) {
    throw "basic-pitch verification failed!"
}
