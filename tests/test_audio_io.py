from __future__ import annotations

from pathlib import Path
import numpy as np
import pytest
import soundfile as sf


@pytest.mark.parametrize("ext", ["wav", "mp3", "flac", "ogg", "m4a", "mp4"])
def test_upload_decodes_all_supported_formats(client, media_factory, ext: str):
    media_path = media_factory(ext)
    with open(media_path, "rb") as f:
        resp = client.post(
            "/api/audio/upload",
            files={"file": (media_path.name, f, "application/octet-stream")},
        )
    assert resp.status_code == 200, resp.text
    asset = resp.json()
    assert asset["audio_id"]
    assert asset["source_path"] is None
    assert asset["sample_rate"] == 44100
    assert asset["duration_sec"] == pytest.approx(2.0, abs=0.15)
    assert len(asset["waveform_peaks"]) == 1200
    assert asset["audio_url"] == f"/api/audio/{asset['audio_id']}/stream"


def test_import_path_valid_and_missing_and_unsupported(client, media_factory, tmp_path: Path):
    mp3_path = media_factory("mp3")
    resp = client.post("/api/audio/import-path", json={"file_path": str(mp3_path)})
    assert resp.status_code == 200, resp.text
    asset = resp.json()
    assert asset["source_path"] == str(mp3_path.resolve())
    assert asset["sample_rate"] == 44100
    assert asset["duration_sec"] == pytest.approx(2.0, abs=0.15)

    missing_resp = client.post(
        "/api/audio/import-path",
        json={"file_path": str(tmp_path / "does_not_exist.wav")},
    )
    assert missing_resp.status_code == 404

    bad_ext = tmp_path / "notes.txt"
    bad_ext.write_text("not audio", encoding="utf-8")
    bad_resp = client.post("/api/audio/import-path", json={"file_path": str(bad_ext)})
    assert bad_resp.status_code == 400


def test_video_only_mp4_rejected_with_400(client, media_factory):
    vid_only = media_factory("video_only_mp4")

    with open(vid_only, "rb") as f:
        up_resp = client.post(
            "/api/audio/upload",
            files={"file": (vid_only.name, f, "video/mp4")},
        )
    assert up_resp.status_code == 400

    imp_resp = client.post("/api/audio/import-path", json={"file_path": str(vid_only)})
    assert imp_resp.status_code == 400


def test_auto_trim_and_invalid_trim_bounds_422(client, tmp_path: Path):
    sr = 44100
    lead_silence = np.zeros(int(0.6 * sr), dtype=np.float32)
    t = np.linspace(0.0, 1.0, sr, endpoint=False)
    tone = (0.6 * np.sin(2.0 * np.pi * 440.0 * t)).astype(np.float32)
    trail_silence = np.zeros(int(0.6 * sr), dtype=np.float32)
    padded = np.concatenate([lead_silence, tone, trail_silence])

    wav_path = tmp_path / "padded_silence.wav"
    sf.write(str(wav_path), padded, sr, subtype="PCM_16")

    imp = client.post("/api/audio/import-path", json={"file_path": str(wav_path)})
    assert imp.status_code == 200, imp.text
    asset = imp.json()
    audio_id = asset["audio_id"]

    trim_resp = client.post(f"/api/audio/{audio_id}/auto-trim", json={"threshold_db": -45.0})
    assert trim_resp.status_code == 200, trim_resp.text
    bounds = trim_resp.json()
    assert 0.45 <= bounds["trim_start_sec"] <= 0.62
    assert 1.58 <= bounds["trim_end_sec"] <= 1.75
    assert bounds["trim_end_sec"] > bounds["trim_start_sec"]

    # Invalid trim bounds must return 422
    for bad_params in [
        {"mode": "monophonic", "trim_start_sec": 1.0, "trim_end_sec": 1.0},
        {"mode": "monophonic", "trim_start_sec": 1.2, "trim_end_sec": 0.5},
        {"mode": "monophonic", "trim_start_sec": asset["duration_sec"] + 0.5},
    ]:
        bad_resp = client.post(
            "/api/transcribe",
            json={"audio_id": audio_id, "params": bad_params},
        )
        assert bad_resp.status_code == 422, bad_resp.text


def test_http_206_range_streaming_and_spectrogram(client):
    demo_resp = client.post("/api/audio/demo", json={"preset": "melody"})
    assert demo_resp.status_code == 200, demo_resp.text
    asset = demo_resp.json()["asset"]
    audio_id = asset["audio_id"]

    # Full stream 200
    full = client.get(f"/api/audio/{audio_id}/stream")
    assert full.status_code == 200
    assert full.headers.get("accept-ranges") == "bytes"
    assert full.content[:4] == b"RIFF"
    total_len = len(full.content)

    # Partial range 206
    part = client.get(f"/api/audio/{audio_id}/stream", headers={"Range": "bytes=0-1023"})
    assert part.status_code == 206
    assert part.headers.get("accept-ranges") == "bytes"
    assert part.headers.get("content-range") == f"bytes 0-1023/{total_len}"
    assert len(part.content) == 1024
    assert part.content == full.content[:1024]

    # Out-of-bounds range 416
    oob = client.get(
        f"/api/audio/{audio_id}/stream",
        headers={"Range": f"bytes={total_len + 10}-{total_len + 20}"},
    )
    assert oob.status_code == 416

    # Spectrogram endpoint
    spec_resp = client.get(
        f"/api/audio/{audio_id}/spectrogram",
        params={"start_sec": 0.0, "end_sec": 4.0, "max_frames": 200, "n_bins": 48},
    )
    assert spec_resp.status_code == 200, spec_resp.text
    spec = spec_resp.json()
    assert len(spec["freqs_hz"]) == 48
    assert 1 <= len(spec["times"]) <= 200
    assert len(spec["magnitudes_db"]) == 48
    assert len(spec["magnitudes_db"][0]) == len(spec["times"])
    flat_vals = [v for row in spec["magnitudes_db"] for v in row]
    assert min(flat_vals) >= 0.0 and max(flat_vals) <= 1.0
    assert max(flat_vals) > 0.5
