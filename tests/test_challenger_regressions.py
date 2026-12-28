from __future__ import annotations

import base64
import io
from pathlib import Path
import time
import xml.etree.ElementTree as ET
import zipfile

import mido
import music21
import numpy as np
from pypdf import PdfReader
import pytest
import soundfile as sf

from conftest import wait_for_transcription


def _assert_all_exports_valid(client, project: dict) -> None:
    r_q = client.post("/api/export/midi", json={"project": project, "variant": "quantized"})
    assert r_q.status_code == 200, r_q.text
    assert mido.MidiFile(file=io.BytesIO(r_q.content)).type == 1

    r_u = client.post("/api/export/midi", json={"project": project, "variant": "unquantized"})
    assert r_u.status_code == 200, r_u.text
    assert mido.MidiFile(file=io.BytesIO(r_u.content)).type == 1

    r_xml = client.post("/api/export/musicxml", json={"project": project, "compressed": False})
    assert r_xml.status_code == 200, r_xml.text
    xml_txt = r_xml.content.decode("utf-8")
    root = ET.fromstring(xml_txt)
    assert root.tag == "score-partwise"
    assert root.attrib.get("version") == "4.0"
    music21.converter.parse(xml_txt, format="musicxml")

    r_mxl = client.post("/api/export/musicxml", json={"project": project, "compressed": True})
    assert r_mxl.status_code == 200, r_mxl.text
    with zipfile.ZipFile(io.BytesIO(r_mxl.content), "r") as zf:
        assert len(zf.namelist()) >= 1

    r_pdf = client.post("/api/export/pdf", json={"project": project})
    assert r_pdf.status_code == 200, r_pdf.text
    assert r_pdf.content.startswith(b"%PDF-")
    assert len(PdfReader(io.BytesIO(r_pdf.content)).pages) >= 1


@pytest.mark.parametrize("preset", ["melody", "bassline", "chords"])
def test_demo_audio_wav_determinism(client, tmp_path: Path, preset: str):
    from noteforge_backend.demo_audio import write_demo_wav

    p1 = tmp_path / f"{preset}_1.wav"
    p2 = tmp_path / f"{preset}_2.wav"
    write_demo_wav(preset, p1)
    write_demo_wav(preset, p2)
    assert p1.read_bytes() == p2.read_bytes()

    id1 = client.post("/api/audio/demo", json={"preset": preset}).json()["asset"]["audio_id"]
    id2 = client.post("/api/audio/demo", json={"preset": preset}).json()["asset"]["audio_id"]
    assert client.get(f"/api/audio/{id1}/stream").content == client.get(f"/api/audio/{id2}/stream").content


@pytest.mark.parametrize("kind", ["short_0.05s", "pure_silence"])
def test_short_and_silence_audio_all_modes_and_exports(client, tmp_path: Path, kind: str):
    sr = 44100
    if kind == "short_0.05s":
        t = np.linspace(0.0, 0.05, int(0.05 * sr), endpoint=False)
        sig = (0.5 * np.sin(2.0 * np.pi * 440.0 * t)).astype(np.float32)
    else:
        sig = np.zeros(int(2.0 * sr), dtype=np.float32)

    wav_path = tmp_path / f"{kind}.wav"
    sf.write(str(wav_path), sig, sr, subtype="PCM_16")
    asset = client.post("/api/audio/import-path", json={"file_path": str(wav_path)}).json()
    aid = asset["audio_id"]

    assert client.post(f"/api/audio/{aid}/auto-trim", json={}).status_code == 200
    assert client.get(f"/api/audio/{aid}/spectrogram").status_code == 200

    for mode in ("monophonic", "polyphonic", "bassline", "full_mix"):
        _jid, ev = wait_for_transcription(client, aid, {"mode": mode, "quantize_grid": "1/16"})
        assert ev["stage"] == "completed", f"{kind}/{mode}: {ev}"
        _assert_all_exports_valid(client, ev["project"])


@pytest.mark.parametrize("grid", ["off", "1/8T", "1/16T"])
def test_reapply_quantize_off_and_triplets_preserves_manual_edits(client, grid: str):
    demo = client.post("/api/audio/demo", json={"preset": "melody"}).json()
    _jid, ev = wait_for_transcription(
        client,
        demo["asset"]["audio_id"],
        {"mode": "monophonic", "quantize_grid": "1/16"},
    )
    assert ev["stage"] == "completed"
    proj = ev["project"]
    notes = proj["stems"][0]["notes"]
    assert len(notes) >= 4

    n_manual = notes[0]
    n_manual["manually_edited"] = True
    n_manual["start_sec"] = 0.1234
    n_manual["duration_sec"] = 0.3456
    n_manual["unquantized_start_sec"] = 0.1234
    n_manual["unquantized_duration_sec"] = 0.3456

    n_auto = notes[1]
    n_auto["manually_edited"] = False
    n_auto["unquantized_start_sec"] = 0.6123
    n_auto["unquantized_duration_sec"] = 0.4876

    proj["params"]["quantize_grid"] = grid
    resp = client.post("/api/musicxml/render", json={"project": proj, "reapply_quantize": True})
    assert resp.status_code == 200, resp.text
    upd = resp.json()["project"]
    upd_notes = upd["stems"][0]["notes"]

    got_manual = next(n for n in upd_notes if n["id"] == n_manual["id"])
    assert got_manual["start_sec"] == pytest.approx(0.1234, abs=1e-6)
    assert got_manual["duration_sec"] == pytest.approx(0.3456, abs=1e-6)

    got_auto = next(n for n in upd_notes if n["id"] == n_auto["id"])
    if grid == "off":
        assert got_auto["start_sec"] == pytest.approx(0.6123, abs=1e-6)
        assert got_auto["duration_sec"] == pytest.approx(0.4876, abs=1e-6)
    else:
        step = (1.0 / 3.0) if grid == "1/8T" else (1.0 / 6.0)
        beats = got_auto["start_sec"] * (upd["bpm"] / 60.0)
        assert abs(beats / step - round(beats / step)) < 1e-3

    _assert_all_exports_valid(client, upd)


def test_export_stress_drums_only_and_all_muted_stems(client):
    drums_only = {
        "format_version": "1.0",
        "project_name": "Drums Only Stress",
        "sample_rate": 44100,
        "duration_sec": 4.0,
        "bpm": 120.0,
        "detected_bpm": 120.0,
        "time_signature": "4/4",
        "detected_time_signature": "4/4",
        "key": "C major",
        "detected_key": "C major",
        "engine_tier": "Fast DSP Fallback",
        "params": {"mode": "full_mix", "quantize_grid": "1/8"},
        "stems": [
            {
                "id": "drums",
                "name": "Drums",
                "clef": "percussion",
                "midi_program": 0,
                "is_drum": True,
                "muted": False,
                "solo": False,
                "gain": 1.0,
                "audio_url": None,
                "notes": [
                    {
                        "id": "d1",
                        "stem_id": "drums",
                        "midi": 36,
                        "velocity": 100,
                        "start_sec": 0.0,
                        "duration_sec": 0.1,
                        "unquantized_start_sec": 0.0,
                        "unquantized_duration_sec": 0.1,
                        "pitch_bend_cents": 0.0,
                        "confidence": 0.9,
                        "manually_edited": False,
                    }
                ],
            }
        ],
        "musicxml": "",
    }
    _assert_all_exports_valid(client, drums_only)

    all_muted = dict(drums_only)
    all_muted["project_name"] = "All Muted Stress"
    all_muted["stems"] = [dict(drums_only["stems"][0], muted=True)]
    _assert_all_exports_valid(client, all_muted)


def test_concurrent_transcription_and_cancellation(client):
    aid_mel = client.post("/api/audio/demo", json={"preset": "melody"}).json()["asset"]["audio_id"]
    aid_ch = client.post("/api/audio/demo", json={"preset": "chords"}).json()["asset"]["audio_id"]

    j1 = client.post("/api/transcribe", json={"audio_id": aid_mel, "params": {"mode": "monophonic"}}).json()["job_id"]
    j2 = client.post("/api/transcribe", json={"audio_id": aid_ch, "params": {"mode": "polyphonic"}}).json()["job_id"]
    j3 = client.post("/api/transcribe", json={"audio_id": aid_mel, "params": {"mode": "full_mix"}}).json()["job_id"]

    assert client.post(f"/api/transcribe/{j3}/cancel").status_code == 200

    for jid in (j1, j2, j3):
        deadline = time.monotonic() + 45.0
        ev = None
        while time.monotonic() < deadline:
            ev = client.get(f"/api/transcribe/{jid}").json()
            if ev["stage"] in ("completed", "failed", "cancelled"):
                break
            time.sleep(0.05)
        assert ev is not None and ev["stage"] in ("completed", "cancelled"), f"job {jid}: {ev}"


@pytest.mark.parametrize(
    "bad_b64",
    [
        "!!!invalid_base64!!!",
        base64.b64encode(b"not a valid flac stream").decode("ascii"),
    ],
)
def test_load_corrupted_noteforge_embedded_audio_returns_400_or_422(bad_b64: str):
    """Regression: corrupted embedded_audio_flac_base64 in .noteforge must return 400/422, not 500."""
    from fastapi.testclient import TestClient
    from noteforge_backend.main import app

    payload = {
        "noteforge_json": {
            "format_version": "1.0",
            "project_name": "Corrupt Embedded Audio",
            "embedded_audio_flac_base64": bad_b64,
        }
    }
    with TestClient(app, raise_server_exceptions=False) as tc:
        resp = tc.post("/api/projects/load", json=payload)
        assert resp.status_code in (400, 422), (
            f"Expected HTTP 400/422 for corrupted embedded_audio_flac_base64, got {resp.status_code}: {resp.text}"
        )


@pytest.mark.parametrize("preset", ["melody", "bassline", "chords"])
def test_demo_metadata_includes_non_empty_label_matching_frontend_contract(client, preset: str):
    """Regression: src/types/noteforge.ts and useProjectStore.ts expect metadata.label on /api/audio/demo."""
    resp = client.post("/api/audio/demo", json={"preset": preset})
    assert resp.status_code == 200, resp.text
    meta = resp.json()["metadata"]
    assert isinstance(meta.get("label"), str) and len(meta["label"].strip()) > 0, (
        f"DemoPresetMetadata missing non-empty 'label' field (causes 'Loaded demo: undefined' toast in UI): {meta}"
    )
