from __future__ import annotations

import pytest


@pytest.mark.parametrize(
    ("preset", "expected_bpm", "expected_ts", "expected_key"),
    [
        ("melody", 120.0, "4/4", "C major"),
        ("bassline", 100.0, "4/4", "A minor"),
        ("chords", 108.0, "3/4", "G major"),
    ],
)
def test_demo_audio_tempo_beat_grid_time_sig_and_key(
    preset: str,
    expected_bpm: float,
    expected_ts: str,
    expected_key: str,
):
    from noteforge_backend.analysis import analyze_audio
    from noteforge_backend.demo_audio import generate_demo_audio

    y, sr, meta = generate_demo_audio(preset)
    assert meta.bpm == expected_bpm
    assert meta.time_signature == expected_ts
    assert meta.key == expected_key

    res = analyze_audio(y, sr)
    assert abs(res.bpm - expected_bpm) <= 6.0, f"{preset}: expected ~{expected_bpm} BPM, got {res.bpm}"
    assert res.time_signature == expected_ts, f"{preset}: expected {expected_ts}, got {res.time_signature}"
    assert res.key == expected_key, f"{preset}: expected {expected_key}, got {res.key}"
    assert len(res.beat_times_sec) >= 4
    assert all(res.beat_times_sec[i] < res.beat_times_sec[i + 1] for i in range(len(res.beat_times_sec) - 1))
