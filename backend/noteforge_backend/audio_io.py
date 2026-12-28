from __future__ import annotations

import base64
import binascii
import json
import subprocess
import tempfile
import uuid
from pathlib import Path
from typing import BinaryIO

import librosa
import numpy as np
import soundfile as sf
from fastapi import HTTPException, Request, Response
from fastapi.responses import StreamingResponse

from .config import (
    CANONICAL_SAMPLE_RATE,
    SUPPORTED_AUDIO_EXTENSIONS,
    find_ffmpeg,
    get_projects_audio_dir,
    get_sessions_dir,
)
from .demo_audio import write_demo_wav
from .schemas import (
    AudioAsset,
    DemoPreset,
    DemoPresetMetadata,
    ProjectData,
    SpectrogramResponse,
)


class AudioDecodeError(Exception):
    pass


# In-memory registry backed by session metadata on disk
_AUDIO_REGISTRY: dict[str, AudioAsset] = {}


def _session_dir(audio_id: str) -> Path:
    d = get_sessions_dir() / audio_id
    d.mkdir(parents=True, exist_ok=True)
    return d


def get_canonical_wav_path(audio_id: str) -> Path:
    path = get_sessions_dir() / audio_id / "canonical.wav"
    if not path.is_file():
        raise HTTPException(status_code=404, detail=f"Audio asset '{audio_id}' not found")
    return path


def get_stem_wav_path(audio_id: str, stem_id: str) -> Path:
    safe_stem = "".join(c for c in stem_id if c.isalnum() or c in ("_", "-"))
    path = get_sessions_dir() / audio_id / "stems" / f"{safe_stem}.wav"
    if not path.is_file():
        raise HTTPException(
            status_code=404,
            detail=f"Stem '{stem_id}' for audio '{audio_id}' not found",
        )
    return path


def get_audio_asset(audio_id: str) -> AudioAsset:
    if audio_id in _AUDIO_REGISTRY:
        return _AUDIO_REGISTRY[audio_id]
    meta_path = get_sessions_dir() / audio_id / "asset.json"
    if meta_path.is_file():
        asset = AudioAsset.model_validate_json(meta_path.read_text(encoding="utf-8"))
        _AUDIO_REGISTRY[audio_id] = asset
        return asset
    # Verify canonical wav exists
    wav_path = get_canonical_wav_path(audio_id)
    info = sf.info(str(wav_path))
    peaks = compute_waveform_peaks(wav_path)
    asset = AudioAsset(
        audio_id=audio_id,
        filename="audio.wav",
        source_path=None,
        sample_rate=info.samplerate,
        channels=info.channels,
        duration_sec=float(info.duration),
        waveform_peaks=peaks,
        audio_url=f"/api/audio/{audio_id}/stream",
    )
    _AUDIO_REGISTRY[audio_id] = asset
    return asset


def _register_asset(asset: AudioAsset) -> AudioAsset:
    _AUDIO_REGISTRY[asset.audio_id] = asset
    meta_path = _session_dir(asset.audio_id) / "asset.json"
    meta_path.write_text(asset.model_dump_json(indent=2), encoding="utf-8")
    return asset


def compute_waveform_peaks(wav_path: Path, num_bins: int = 1200) -> list[float]:
    data, _sr = sf.read(str(wav_path), dtype="float32", always_2d=True)
    mono = np.mean(np.abs(data), axis=1)
    n = len(mono)
    if n == 0:
        return [0.0] * num_bins

    max_val = float(np.max(mono))
    if max_val <= 1e-7:
        return [0.0] * num_bins

    if n < num_bins:
        indices = np.linspace(0, n - 1, num_bins)
        peaks = np.interp(indices, np.arange(n), mono) / max_val
        return [round(float(x), 4) for x in np.clip(peaks, 0.0, 1.0)]

    # Split into num_bins chunks and take peak of each
    edges = np.linspace(0, n, num_bins + 1, dtype=int)
    peaks_arr = np.zeros(num_bins, dtype=np.float32)
    for i in range(num_bins):
        start, end = edges[i], edges[i + 1]
        if end > start:
            peaks_arr[i] = float(np.max(mono[start:end]))
    peaks_arr /= max_val
    return [round(float(x), 4) for x in np.clip(peaks_arr, 0.0, 1.0)]


def decode_audio_to_canonical_wav(input_path: Path, output_wav_path: Path) -> None:
    if not input_path.is_file():
        raise AudioDecodeError(f"Input file does not exist: {input_path}")

    ext = input_path.suffix.lower()
    if ext not in SUPPORTED_AUDIO_EXTENSIONS:
        raise AudioDecodeError(
            f"Unsupported audio format '{ext}'. Supported: {', '.join(sorted(SUPPORTED_AUDIO_EXTENSIONS))}"
        )

    ffmpeg_exe = find_ffmpeg()
    if not ffmpeg_exe:
        raise AudioDecodeError("FFmpeg binary not found. Cannot decode audio.")

    output_wav_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg_exe,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(input_path),
        "-vn",
        "-map",
        "0:a:0",
        "-acodec",
        "pcm_s16le",
        "-ar",
        str(CANONICAL_SAMPLE_RATE),
        str(output_wav_path),
    ]
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        creationflags=creationflags,
        timeout=120,
    )
    if proc.returncode != 0 or not output_wav_path.is_file() or output_wav_path.stat().st_size < 44:
        err_msg = (proc.stderr or "").strip() or "No decodable audio stream found"
        if output_wav_path.is_file():
            output_wav_path.unlink(missing_ok=True)
        raise AudioDecodeError(f"Failed to decode '{input_path.name}': {err_msg}")

    # Verify soundfile can open and has non-zero frames
    try:
        info = sf.info(str(output_wav_path))
        if info.frames <= 0 or info.samplerate <= 0:
            raise AudioDecodeError(f"Decoded audio '{input_path.name}' contains 0 frames.")
    except AudioDecodeError:
        raise
    except Exception as exc:
        raise AudioDecodeError(f"Decoded WAV invalid for '{input_path.name}': {exc}") from exc


def import_audio_file(
    file_path: Path,
    filename: str | None = None,
    source_path: str | None = None,
) -> AudioAsset:
    audio_id = uuid.uuid4().hex[:12]
    session = _session_dir(audio_id)
    canonical_wav = session / "canonical.wav"
    decode_audio_to_canonical_wav(file_path, canonical_wav)

    info = sf.info(str(canonical_wav))
    peaks = compute_waveform_peaks(canonical_wav)
    asset = AudioAsset(
        audio_id=audio_id,
        filename=filename or file_path.name,
        source_path=source_path,
        sample_rate=info.samplerate,
        channels=min(info.channels, 2),
        duration_sec=float(info.duration),
        waveform_peaks=peaks,
        audio_url=f"/api/audio/{audio_id}/stream",
    )
    return _register_asset(asset)


def import_audio_bytes(
    content: bytes,
    filename: str,
    source_path: str | None = None,
    default_ext: str = ".wav",
) -> AudioAsset:
    if not content:
        raise AudioDecodeError("Uploaded audio payload is empty.")
    suffix = Path(filename).suffix.lower() or default_ext
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(content)
        tmp_path = Path(tmp.name)
    try:
        return import_audio_file(tmp_path, filename=filename, source_path=source_path)
    finally:
        tmp_path.unlink(missing_ok=True)


def create_demo_asset(preset: DemoPreset) -> tuple[AudioAsset, DemoPresetMetadata]:
    audio_id = uuid.uuid4().hex[:12]
    session = _session_dir(audio_id)
    canonical_wav = session / "canonical.wav"
    meta = write_demo_wav(preset, canonical_wav)

    info = sf.info(str(canonical_wav))
    peaks = compute_waveform_peaks(canonical_wav)
    asset = AudioAsset(
        audio_id=audio_id,
        filename=f"demo_{preset}.wav",
        source_path=None,
        sample_rate=info.samplerate,
        channels=info.channels,
        duration_sec=float(info.duration),
        waveform_peaks=peaks,
        audio_url=f"/api/audio/{audio_id}/stream",
    )
    _register_asset(asset)
    return asset, meta


def load_mono_audio(wav_path: Path, target_sr: int | None = None) -> tuple[np.ndarray, int]:
    y, sr = sf.read(str(wav_path), dtype="float32", always_2d=True)
    mono = np.mean(y, axis=1).astype(np.float32)
    if target_sr is not None and sr != target_sr:
        mono = librosa.resample(mono, orig_sr=sr, target_sr=target_sr).astype(np.float32)
        sr = target_sr
    return mono, sr


def load_stereo_or_mono_audio(wav_path: Path, target_sr: int = CANONICAL_SAMPLE_RATE) -> tuple[np.ndarray, int]:
    y, sr = sf.read(str(wav_path), dtype="float32", always_2d=True)
    if sr != target_sr:
        channels = [
            librosa.resample(y[:, ch], orig_sr=sr, target_sr=target_sr).astype(np.float32)
            for ch in range(y.shape[1])
        ]
        y = np.stack(channels, axis=1)
        sr = target_sr
    return y, sr


def auto_trim_silence(audio_id: str, threshold_db: float = -45.0) -> tuple[float, float]:
    wav_path = get_canonical_wav_path(audio_id)
    y, sr = load_mono_audio(wav_path)
    duration_sec = float(len(y) / sr)
    if len(y) == 0 or duration_sec <= 0.05:
        return 0.0, max(0.01, duration_sec)

    peak = float(np.max(np.abs(y)))
    if peak < 1e-6:
        return 0.0, duration_sec

    frame_length = 1024
    hop_length = 256
    rms = librosa.feature.rms(y=y, frame_length=frame_length, hop_length=hop_length)[0]
    rms_db = librosa.amplitude_to_db(rms, ref=peak)
    active_frames = np.where(rms_db >= threshold_db)[0]

    if len(active_frames) == 0:
        return 0.0, duration_sec

    first_sample = int(active_frames[0] * hop_length)
    last_sample = int(min(len(y), active_frames[-1] * hop_length + frame_length))

    pad_sec = 0.05
    trim_start = max(0.0, (first_sample / sr) - pad_sec)
    trim_end = min(duration_sec, (last_sample / sr) + pad_sec)
    if trim_end <= trim_start:
        return 0.0, duration_sec
    return round(trim_start, 4), round(trim_end, 4)


def compute_spectrogram(
    audio_id: str,
    start_sec: float = 0.0,
    end_sec: float | None = None,
    max_frames: int = 600,
    n_bins: int = 96,
) -> SpectrogramResponse:
    wav_path = get_canonical_wav_path(audio_id)
    y, sr = load_mono_audio(wav_path, target_sr=22050)
    total_dur = float(len(y) / sr)

    s_sec = max(0.0, float(start_sec))
    e_sec = total_dur if end_sec is None else min(total_dur, float(end_sec))
    if e_sec <= s_sec:
        s_sec = 0.0
        e_sec = total_dur

    s_idx = int(round(s_sec * sr))
    e_idx = int(round(e_sec * sr))
    y_slice = y[s_idx:e_idx]
    if len(y_slice) < 512:
        y_slice = np.pad(y_slice, (0, max(0, 512 - len(y_slice))))

    n_fft = 2048
    hop_length = 256
    stft_mag = np.abs(librosa.stft(y_slice, n_fft=n_fft, hop_length=hop_length))
    stft_freqs = librosa.fft_frequencies(sr=sr, n_fft=n_fft)

    # Map STFT onto n_bins log-spaced frequencies covering MIDI 21..108 (27.5..4186 Hz)
    f_min = 27.5
    f_max = 4186.01
    target_freqs = np.geomspace(f_min, f_max, n_bins)

    n_frames = stft_mag.shape[1]
    spec_log = np.zeros((n_bins, n_frames), dtype=np.float32)
    for t in range(n_frames):
        spec_log[:, t] = np.interp(target_freqs, stft_freqs, stft_mag[:, t])

    # Downsample time frames if > max_frames
    if n_frames > max_frames:
        col_edges = np.linspace(0, n_frames, max_frames + 1, dtype=int)
        ds = np.zeros((n_bins, max_frames), dtype=np.float32)
        for c in range(max_frames):
            a, b = col_edges[c], col_edges[c + 1]
            if b > a:
                ds[:, c] = np.max(spec_log[:, a:b], axis=1)
        spec_log = ds
        n_frames = max_frames

    # Convert to dB and normalize to [0, 1] across a 70 dB dynamic range
    max_mag = float(np.max(spec_log))
    if max_mag <= 1e-8:
        norm = np.zeros_like(spec_log)
    else:
        db = librosa.amplitude_to_db(spec_log, ref=max_mag)
        norm = np.clip((db + 70.0) / 70.0, 0.0, 1.0)

    times = np.linspace(s_sec, e_sec, n_frames, endpoint=False)
    return SpectrogramResponse(
        times=[round(float(t), 4) for t in times],
        freqs_hz=[round(float(f), 2) for f in target_freqs],
        magnitudes_db=[[round(float(v), 3) for v in row] for row in norm],
    )


def _iter_file_range(path: Path, start: int, end: int, chunk_size: int = 65536):
    with open(path, "rb") as f:
        f.seek(start)
        remaining = end - start + 1
        while remaining > 0:
            data = f.read(min(chunk_size, remaining))
            if not data:
                break
            remaining -= len(data)
            yield data


def stream_wav_response(wav_path: Path, request: Request) -> Response:
    if not wav_path.is_file():
        raise HTTPException(status_code=404, detail="Audio file not found")

    file_size = wav_path.stat().st_size
    range_header = request.headers.get("range")
    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
    }

    if range_header and range_header.startswith("bytes="):
        byte_spec = range_header.replace("bytes=", "").split(",")[0].strip()
        start_str, _, end_str = byte_spec.partition("-")
        try:
            if start_str == "":
                # Suffix range: bytes=-N
                suffix_len = int(end_str)
                start = max(0, file_size - suffix_len)
                end = file_size - 1
            else:
                start = int(start_str)
                end = int(end_str) if end_str else file_size - 1
        except ValueError as exc:
            raise HTTPException(status_code=416, detail="Invalid Range header") from exc

        if start >= file_size or start < 0 or end < start:
            raise HTTPException(
                status_code=416,
                detail="Requested Range Not Satisfiable",
                headers={"Content-Range": f"bytes */{file_size}"},
            )
        end = min(end, file_size - 1)
        content_length = end - start + 1
        headers["Content-Range"] = f"bytes {start}-{end}/{file_size}"
        headers["Content-Length"] = str(content_length)
        return StreamingResponse(
            _iter_file_range(wav_path, start, end),
            status_code=206,
            media_type="audio/wav",
            headers=headers,
        )

    headers["Content-Length"] = str(file_size)
    return StreamingResponse(
        _iter_file_range(wav_path, 0, file_size - 1),
        status_code=200,
        media_type="audio/wav",
        headers=headers,
    )


def persist_project_audio(project: ProjectData) -> ProjectData:
    """Ensure saved .noteforge projects preserve lossless FLAC audio when needed."""
    updated = project.model_copy(deep=True)
    if not updated.audio_id:
        return updated

    try:
        wav_path = get_canonical_wav_path(updated.audio_id)
    except HTTPException:
        return updated

    flac_path = get_projects_audio_dir() / f"{updated.audio_id}.flac"
    if not flac_path.is_file():
        data, sr = sf.read(str(wav_path), dtype="float32")
        sf.write(str(flac_path), data, sr, format="FLAC")
    updated.managed_audio_path = str(flac_path.resolve())

    flac_bytes = flac_path.read_bytes()
    max_embed_bytes = 30 * 1024 * 1024
    # Always embed when source_path is null/missing, and for projects <= 30 MB FLAC
    source_missing = not updated.source_path or not Path(updated.source_path).is_file()
    if source_missing or len(flac_bytes) <= max_embed_bytes:
        updated.embedded_audio_flac_base64 = base64.b64encode(flac_bytes).decode("ascii")

    return updated


def restore_project_audio(project: ProjectData) -> ProjectData:
    """Restore audio from embedded FLAC, managed FLAC, or original source_path."""
    restored = project.model_copy(deep=True)
    asset: AudioAsset | None = None
    filename = restored.source_filename or f"{restored.project_name}.wav"

    try:
        if restored.embedded_audio_flac_base64:
            flac_bytes = base64.b64decode(restored.embedded_audio_flac_base64, validate=True)
            flac_name = f"{Path(filename).stem}.flac"
            asset = import_audio_bytes(
                flac_bytes,
                filename=flac_name,
                source_path=restored.source_path,
                default_ext=".flac",
            )
        elif restored.managed_audio_path and Path(restored.managed_audio_path).is_file():
            asset = import_audio_file(
                Path(restored.managed_audio_path),
                filename=filename,
                source_path=restored.source_path,
            )
        elif restored.source_path and Path(restored.source_path).is_file():
            asset = import_audio_file(
                Path(restored.source_path),
                filename=filename,
                source_path=restored.source_path,
            )
    except (binascii.Error, ValueError, AudioDecodeError) as exc:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid or corrupted project audio payload: {exc}",
        ) from exc

    if asset is not None:
        restored.audio_id = asset.audio_id
        restored.sample_rate = asset.sample_rate
        restored.duration_sec = asset.duration_sec
        if not restored.source_filename:
            restored.source_filename = asset.filename

        stems_dir = get_sessions_dir() / asset.audio_id / "stems"
        for stem in restored.stems:
            if stem.audio_url is not None:
                safe_stem = "".join(c for c in stem.id if c.isalnum() or c in ("_", "-"))
                stem_wav = stems_dir / f"{safe_stem}.wav"
                if stem_wav.is_file():
                    stem.audio_url = f"/api/audio/{asset.audio_id}/stem/{stem.id}/stream"
                else:
                    stem.audio_url = None
    else:
        # Ensure any stale stem audio URLs are cleared if no active session exists
        for stem in restored.stems:
            if stem.audio_url is not None:
                if restored.audio_id:
                    safe_stem = "".join(c for c in stem.id if c.isalnum() or c in ("_", "-"))
                    stem_wav = get_sessions_dir() / restored.audio_id / "stems" / f"{safe_stem}.wav"
                    if not stem_wav.is_file():
                        stem.audio_url = None
                else:
                    stem.audio_url = None

    return restored
