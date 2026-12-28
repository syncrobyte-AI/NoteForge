from __future__ import annotations

from dataclasses import dataclass
import importlib.util
from pathlib import Path
from typing import Callable

import librosa
import numpy as np
from scipy.signal import butter, sosfiltfilt
import soundfile as sf

from .config import APP_VERSION, CANONICAL_SAMPLE_RATE, find_ffmpeg, get_sessions_dir
from .schemas import ClefType, EngineStatus, EngineTier


@dataclass
class SeparatedStemAudio:
    stem_id: str
    name: str
    clef: ClefType
    midi_program: int
    is_drum: bool
    samples_trimmed: np.ndarray  # mono float32 at 44.1 kHz (for trimmed range)
    audio_url: str


def is_demucs_available() -> bool:
    return (
        importlib.util.find_spec("demucs") is not None
        and importlib.util.find_spec("torch") is not None
    )


def _check_basic_pitch_onnx() -> bool:
    try:
        import basic_pitch

        return bool(getattr(basic_pitch, "ONNX_PRESENT", False))
    except Exception:
        return False


def get_engine_status() -> EngineStatus:
    demucs_ok = is_demucs_available()
    ffmpeg_path = find_ffmpeg()
    tier: EngineTier = "Demucs Neural Separation" if demucs_ok else "Fast DSP Fallback"
    return EngineStatus(
        status="ok",
        version=APP_VERSION,
        engine_tier=tier,
        demucs_available=demucs_ok,
        basic_pitch_onnx=_check_basic_pitch_onnx(),
        ffmpeg_available=ffmpeg_path is not None,
        ffmpeg_path=ffmpeg_path,
    )


def butter_lowpass(y: np.ndarray, cutoff_hz: float, sr: int, order: int = 4) -> np.ndarray:
    if len(y) < 32:
        return y.astype(np.float32)
    nyq = 0.5 * sr
    norm_cutoff = min(max(cutoff_hz / nyq, 0.001), 0.99)
    sos = butter(order, norm_cutoff, btype="lowpass", output="sos")
    return sosfiltfilt(sos, y).astype(np.float32)


def butter_highpass(y: np.ndarray, cutoff_hz: float, sr: int, order: int = 4) -> np.ndarray:
    if len(y) < 32:
        return y.astype(np.float32)
    nyq = 0.5 * sr
    norm_cutoff = min(max(cutoff_hz / nyq, 0.001), 0.99)
    sos = butter(order, norm_cutoff, btype="highpass", output="sos")
    return sosfiltfilt(sos, y).astype(np.float32)


def _write_full_timeline_stem_wav(
    audio_id: str,
    stem_id: str,
    trimmed_samples: np.ndarray,
    total_samples: int,
    trim_start_sample: int,
    sr: int = CANONICAL_SAMPLE_RATE,
) -> str:
    stems_dir = get_sessions_dir() / audio_id / "stems"
    stems_dir.mkdir(parents=True, exist_ok=True)
    out_path = stems_dir / f"{stem_id}.wav"

    full = np.zeros(max(total_samples, trim_start_sample + len(trimmed_samples)), dtype=np.float32)
    end_idx = min(len(full), trim_start_sample + len(trimmed_samples))
    copy_len = max(0, end_idx - trim_start_sample)
    if copy_len > 0:
        full[trim_start_sample:end_idx] = trimmed_samples[:copy_len]

    sf.write(str(out_path), full, sr, subtype="PCM_16")
    return f"/api/audio/{audio_id}/stem/{stem_id}/stream"


def _separate_demucs(
    audio_id: str,
    y_full_stereo_or_mono: np.ndarray,
    sr: int,
    trim_start_sec: float,
    trim_end_sec: float,
) -> list[SeparatedStemAudio]:
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    if y_full_stereo_or_mono.ndim == 1:
        stereo = np.stack([y_full_stereo_or_mono, y_full_stereo_or_mono], axis=1)
    elif y_full_stereo_or_mono.shape[1] == 1:
        stereo = np.repeat(y_full_stereo_or_mono, 2, axis=1)
    else:
        stereo = y_full_stereo_or_mono[:, :2]

    total_samples = stereo.shape[0]
    start_idx = max(0, int(round(trim_start_sec * sr)))
    end_idx = min(total_samples, int(round(trim_end_sec * sr)))
    trimmed_stereo = stereo[start_idx:end_idx]

    model = get_model("htdemucs")
    model.cpu()
    model.eval()

    model_sr = getattr(model, "samplerate", 44100)
    if sr != model_sr:
        ch0 = librosa.resample(trimmed_stereo[:, 0], orig_sr=sr, target_sr=model_sr)
        ch1 = librosa.resample(trimmed_stereo[:, 1], orig_sr=sr, target_sr=model_sr)
        proc_stereo = np.stack([ch0, ch1], axis=0)
    else:
        proc_stereo = trimmed_stereo.T

    wav_tensor = torch.from_numpy(proc_stereo.astype(np.float32)).unsqueeze(0)
    with torch.no_grad():
        sources = apply_model(model, wav_tensor, device="cpu", shifts=1, split=True)[0]

    source_names = list(model.sources)  # typically ['drums', 'bass', 'other', 'vocals']
    meta_map: dict[str, tuple[str, ClefType, int, bool]] = {
        "vocals": ("Vocals", "treble", 73, False),
        "bass": ("Bass", "bass", 33, False),
        "other": ("Other", "grand", 0, False),
        "drums": ("Drums", "percussion", 0, True),
    }

    order = ["vocals", "other", "bass", "drums"]
    results: list[SeparatedStemAudio] = []
    for s_name in order:
        if s_name not in source_names:
            continue
        idx = source_names.index(s_name)
        stem_stereo = sources[idx].cpu().numpy()  # (2, N)
        stem_mono = np.mean(stem_stereo, axis=0).astype(np.float32)
        if model_sr != sr:
            stem_mono = librosa.resample(stem_mono, orig_sr=model_sr, target_sr=sr).astype(np.float32)
        label, clef, program, is_drum = meta_map[s_name]
        audio_url = _write_full_timeline_stem_wav(
            audio_id=audio_id,
            stem_id=s_name,
            trimmed_samples=stem_mono,
            total_samples=total_samples,
            trim_start_sample=start_idx,
            sr=sr,
        )
        results.append(
            SeparatedStemAudio(
                stem_id=s_name,
                name=label,
                clef=clef,
                midi_program=program,
                is_drum=is_drum,
                samples_trimmed=stem_mono,
                audio_url=audio_url,
            )
        )
    return results


def _separate_hpss_fallback(
    audio_id: str,
    y_full_stereo_or_mono: np.ndarray,
    sr: int,
    trim_start_sec: float,
    trim_end_sec: float,
) -> list[SeparatedStemAudio]:
    if y_full_stereo_or_mono.ndim > 1:
        y_mono = np.mean(y_full_stereo_or_mono, axis=1).astype(np.float32)
    else:
        y_mono = y_full_stereo_or_mono.astype(np.float32)

    total_samples = len(y_mono)
    start_idx = max(0, int(round(trim_start_sec * sr)))
    end_idx = min(total_samples, int(round(trim_end_sec * sr)))
    y_trimmed = y_mono[start_idx:end_idx]

    # Require >= 16384 samples (>= 32 STFT frames at hop=512) so HPSS median_filter
    # kernel_size=31 never operates on tiny arrays.
    if len(y_trimmed) < 16384:
        y_harm = y_trimmed.copy()
        y_perc = np.zeros_like(y_trimmed)
    else:
        y_harm, y_perc = librosa.effects.hpss(y_trimmed, margin=2.0)

    y_bass = butter_lowpass(y_harm, cutoff_hz=260.0, sr=sr, order=4)
    y_other = butter_highpass(y_harm, cutoff_hz=260.0, sr=sr, order=4)
    y_drums = y_perc.astype(np.float32)

    specs: list[tuple[str, str, ClefType, int, bool, np.ndarray]] = [
        ("other", "Harmonic", "grand", 0, False, y_other),
        ("bass", "Bass", "bass", 33, False, y_bass),
        ("drums", "Drums", "percussion", 0, True, y_drums),
    ]

    results: list[SeparatedStemAudio] = []
    for stem_id, name, clef, program, is_drum, samples in specs:
        audio_url = _write_full_timeline_stem_wav(
            audio_id=audio_id,
            stem_id=stem_id,
            trimmed_samples=samples,
            total_samples=total_samples,
            trim_start_sample=start_idx,
            sr=sr,
        )
        results.append(
            SeparatedStemAudio(
                stem_id=stem_id,
                name=name,
                clef=clef,
                midi_program=program,
                is_drum=is_drum,
                samples_trimmed=samples,
                audio_url=audio_url,
            )
        )
    return results


def separate_stems(
    audio_id: str,
    y_full: np.ndarray,
    sr: int,
    trim_start_sec: float,
    trim_end_sec: float,
    cancel_check: Callable[[], bool] | None = None,
) -> tuple[EngineTier, list[SeparatedStemAudio]]:
    """Separate trimmed audio into stems using Demucs if present, else Fast DSP HPSS fallback."""
    if cancel_check and cancel_check():
        raise InterruptedError("Job cancelled")

    if is_demucs_available():
        stems = _separate_demucs(audio_id, y_full, sr, trim_start_sec, trim_end_sec)
        return "Demucs Neural Separation", stems

    stems = _separate_hpss_fallback(audio_id, y_full, sr, trim_start_sec, trim_end_sec)
    return "Fast DSP Fallback", stems
