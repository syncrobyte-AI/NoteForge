from __future__ import annotations

import io
from pathlib import Path
import xml.etree.ElementTree as ET
import zipfile

import mido
import music21
import pretty_midi
from pypdf import PdfReader
import pytest
import soundfile as sf

from conftest import wait_for_transcription


def test_full_e2e_demo_transcribe_edit_and_all_exports(client, tmp_path: Path):
    # 1. Load Demo Audio ("chords" in G major, 3/4, 108 BPM -> grand staff + sharp key)
    demo = client.post("/api/audio/demo", json={"preset": "chords"}).json()
    asset = demo["asset"]

    _job_id, ev = wait_for_transcription(
        client,
        asset["audio_id"],
        {"mode": "polyphonic", "quantize_grid": "1/8", "confidence_threshold": 0.30},
        project_name="E2E Chords Suite",
    )
    assert ev["stage"] == "completed", ev
    project = ev["project"]
    bpm = project["bpm"]
    beat_sec = 60.0 / bpm

    # 2. Note Edit: insert a note that crosses a barline (tied note), has pitch bend & micro-timing,
    #    and ensure there is a rest gap as well as bass + treble pitches on grand staff
    stem = project["stems"][0]
    assert stem["clef"] == "grand"
    cross_bar_start = 2.5 * beat_sec  # Beat 3.5 in 3/4 -> crosses barline into bar 2
    cross_bar_dur = 2.0 * beat_sec
    stem["notes"].append(
        {
            "id": "manual_tie_note",
            "stem_id": stem["id"],
            "midi": 66,  # F#4 in G major
            "velocity": 102,
            "start_sec": cross_bar_start,
            "duration_sec": cross_bar_dur,
            "unquantized_start_sec": cross_bar_start + 0.017,
            "unquantized_duration_sec": cross_bar_dur - 0.021,
            "pitch_bend_cents": 45.0,
            "confidence": 1.0,
            "manually_edited": True,
            "lyric": None,
        }
    )
    # Also ensure at least one bass-range note (< 60) and one treble-range note (>= 60)
    stem["notes"].append(
        {
            "id": "manual_bass_note",
            "stem_id": stem["id"],
            "midi": 48,  # C3
            "velocity": 90,
            "start_sec": 0.0,
            "duration_sec": beat_sec,
            "unquantized_start_sec": 0.011,
            "unquantized_duration_sec": beat_sec,
            "pitch_bend_cents": -30.0,
            "confidence": 1.0,
            "manually_edited": True,
            "lyric": None,
        }
    )
    # Add a late measure note leaving a rest gap in between
    stem["notes"].append(
        {
            "id": "manual_late_rest_gap",
            "stem_id": stem["id"],
            "midi": 67,  # G4
            "velocity": 95,
            "start_sec": 9.0 * beat_sec,
            "duration_sec": beat_sec,
            "unquantized_start_sec": 9.0 * beat_sec + 0.008,
            "unquantized_duration_sec": beat_sec,
            "pitch_bend_cents": 0.0,
            "confidence": 1.0,
            "manually_edited": True,
            "lyric": None,
        }
    )

    render_resp = client.post(
        "/api/musicxml/render",
        json={"project": project, "reapply_quantize": False},
    )
    assert render_resp.status_code == 200, render_resp.text
    project = render_resp.json()["project"]

    # 3. Export Quantized MIDI (.mid)
    q_resp = client.post("/api/export/midi", json={"project": project, "variant": "quantized"})
    assert q_resp.status_code == 200, q_resp.text
    assert len(q_resp.content) > 0
    q_mid = mido.MidiFile(file=io.BytesIO(q_resp.content))
    assert q_mid.type == 1
    assert len(q_mid.tracks) >= 2
    meta_types = {msg.type for msg in q_mid.tracks[0] if msg.is_meta}
    assert {"set_tempo", "time_signature", "key_signature"}.issubset(meta_types)
    q_pm = pretty_midi.PrettyMIDI(io.BytesIO(q_resp.content))
    assert sum(len(inst.notes) for inst in q_pm.instruments) >= 3
    assert all(len(inst.pitch_bends) == 0 for inst in q_pm.instruments)

    # 4. Export Unquantized MIDI (.mid)
    u_resp = client.post("/api/export/midi", json={"project": project, "variant": "unquantized"})
    assert u_resp.status_code == 200, u_resp.text
    assert len(u_resp.content) > 0
    u_mid = mido.MidiFile(file=io.BytesIO(u_resp.content))
    assert u_mid.type == 1
    u_pm = pretty_midi.PrettyMIDI(io.BytesIO(u_resp.content))
    assert sum(len(inst.notes) for inst in u_pm.instruments) >= 3
    assert any(len(inst.pitch_bends) > 0 for inst in u_pm.instruments)
    # Unquantized bytes differ from quantized bytes due to micro-timing & pitch bends
    assert u_resp.content != q_resp.content

    # 5. Export MusicXML 4.0 (.musicxml)
    xml_resp = client.post("/api/export/musicxml", json={"project": project, "compressed": False})
    assert xml_resp.status_code == 200, xml_resp.text
    xml_text = xml_resp.content.decode("utf-8")
    root = ET.fromstring(xml_text)
    assert root.tag == "score-partwise"
    assert root.attrib.get("version") == "4.0"

    # Grand staff (treble + bass staves) or two PartStaff parts, barlines/measures, rests, ties
    assert root.find(".//measure") is not None
    assert root.find(".//rest") is not None
    assert root.find(".//tie") is not None
    assert len(root.findall(".//clef")) >= 2

    parsed_score = music21.converter.parse(xml_text, format="musicxml")
    assert len(parsed_score.parts) >= 2

    # 6. Export Compressed MusicXML (.mxl)
    mxl_resp = client.post("/api/export/musicxml", json={"project": project, "compressed": True})
    assert mxl_resp.status_code == 200, mxl_resp.text
    assert len(mxl_resp.content) > 0
    with zipfile.ZipFile(io.BytesIO(mxl_resp.content), "r") as zf:
        names = zf.namelist()
        xml_entries = [
            n for n in names
            if (n.endswith(".musicxml") or n.endswith(".xml")) and not n.startswith("META-INF/")
        ]
        assert len(xml_entries) >= 1, f"Unexpected .mxl entries: {names}"
        inner_root = ET.fromstring(zf.read(xml_entries[0]))
        assert inner_root.tag == "score-partwise"
    mxl_path = tmp_path / "export.mxl"
    mxl_path.write_bytes(mxl_resp.content)
    mxl_score = music21.converter.parse(str(mxl_path))
    assert len(mxl_score.parts) >= 2

    # 7. Export Printable Score (.pdf)
    pdf_resp = client.post("/api/export/pdf", json={"project": project})
    assert pdf_resp.status_code == 200, pdf_resp.text
    assert pdf_resp.content.startswith(b"%PDF-")
    reader = PdfReader(io.BytesIO(pdf_resp.content))
    assert len(reader.pages) >= 1


@pytest.mark.parametrize(
    ("key_str", "midi_val", "expected_step", "expected_alter"),
    [
        ("G major", 66, "F", "1"),   # Sharp key -> F#
        ("F major", 70, "B", "-1"),  # Flat key -> Bb
    ],
)
def test_musicxml_key_aware_enharmonic_spelling(
    client,
    key_str: str,
    midi_val: int,
    expected_step: str,
    expected_alter: str,
):
    project = {
        "format_version": "1.0",
        "project_name": f"Spelling {key_str}",
        "sample_rate": 44100,
        "duration_sec": 2.0,
        "bpm": 120.0,
        "detected_bpm": 120.0,
        "time_signature": "4/4",
        "detected_time_signature": "4/4",
        "key": key_str,
        "detected_key": key_str,
        "engine_tier": "Fast DSP Fallback",
        "params": {"mode": "monophonic", "quantize_grid": "1/4"},
        "stems": [
            {
                "id": "lead",
                "name": "Lead",
                "clef": "treble",
                "midi_program": 73,
                "is_drum": False,
                "muted": False,
                "solo": False,
                "gain": 1.0,
                "audio_url": None,
                "notes": [
                    {
                        "id": "n1",
                        "stem_id": "lead",
                        "midi": midi_val,
                        "velocity": 100,
                        "start_sec": 0.0,
                        "duration_sec": 0.5,
                        "unquantized_start_sec": 0.0,
                        "unquantized_duration_sec": 0.5,
                        "pitch_bend_cents": 0.0,
                        "confidence": 1.0,
                        "manually_edited": True,
                    }
                ],
            }
        ],
        "musicxml": "",
    }
    resp = client.post("/api/export/musicxml", json={"project": project, "compressed": False})
    assert resp.status_code == 200, resp.text
    root = ET.fromstring(resp.content.decode("utf-8"))
    pitches = root.findall(".//note/pitch")
    assert len(pitches) >= 1
    p = pitches[0]
    assert p.findtext("step") == expected_step
    assert p.findtext("alter") == expected_alter


def test_noteforge_save_load_roundtrip_without_source_path_live_recording(client, tmp_path: Path):
    """Simulate a live recording (source_path=None): edits, overrides, stem state & audio restore."""
    from noteforge_backend.demo_audio import generate_demo_audio

    y_mel, sr, _ = generate_demo_audio("melody")
    rec_wav = tmp_path / "live_mic_take.wav"
    sf.write(str(rec_wav), y_mel, sr, subtype="PCM_16")

    with open(rec_wav, "rb") as f:
        rec_resp = client.post(
            "/api/audio/record",
            files={"file": ("live_recording.wav", f, "audio/wav")},
        )
    assert rec_resp.status_code == 200, rec_resp.text
    asset = rec_resp.json()
    assert asset["source_path"] is None

    _job_id, ev = wait_for_transcription(
        client,
        asset["audio_id"],
        {"mode": "monophonic", "quantize_grid": "1/8"},
        project_name="Live Mic Session",
    )
    assert ev["stage"] == "completed", ev
    project = ev["project"]
    assert project["source_path"] is None

    # Apply note edit, tempo/key overrides, and stem state changes
    project["bpm"] = 132.0
    project["key"] = "D major"
    project["params"]["bpm_override"] = 132.0
    project["params"]["key_override"] = "D major"
    project["stems"][0]["muted"] = True
    project["stems"][0]["gain"] = 0.75
    project["stems"][0]["notes"].append(
        {
            "id": "live_edit_1",
            "stem_id": project["stems"][0]["id"],
            "midi": 74,
            "velocity": 110,
            "start_sec": 0.5,
            "duration_sec": 0.5,
            "unquantized_start_sec": 0.5,
            "unquantized_duration_sec": 0.5,
            "pitch_bend_cents": 0.0,
            "confidence": 1.0,
            "manually_edited": True,
            "lyric": "hey",
        }
    )

    save_resp = client.post("/api/projects/save", json={"project": project})
    assert save_resp.status_code == 200, save_resp.text
    saved_bundle = save_resp.json()
    assert saved_bundle["embedded_audio_flac_base64"]

    # Simulate loading on another machine/session where original audio_id is absent
    saved_bundle["audio_id"] = None
    saved_bundle["managed_audio_path"] = None

    load_resp = client.post("/api/projects/load", json={"noteforge_json": saved_bundle})
    assert load_resp.status_code == 200, load_resp.text
    restored = load_resp.json()

    assert restored["audio_id"] is not None
    assert restored["bpm"] == 132.0
    assert restored["key"] == "D major"
    assert restored["stems"][0]["muted"] is True
    assert restored["stems"][0]["gain"] == pytest.approx(0.75)
    assert any(n["id"] == "live_edit_1" and n["lyric"] == "hey" for n in restored["stems"][0]["notes"])

    stream_resp = client.get(f"/api/audio/{restored['audio_id']}/stream")
    assert stream_resp.status_code == 200
    assert stream_resp.content[:4] == b"RIFF"


def test_noteforge_save_load_roundtrip_with_source_path(client, media_factory):
    mp3_path = media_factory("mp3")
    imp = client.post("/api/audio/import-path", json={"file_path": str(mp3_path)})
    assert imp.status_code == 200, imp.text
    asset = imp.json()
    assert asset["source_path"] == str(mp3_path.resolve())

    _job_id, ev = wait_for_transcription(
        client,
        asset["audio_id"],
        {"mode": "monophonic", "quantize_grid": "1/16"},
        project_name="Imported MP3 Project",
    )
    assert ev["stage"] == "completed", ev
    project = ev["project"]
    project["bpm"] = 115.0
    project["key"] = "A minor"
    project["stems"][0]["solo"] = True

    save_resp = client.post("/api/projects/save", json={"project": project})
    assert save_resp.status_code == 200, save_resp.text
    saved = save_resp.json()

    load_resp = client.post("/api/projects/load", json={"noteforge_json": saved})
    assert load_resp.status_code == 200, load_resp.text
    restored = load_resp.json()

    assert restored["source_path"] == str(mp3_path.resolve())
    assert restored["bpm"] == 115.0
    assert restored["key"] == "A minor"
    assert restored["stems"][0]["solo"] is True
    assert restored["audio_id"] is not None
    stream_resp = client.get(f"/api/audio/{restored['audio_id']}/stream")
    assert stream_resp.status_code == 200
    assert stream_resp.content[:4] == b"RIFF"


def test_full_mix_noteforge_reload_clears_stale_stem_urls(client, tmp_path: Path):
    import shutil
    import numpy as np
    from noteforge_backend.config import get_sessions_dir
    from noteforge_backend.demo_audio import generate_demo_audio

    y_chords, sr, _ = generate_demo_audio("chords")
    y_bass, _, _ = generate_demo_audio("bassline")
    n = min(len(y_chords), len(y_bass))
    mix = 0.55 * y_chords[:n] + 0.55 * y_bass[:n]

    rng = np.random.default_rng(11)
    click_len = int(0.025 * sr)
    for beat_t in np.arange(0.0, n / sr - 0.05, 0.5):
        idx = int(beat_t * sr)
        burst = rng.normal(0.0, 0.35, click_len) * np.exp(-np.linspace(0, 8, click_len))
        mix[idx : idx + click_len] += burst.astype(np.float32)

    mix_wav = tmp_path / "full_mix_save_load.wav"
    sf.write(str(mix_wav), mix.astype(np.float32), sr, subtype="PCM_16")
    asset = client.post("/api/audio/import-path", json={"file_path": str(mix_wav)}).json()
    orig_audio_id = asset["audio_id"]

    _job_id, ev = wait_for_transcription(
        client,
        orig_audio_id,
        {"mode": "full_mix", "quantize_grid": "1/16"},
        project_name="Full Mix Save Load",
    )
    assert ev["stage"] == "completed", ev
    project = ev["project"]
    assert len(project["stems"]) >= 3
    assert all(stem["audio_url"] is not None for stem in project["stems"])

    save_resp = client.post("/api/projects/save", json={"project": project})
    assert save_resp.status_code == 200, save_resp.text
    saved_bundle = save_resp.json()

    # Delete the original session directory to simulate reloading in a clean session/machine
    orig_session_dir = get_sessions_dir() / orig_audio_id
    if orig_session_dir.exists():
        shutil.rmtree(orig_session_dir, ignore_errors=True)

    load_resp = client.post("/api/projects/load", json={"noteforge_json": saved_bundle})
    assert load_resp.status_code == 200, load_resp.text
    reloaded = load_resp.json()

    assert reloaded["audio_id"] is not None
    assert reloaded["audio_id"] != orig_audio_id
    stream_resp = client.get(f"/api/audio/{reloaded['audio_id']}/stream")
    assert stream_resp.status_code == 200

    for stem in reloaded["stems"]:
        if stem["audio_url"] is not None:
            stem_resp = client.get(stem["audio_url"])
            assert stem_resp.status_code == 200, f"Stale stem URL returned {stem_resp.status_code}: {stem['audio_url']}"
