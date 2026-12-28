from __future__ import annotations

import glob
import os
import shutil
import sys
from pathlib import Path

APP_VERSION = "1.0.0"
CANONICAL_SAMPLE_RATE = 44100
SUPPORTED_AUDIO_EXTENSIONS = {".wav", ".mp3", ".flac", ".ogg", ".m4a", ".mp4"}


def get_repo_root() -> Path:
    return Path(__file__).resolve().parent.parent.parent


def get_data_dir() -> Path:
    override = os.environ.get("NOTEFORGE_DATA_DIR")
    if override:
        base = Path(override)
    else:
        local_app_data = os.environ.get("LOCALAPPDATA")
        if local_app_data:
            base = Path(local_app_data) / "NoteForge"
        else:
            base = Path.home() / ".noteforge"
    base.mkdir(parents=True, exist_ok=True)
    return base


def get_sessions_dir() -> Path:
    d = get_data_dir() / "sessions"
    d.mkdir(parents=True, exist_ok=True)
    return d


def get_projects_audio_dir() -> Path:
    d = get_data_dir() / "projects_audio"
    d.mkdir(parents=True, exist_ok=True)
    return d


def get_logs_dir() -> Path:
    d = get_data_dir() / "logs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def get_cache_dir() -> Path:
    d = get_data_dir() / "cache"
    d.mkdir(parents=True, exist_ok=True)
    return d


def ensure_runtime_env() -> None:
    """Configure writable cache directories before importing numba, librosa, or matplotlib."""
    cache_root = get_cache_dir()
    numba_cache = cache_root / "numba"
    mpl_cache = cache_root / "matplotlib"
    numba_cache.mkdir(parents=True, exist_ok=True)
    mpl_cache.mkdir(parents=True, exist_ok=True)

    os.environ.setdefault("NUMBA_CACHE_DIR", str(numba_cache))
    os.environ.setdefault("MPLCONFIGDIR", str(mpl_cache))


def setup_stdio_guard() -> None:
    """Redirect None stdout/stderr (e.g. windowed/frozen Windows builds) to a log file."""
    if sys.stdout is None or sys.stderr is None:
        log_path = get_logs_dir() / "backend.log"
        log_file = open(log_path, "a", encoding="utf-8", buffering=1)
        if sys.stdout is None:
            sys.stdout = log_file
        if sys.stderr is None:
            sys.stderr = log_file


def find_ffmpeg() -> str | None:
    """Locate static ffmpeg.exe according to SPEC §3.4."""
    # 1. Explicit env override
    env_path = os.environ.get("NOTEFORGE_FFMPEG_PATH")
    if env_path and Path(env_path).is_file():
        return str(Path(env_path).resolve())

    # 2. Dev staged location: <repo_root>/resources/bin/ffmpeg.exe
    dev_ffmpeg = get_repo_root() / "resources" / "bin" / "ffmpeg.exe"
    if dev_ffmpeg.is_file():
        return str(dev_ffmpeg.resolve())

    # 3. Packaged location: resources/backend/noteforge-backend.exe -> resources/bin/ffmpeg.exe
    exe_sibling = Path(sys.executable).resolve().parent.parent / "bin" / "ffmpeg.exe"
    if exe_sibling.is_file():
        return str(exe_sibling.resolve())

    # 4. System PATH
    which_ffmpeg = shutil.which("ffmpeg")
    if which_ffmpeg and Path(which_ffmpeg).is_file():
        return str(Path(which_ffmpeg).resolve())

    # 5. WinGet Gyan.FFmpeg glob
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        pattern = str(
            Path(local_app_data)
            / "Microsoft"
            / "WinGet"
            / "Packages"
            / "Gyan.FFmpeg*"
            / "*"
            / "bin"
            / "ffmpeg.exe"
        )
        matches = sorted(glob.glob(pattern))
        for m in matches:
            if Path(m).is_file():
                return str(Path(m).resolve())

    return None


# Initialize writable cache env at module load before any DSP/plotting imports.
ensure_runtime_env()
