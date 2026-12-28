from __future__ import annotations

import numpy as np
import soundfile as sf

from noteforge_backend.config import get_sessions_dir
from noteforge_backend.demo_audio import generate_demo_audio
from noteforge_backend.separation import separate_stems


def test_engine_status_reports_fast_dsp_fallback_when_demucs_absent(client):
    for endpoint in ("/health", "/api/engine/status"):
        resp = client.get(endpoint)
        assert resp.status_code == 200, resp.text
        data = resp.json()
        assert data["status"] == "ok"
        assert data["demucs_available"] is False
        assert data["engine_tier"] == "Fast DSP Fallback"
        assert data["basic_pitch_onnx"] is True
        assert data["ffmpeg_available"] is True
        assert data["ffmpeg_path"]


def test_hpss_fallback_produces_bass_harmonic_drums_and_valid_wavs(client):
    # Build composite mix: chords + bassline + percussive clicks
    y_chords, sr, _ = generate_demo_audio("chords")
    y_bass, _, _ = generate_demo_audio("bassline")
    n = min(len(y_chords), len(y_bass))
    mix = 0.55 * y_chords[:n] + 0.55 * y_bass[:n]

    # Add short percussive bursts on every 0.5s beat
    rng = np.random.default_rng(42)
    click_len = int(0.025 * sr)
    for beat_t in np.arange(0.0, n / sr - 0.05, 0.5):
        idx = int(beat_t * sr)
        burst = rng.normal(0.0, 0.35, click_len) * np.exp(-np.linspace(0, 8, click_len))
        mix[idx : idx + click_len] += burst.astype(np.float32)

    audio_id = "testsep001"
    session_dir = get_sessions_dir() / audio_id
    session_dir.mkdir(parents=True, exist_ok=True)
    sf.write(str(session_dir / "canonical.wav"), mix.astype(np.float32), sr, subtype="PCM_16")

    tier, stems = separate_stems(
        audio_id=audio_id,
        y_full=mix.astype(np.float32),
        sr=sr,
        trim_start_sec=0.0,
        trim_end_sec=n / sr,
    )
    assert tier == "Fast DSP Fallback"

    by_name = {s.name: s for s in stems}
    assert set(by_name.keys()) == {"Bass", "Harmonic", "Drums"}

    assert by_name["Bass"].stem_id == "bass"
    assert by_name["Bass"].clef == "bass"
    assert by_name["Harmonic"].stem_id == "other"
    assert by_name["Harmonic"].clef == "grand"
    assert by_name["Drums"].stem_id == "drums"
    assert by_name["Drums"].is_drum is True

    for stem in stems:
        wav_path = get_sessions_dir() / audio_id / "stems" / f"{stem.stem_id}.wav"
        assert wav_path.is_file()
        info = sf.info(str(wav_path))
        assert info.samplerate == sr
        assert info.frames >= n - 10
        assert float(np.max(np.abs(stem.samples_trimmed))) > 1e-3

        stream_resp = client.get(stem.audio_url)
        assert stream_resp.status_code == 200
        assert stream_resp.content[:4] == b"RIFF"
