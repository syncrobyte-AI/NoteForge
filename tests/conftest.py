from __future__ import annotations

import atexit
import getpass
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Callable

import numpy as np
import pytest
import soundfile as sf

REPO_ROOT = Path(__file__).resolve().parent.parent
BACKEND_DIR = REPO_ROOT / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


@pytest.hookimpl(tryfirst=True)
def pytest_configure(config: pytest.Config) -> None:
    """Fallback basetemp if %TEMP%\\pytest-of-<user> is inaccessible on Windows."""
    if getattr(config.option, "basetemp", None):
        return
    try:
        user = getpass.getuser()
    except Exception:
        user = "unknown"
    default_root = Path(tempfile.gettempdir()) / f"pytest-of-{user}"
    needs_fallback = False
    try:
        default_root.mkdir(parents=True, exist_ok=True)
        probe = default_root / f".probe_{os.getpid()}"
        probe.mkdir(exist_ok=True)
        probe.rmdir()
    except PermissionError:
        needs_fallback = True
    except OSError:
        needs_fallback = True

    if needs_fallback:
        fallback = Path(tempfile.mkdtemp(prefix="noteforge_pytest_"))
        config.option.basetemp = str(fallback)
        factory = getattr(config, "_tmp_path_factory", None)
        if factory is not None:
            factory._given_basetemp = fallback
        atexit.register(lambda p=fallback: shutil.rmtree(p, ignore_errors=True))


@pytest.fixture(scope="session", autouse=True)
def isolated_noteforge_data_dir(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """Isolate NOTEFORGE_DATA_DIR so tests never touch %LOCALAPPDATA%\\NoteForge."""
    data_dir = tmp_path_factory.mktemp("noteforge_data")
    os.environ["NOTEFORGE_DATA_DIR"] = str(data_dir)

    ffmpeg_candidate = REPO_ROOT / "resources" / "bin" / "ffmpeg.exe"
    if ffmpeg_candidate.is_file():
        os.environ.setdefault("NOTEFORGE_FFMPEG_PATH", str(ffmpeg_candidate))

    from noteforge_backend import config

    config.ensure_runtime_env()
    return data_dir


@pytest.fixture(scope="session")
def ffmpeg_exe(isolated_noteforge_data_dir: Path) -> str:
    from noteforge_backend.config import find_ffmpeg

    exe = find_ffmpeg()
    assert exe is not None and Path(exe).is_file(), "Static ffmpeg.exe is required for tests"
    return exe


@pytest.fixture(scope="session")
def client(isolated_noteforge_data_dir: Path):
    from fastapi.testclient import TestClient
    from noteforge_backend.main import app

    with TestClient(app) as tc:
        yield tc


@pytest.fixture(scope="session")
def media_factory(tmp_path_factory: pytest.TempPathFactory, ffmpeg_exe: str) -> Callable[[str], Path]:
    """Generate deterministic compressed test files (.wav, .mp3, .flac, .ogg, .m4a, .mp4, video-only .mp4)."""
    media_dir = tmp_path_factory.mktemp("test_media")
    sr = 44100
    duration_sec = 2.0
    t = np.linspace(0.0, duration_sec, int(sr * duration_sec), endpoint=False)
    wave = (0.5 * np.sin(2.0 * np.pi * 440.0 * t)).astype(np.float32)

    base_wav = media_dir / "tone_440.wav"
    sf.write(str(base_wav), wave, sr, subtype="PCM_16")

    created: dict[str, Path] = {"wav": base_wav}
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)

    def _run_ffmpeg(args: list[str], out_path: Path) -> Path:
        cmd = [ffmpeg_exe, "-y", "-hide_banner", "-loglevel", "error", *args, str(out_path)]
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            creationflags=creationflags,
            timeout=60,
        )
        assert proc.returncode == 0, f"ffmpeg failed for {out_path.name}: {proc.stderr}"
        assert out_path.is_file() and out_path.stat().st_size > 0
        return out_path

    def _get(kind: str) -> Path:
        key = kind.lower().lstrip(".")
        if key in created:
            return created[key]

        if key == "mp3":
            out = _run_ffmpeg(["-i", str(base_wav), "-codec:a", "libmp3lame", "-q:a", "4"], media_dir / "tone.mp3")
        elif key == "flac":
            out = _run_ffmpeg(["-i", str(base_wav), "-codec:a", "flac"], media_dir / "tone.flac")
        elif key == "ogg":
            out = _run_ffmpeg(["-i", str(base_wav), "-codec:a", "libvorbis", "-q:a", "4"], media_dir / "tone.ogg")
        elif key == "m4a":
            out = _run_ffmpeg(["-i", str(base_wav), "-codec:a", "aac", "-b:a", "128k"], media_dir / "tone.m4a")
        elif key == "mp4":
            out = _run_ffmpeg(
                [
                    "-f", "lavfi", "-i", "color=c=black:s=64x64:r=10:d=2",
                    "-i", str(base_wav),
                    "-c:v", "mpeg4", "-c:a", "aac", "-shortest",
                ],
                media_dir / "tone_av.mp4",
            )
        elif key == "video_only_mp4":
            out = _run_ffmpeg(
                [
                    "-f", "lavfi", "-i", "color=c=black:s=64x64:r=10:d=2",
                    "-c:v", "mpeg4", "-an",
                ],
                media_dir / "video_only.mp4",
            )
        else:
            raise ValueError(f"Unsupported test media kind: {kind}")

        created[key] = out
        return out

    return _get


def wait_for_transcription(client, audio_id: str, params: dict, project_name: str | None = None, timeout_sec: float = 60.0) -> tuple[str, dict]:
    """Enqueue a transcription job and poll until terminal state."""
    payload: dict = {"audio_id": audio_id, "params": params}
    if project_name is not None:
        payload["project_name"] = project_name

    resp = client.post("/api/transcribe", json=payload)
    assert resp.status_code == 202, resp.text
    job_id = resp.json()["job_id"]

    deadline = time.monotonic() + timeout_sec
    last_ev: dict = {}
    while time.monotonic() < deadline:
        st = client.get(f"/api/transcribe/{job_id}")
        assert st.status_code == 200, st.text
        last_ev = st.json()
        if last_ev["stage"] in ("completed", "failed", "cancelled"):
            return job_id, last_ev
        time.sleep(0.05)

    raise TimeoutError(f"Transcription job {job_id} did not finish within {timeout_sec}s (last={last_ev})")
