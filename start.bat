@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

echo ==================================================
echo   NoteForge - Local Offline Audio-to-MIDI Studio
echo ==================================================

if not exist ".venv\Scripts\python.exe" (
    echo [1/4] Provisioning isolated Python 3.12 .venv...
    powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\setup-venv.ps1"
    if errorlevel 1 (
        echo ERROR: Failed to provision Python .venv.
        exit /b 1
    )
) else (
    echo [1/4] Python .venv found.
)

if not exist "resources\bin\ffmpeg.exe" (
    echo [2/4] Staging static ffmpeg.exe...
    powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\prepare-ffmpeg.ps1"
    if errorlevel 1 (
        echo ERROR: Failed to locate static ffmpeg.exe.
        exit /b 1
    )
) else (
    echo [2/4] Static ffmpeg.exe ready.
)

if not exist "node_modules" (
    echo [3/4] Installing Node.js / Electron dependencies...
    call npm install
    if errorlevel 1 (
        echo ERROR: npm install failed.
        exit /b 1
    )
) else (
    echo [3/4] node_modules found.
)

echo [4/4] Starting NoteForge (Vite + Electron + FastAPI Sidecar)...
call npm run dev
endlocal
