from __future__ import annotations

import json
from pathlib import Path
import numpy as np
import pytest
import soundfile as sf

from conftest import wait_for_transcription


def _pitch_class_recall(expected_midis: list[int], detected_midis: list[int], exact_semitone_tol: int = 1) -> float:
    if not expected_midis:
        return 1.0
    matched = 0
    for exp in set(expected_midis):
        if any(abs(det - exp) <= exact_semitone_tol for det in detected_midis):
            matched += 1
    return matched / len(set(expected_midis))


def test_monophonic_mode_on_demo_melody(client):
    import basic_pitch

    assert not basic_pitch.TF_PRESENT
    assert basic_pitch.ONNX_PRESENT

    demo = client.post("/api/audio/demo", json={"preset": "melody"}).json()
    asset = demo["asset"]
    meta = demo["metadata"]

    _job_id, ev = wait_for_transcription(
        client,
        asset["audio_id"],
        {
            "mode": "monophonic",
            "quantize_grid": "1/16",
            "include_lyric_placeholders": True,
        },
        project_name="Demo Melody",
    )
    assert ev["stage"] == "completed", ev
    project = ev["project"]
    assert abs(project["detected_bpm"] - meta["bpm"]) <= 6.0
    assert project["detected_key"] == meta["key"]
    assert project["detected_time_signature"] == meta["time_signature"]

    assert len(project["stems"]) == 1
    stem = project["stems"][0]
    assert stem["clef"] == "treble"
    notes = stem["notes"]
    assert len(notes) >= 8
    assert all(n["lyric"] == "la" for n in notes)

    detected_midis = [n["midi"] for n in notes]
    recall = _pitch_class_recall(meta["expected_midis"], detected_midis, exact_semitone_tol=1)
    assert recall >= 0.85, f"Expected >=85% pitch recall, got {recall} ({detected_midis})"


def test_polyphonic_mode_on_demo_chords(client):
    demo = client.post("/api/audio/demo", json={"preset": "chords"}).json()
    asset = demo["asset"]
    meta = demo["metadata"]

    _job_id, ev = wait_for_transcription(
        client,
        asset["audio_id"],
        {
            "mode": "polyphonic",
            "quantize_grid": "1/8",
            "pitch_min_midi": 21,
            "pitch_max_midi": 108,
            "confidence_threshold": 0.30,
        },
        project_name="Demo Chords",
    )
    assert ev["stage"] == "completed", ev
    project = ev["project"]
    assert abs(project["detected_bpm"] - meta["bpm"]) <= 6.0
    assert project["detected_time_signature"] == meta["time_signature"]
    assert project["detected_key"] == meta["key"]

    notes = project["stems"][0]["notes"]
    assert len(notes) >= 6
    detected_midis = [n["midi"] for n in notes]
    recall = _pitch_class_recall(meta["expected_midis"], detected_midis, exact_semitone_tol=1)
    assert recall >= 0.75, f"Expected >=75% chord pitch recall, got {recall} ({detected_midis})"


def test_bassline_mode_on_demo_bassline(client):
    demo = client.post("/api/audio/demo", json={"preset": "bassline"}).json()
    asset = demo["asset"]
    meta = demo["metadata"]

    _job_id, ev = wait_for_transcription(
        client,
        asset["audio_id"],
        {
            "mode": "bassline",
            "quantize_grid": "1/16",
        },
        project_name="Demo Bassline",
    )
    assert ev["stage"] == "completed", ev
    project = ev["project"]
    assert abs(project["detected_bpm"] - meta["bpm"]) <= 6.0
    assert project["detected_key"] == meta["key"]

    stem = project["stems"][0]
    assert stem["clef"] == "bass"
    notes = stem["notes"]
    assert len(notes) >= 6

    detected_midis = [n["midi"] for n in notes]
    recall = _pitch_class_recall(meta["expected_midis"], detected_midis, exact_semitone_tol=1)
    assert recall >= 0.8, f"Expected >=80% bass pitch recall, got {recall} ({detected_midis})"


def test_full_mix_mode_on_composite_demo_mix(client, tmp_path: Path):
    from noteforge_backend.demo_audio import generate_demo_audio

    y_chords, sr, _ = generate_demo_audio("chords")
    y_bass, _, _ = generate_demo_audio("bassline")
    n = min(len(y_chords), len(y_bass))
    mix = 0.55 * y_chords[:n] + 0.55 * y_bass[:n]

    rng = np.random.default_rng(7)
    click_len = int(0.025 * sr)
    for beat_t in np.arange(0.0, n / sr - 0.05, 0.5):
        idx = int(beat_t * sr)
        burst = rng.normal(0.0, 0.35, click_len) * np.exp(-np.linspace(0, 8, click_len))
        mix[idx : idx + click_len] += burst.astype(np.float32)

    mix_wav = tmp_path / "full_mix_demo.wav"
    sf.write(str(mix_wav), mix.astype(np.float32), sr, subtype="PCM_16")
    asset = client.post("/api/audio/import-path", json={"file_path": str(mix_wav)}).json()

    _job_id, ev = wait_for_transcription(
        client,
        asset["audio_id"],
        {"mode": "full_mix", "quantize_grid": "1/16"},
        project_name="Full Mix",
    )
    assert ev["stage"] == "completed", ev
    project = ev["project"]
    assert project["engine_tier"] == "Fast DSP Fallback"
    stem_ids = {s["id"] for s in project["stems"]}
    assert stem_ids == {"other", "bass", "drums"}
    for stem in project["stems"]:
        assert stem["audio_url"]
        r = client.get(stem["audio_url"])
        assert r.status_code == 200
    total_notes = sum(len(s["notes"]) for s in project["stems"])
    assert total_notes >= 5


@pytest.mark.parametrize("pitch_min", [21, 12])
def test_basic_pitch_full_range_and_c8_edge_case(client, tmp_path: Path, pitch_min: int):
    """Verify basic-pitch handles pitch_min_midi <= 21 and pitch_max_midi=108 without crashing or dropping C8."""
    sr = 44100
    dur = 1.5
    t = np.linspace(0.0, dur, int(sr * dur), endpoint=False)
    # C8 (MIDI 108 = 4186.01 Hz) + C4 (MIDI 60 = 261.63 Hz)
    c8_hz = 440.0 * (2.0 ** ((108 - 69) / 12.0))
    c4_hz = 440.0 * (2.0 ** ((60 - 69) / 12.0))
    sig = (0.45 * np.sin(2.0 * np.pi * c8_hz * t) + 0.35 * np.sin(2.0 * np.pi * c4_hz * t)).astype(np.float32)

    wav_path = tmp_path / f"c8_edge_{pitch_min}.wav"
    sf.write(str(wav_path), sig, sr, subtype="PCM_16")
    asset = client.post("/api/audio/import-path", json={"file_path": str(wav_path)}).json()

    _job_id, ev = wait_for_transcription(
        client,
        asset["audio_id"],
        {
            "mode": "polyphonic",
            "pitch_min_midi": pitch_min,
            "pitch_max_midi": 108,
            "confidence_threshold": 0.15,
            "min_note_duration_ms": 30,
        },
    )
    assert ev["stage"] == "completed", ev
    notes = ev["project"]["stems"][0]["notes"]
    midis = [n["midi"] for n in notes]
    assert 108 in midis, f"Expected C8 (108) not to be dropped, got {midis}"


def test_trim_coordinate_invariant(client, tmp_path: Path):
    from noteforge_backend.demo_audio import generate_demo_audio

    y_mel, sr, _ = generate_demo_audio("melody")
    pad_sec = 1.5
    padded = np.concatenate([np.zeros(int(pad_sec * sr), dtype=np.float32), y_mel])
    wav_path = tmp_path / "trimmed_melody.wav"
    sf.write(str(wav_path), padded, sr, subtype="PCM_16")

    asset = client.post("/api/audio/import-path", json={"file_path": str(wav_path)}).json()
    trim_start = 1.5
    trim_end = 5.5

    _job_id, ev = wait_for_transcription(
        client,
        asset["audio_id"],
        {
            "mode": "monophonic",
            "trim_start_sec": trim_start,
            "trim_end_sec": trim_end,
            "quantize_grid": "1/16",
        },
    )
    assert ev["stage"] == "completed", ev
    notes = ev["project"]["stems"][0]["notes"]
    assert len(notes) >= 4
    for n in notes:
        assert n["start_sec"] >= trim_start - 1e-6
        assert n["unquantized_start_sec"] >= trim_start - 1e-6
        assert n["start_sec"] <= trim_end + 0.25


def test_non_destructive_post_filters_and_manually_edited_protection(client):
    demo = client.post("/api/audio/demo", json={"preset": "melody"}).json()
    asset = demo["asset"]
    _job_id, ev = wait_for_transcription(
        client,
        asset["audio_id"],
        {"mode": "monophonic", "quantize_grid": "1/16"},
    )
    assert ev["stage"] == "completed", ev
    project = ev["project"]
    notes = project["stems"][0]["notes"]
    assert len(notes) >= 4

    # Mark first note as manually edited with an unaligned start & low confidence / out-of-range pitch
    edited_note = notes[0]
    edited_note["manually_edited"] = True
    edited_note["start_sec"] = 0.137
    edited_note["duration_sec"] = 0.311
    edited_note["unquantized_start_sec"] = 0.137
    edited_note["unquantized_duration_sec"] = 0.311
    edited_note["confidence"] = 0.05
    edited_note["midi"] = 96  # C7 - above pitch_max_midi=72 filter

    # Apply strict non-destructive filters & change quantize grid + reapply_quantize=True
    project["params"]["confidence_threshold"] = 0.90
    project["params"]["min_note_duration_ms"] = 400.0
    project["params"]["pitch_min_midi"] = 60
    project["params"]["pitch_max_midi"] = 72
    project["params"]["quantize_grid"] = "1/4"

    render_resp = client.post(
        "/api/musicxml/render",
        json={"project": project, "reapply_quantize": True},
    )
    assert render_resp.status_code == 200, render_resp.text
    rendered = render_resp.json()
    updated_notes = rendered["project"]["stems"][0]["notes"]

    # Non-destructive: all original notes are still retained in stem.notes
    assert len(updated_notes) == len(notes)

    # manually_edited note kept its exact timing despite reapply_quantize=True
    kept_edited = next(n for n in updated_notes if n["id"] == edited_note["id"])
    assert kept_edited["start_sec"] == pytest.approx(0.137, abs=1e-6)
    assert kept_edited["duration_sec"] == pytest.approx(0.311, abs=1e-6)
    assert kept_edited["manually_edited"] is True

    # Non-edited notes re-snapped to 1/4 beat grid (at 120 BPM, 1/4 beat = 0.5s)
    non_edited = [n for n in updated_notes if not n["manually_edited"]]
    assert len(non_edited) >= 1
    bps = rendered["project"]["bpm"] / 60.0
    for n in non_edited:
        beats = n["start_sec"] * bps
        assert beats == pytest.approx(round(beats), abs=1e-3)

    # Manually edited note (C7) still appears in rendered MusicXML even though pitch_max_midi=72
    assert "<octave>7</octave>" in rendered["musicxml"]


def test_fast_job_buffered_sse_and_websocket_replay(client):
    demo = client.post("/api/audio/demo", json={"preset": "melody"}).json()
    asset = demo["asset"]
    job_id, terminal_ev = wait_for_transcription(
        client,
        asset["audio_id"],
        {"mode": "monophonic", "quantize_grid": "1/16"},
    )
    assert terminal_ev["stage"] == "completed"

    # Connect to SSE AFTER completion -> must replay seq=0..completed immediately
    sse_events: list[dict] = []
    with client.stream("GET", f"/api/transcribe/{job_id}/events") as resp:
        assert resp.status_code == 200
        for line in resp.iter_lines():
            if line.startswith("data: "):
                sse_events.append(json.loads(line[6:]))

    assert len(sse_events) >= 2
    assert sse_events[0]["seq"] == 0
    assert sse_events[0]["stage"] == "decoding"
    assert sse_events[-1]["stage"] == "completed"
    assert sse_events[-1]["project"] is not None
    assert [e["seq"] for e in sse_events] == list(range(len(sse_events)))

    # Connect to WebSocket AFTER completion -> must replay seq=0..completed immediately
    ws_events: list[dict] = []
    with client.websocket_connect(f"/ws/transcribe/{job_id}") as ws:
        while True:
            try:
                raw = ws.receive_text()
            except Exception:
                break
            ev = json.loads(raw)
            ws_events.append(ev)
            if ev["stage"] in ("completed", "failed", "cancelled"):
                break

    assert len(ws_events) >= 2
    assert ws_events[0]["seq"] == 0
    assert ws_events[-1]["stage"] == "completed"
    assert ws_events[-1]["project"] is not None
    assert [e["seq"] for e in ws_events] == list(range(len(ws_events)))
