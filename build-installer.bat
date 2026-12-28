@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

echo ==================================================
echo   NoteForge - Windows x64 Offline Installer Build
echo ==================================================

if not exist ".venv\Scripts\python.exe" (
    echo [1/6] Provisioning isolated Python 3.12 .venv...
    powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\setup-venv.ps1"
    if errorlevel 1 exit /b 1
) else (
    echo [1/6] Python .venv ready.
)

if not exist "resources\bin\ffmpeg.exe" (
    echo [2/6] Staging static ffmpeg.exe...
    powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\prepare-ffmpeg.ps1"
    if errorlevel 1 exit /b 1
) else (
    echo [2/6] Static ffmpeg.exe ready.
)

if not exist "node_modules" (
    echo [3/6] Installing Node.js dependencies...
    call npm install
    if errorlevel 1 exit /b 1
) else (
    echo [3/6] node_modules ready.
)

echo [4/6] Building TypeScript, Vite UI, and Electron main/preload...
call npm run build
if errorlevel 1 (
    echo ERROR: Frontend/Electron build failed.
    exit /b 1
)

echo [5/6] Freezing Python backend via PyInstaller...
if exist "dist-backend" rmdir /s /q "dist-backend"
.venv\Scripts\python.exe -m PyInstaller --noconfirm --clean --distpath dist-backend --workpath build\pyinstaller backend\noteforge_backend.spec
if errorlevel 1 (
    echo ERROR: PyInstaller backend build failed.
    exit /b 1
)

if not exist "dist-backend\noteforge-backend\noteforge-backend.exe" (
    echo ERROR: Expected dist-backend\noteforge-backend\noteforge-backend.exe not found!
    exit /b 1
)

echo [6/6] Packaging unsigned win-x64 NSIS installer via electron-builder...
if exist "release" rmdir /s /q "release"
call npx electron-builder --win --x64 --config electron-builder.yml
if errorlevel 1 (
    echo ERROR: electron-builder packaging failed.
    exit /b 1
)

if not exist "release\win-unpacked\resources\backend\noteforge-backend.exe" (
    echo ERROR: Packaged backend missing from release\win-unpacked\resources\backend\noteforge-backend.exe
    exit /b 1
)
if not exist "release\win-unpacked\resources\bin\ffmpeg.exe" (
    echo ERROR: Packaged ffmpeg.exe missing from release\win-unpacked\resources\bin\ffmpeg.exe
    exit /b 1
)

echo.
echo Build complete! Output artifacts under release\:
dir /b "release"
endlocal
