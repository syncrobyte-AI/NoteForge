from __future__ import annotations

import tempfile
import uuid
from pathlib import Path
from typing import Callable

import librosa
import numpy as np
import soundfile as sf

from .schemas import (
    EngineTier,
    NoteEvent,
    QuantizeGrid,
    StemTrack,
    TranscriptionParams,
)
from .separation import butter_lowpass, separate_stems

_QUANTIZE_BEATS: dict[QuantizeGrid, float | None] = {
    "off": None,
    "1/4": 1.0,
    "1/8": 0.5,
    "1/16": 0.25,
    "1/32": 0.125,
    "1/8T": 1.0 / 3.0,
    "1/16T": 1.0 / 6.0,
}


def _new_note_id() -> str:
    return uuid.uuid4().hex[:12]


def quantize_notes(
    notes: list[NoteEvent],
    bpm: float,
    quantize_grid: QuantizeGrid,
    trim_start_sec: float = 0.0,
    only_unmodified: bool = True,
) -> list[NoteEvent]:
    """Snap notes to musical grid relative to trim_start_sec, keeping original timeline coords."""
    step_beats = _QUANTIZE_BEATS.get(quantize_grid)
    bps = max(bpm, 30.0) / 60.0
    result: list[NoteEvent] = []

    for note in notes:
        if only_unmodified and note.manually_edited:
            result.append(note)
            continue

        updated = note.model_copy()
        if step_beats is None:
            updated.start_sec = max(0.0, updated.unquantized_start_sec)
            updated.duration_sec = max(0.02, updated.unquantized_duration_sec)
        else:
            rel_start = max(0.0, updated.unquantized_start_sec - trim_start_sec)
            start_beats = round((rel_start * bps) / step_beats) * step_beats
            dur_beats = max(
                step_beats,
                round((updated.unquantized_duration_sec * bps) / step_beats) * step_beats,
            )
            updated.start_sec = round(trim_start_sec + (start_beats / bps), 6)
            updated.duration_sec = round(dur_beats / bps, 6)
        result.append(updated)

    result.sort(key=lambda n: (n.start_sec, n.midi))
    return result


def filter_active_notes(notes: list[NoteEvent], params: TranscriptionParams) -> list[NoteEvent]:
    """Apply non-destructive post-transcription filters; manually_edited notes always pass."""
    active: list[NoteEvent] = []
    for n in notes:
        if n.manually_edited:
            active.append(n)
            continue
        dur_ms = n.duration_sec * 1000.0
        if (
            n.confidence >= params.confidence_threshold
            and dur_ms >= params.min_note_duration_ms
            and params.pitch_min_midi <= n.midi <= params.pitch_max_midi
        ):
            active.append(n)
    return active


def _transcribe_pyin_line(
    y_trimmed_mono: np.ndarray,
    sr: int,
    stem_id: str,
    trim_start_sec: float,
    pitch_min_midi: int,
    pitch_max_midi: int,
    confidence_threshold: float,
    include_lyrics: bool = False,
    suboctave_guard: bool = False,
) -> list[NoteEvent]:
    if len(y_trimmed_mono) < 512:
        return []

    target_sr = 22050
    if sr != target_sr:
        y_22k = librosa.resample(y_trimmed_mono, orig_sr=sr, target_sr=target_sr).astype(np.float32)
    else:
        y_22k = y_trimmed_mono.astype(np.float32)

    if len(y_22k) < 2048:
        return []

    peak_amp = float(np.max(np.abs(y_22k)))
    if peak_amp < 1e-6:
        return []

    frame_length = 2048
    hop_length = 256
    fmin = float(librosa.midi_to_hz(max(21, pitch_min_midi)))
    fmax = float(librosa.midi_to_hz(min(108, max(pitch_min_midi + 1, pitch_max_midi))))

    f0, voiced_flag, voiced_prob = librosa.pyin(
        y_22k,
        fmin=fmin,
        fmax=fmax,
        sr=target_sr,
        frame_length=frame_length,
        hop_length=hop_length,
    )

    rms = librosa.feature.rms(y=y_22k, frame_length=frame_length, hop_length=hop_length)[0]
    rms_db = librosa.amplitude_to_db(rms, ref=peak_amp)

    # Align array lengths
    n_frames = min(len(f0), len(voiced_prob), len(rms_db))
    f0 = f0[:n_frames]
    voiced_prob = np.nan_to_num(voiced_prob[:n_frames], nan=0.0)
    rms_db = rms_db[:n_frames]

    # Permissive storage gate so post-transcription confidence filtering works non-destructively
    prob_gate = min(max(confidence_threshold * 0.45, 0.12), 0.25)
    active = (~np.isnan(f0)) & (f0 > 0) & (voiced_prob >= prob_gate) & (rms_db > -48.0)

    # Convert active f0 to continuous MIDI floats
    midi_frames = np.full(n_frames, np.nan, dtype=np.float64)
    valid_idx = np.where(active)[0]
    if len(valid_idx) == 0:
        return []
    midi_frames[valid_idx] = librosa.hz_to_midi(f0[valid_idx])

    # Smooth isolated 1-frame pitch-transition glitches inside contiguous voiced regions
    if len(valid_idx) >= 3:
        smoothed = midi_frames.copy()
        for i in range(1, n_frames - 1):
            if active[i - 1] and active[i] and active[i + 1]:
                smoothed[i] = float(np.median([midi_frames[i - 1], midi_frames[i], midi_frames[i + 1]]))
        midi_frames = smoothed

    # Optional sub-octave stabilization for bassline tracking
    if suboctave_guard and len(valid_idx) >= 5:
        rounded_valid = np.round(midi_frames[valid_idx])
        med_midi = float(np.median(rounded_valid))
        for i in valid_idx:
            # Fix isolated 1-frame or short downward octave glitches far below median
            if midi_frames[i] < med_midi - 10.5:
                if abs((midi_frames[i] + 12.0) - med_midi) <= 5.0:
                    midi_frames[i] += 12.0

    # Onset detection to split re-articulated same-pitch notes
    oenv = librosa.onset.onset_strength(y=y_22k, sr=target_sr, hop_length=hop_length)
    onset_frames = set(
        librosa.onset.onset_detect(
            onset_envelope=oenv,
            sr=target_sr,
            hop_length=hop_length,
            backtrack=False,
            delta=0.22,
            wait=max(3, int(0.09 * target_sr / hop_length)),
        ).tolist()
    )

    # Segment contiguous active frames with pitch stability & onset splits
    min_seg_frames = max(3, int(round(0.035 * target_sr / hop_length)))
    segments: list[tuple[int, int]] = []
    cur_start: int | None = None
    cur_pitch: int | None = None

    for i in range(n_frames):
        if not active[i]:
            if cur_start is not None:
                if (i - cur_start) >= min_seg_frames:
                    segments.append((cur_start, i))
                cur_start = None
                cur_pitch = None
            continue

        frame_midi = int(round(midi_frames[i]))
        if cur_start is None:
            cur_start = i
            cur_pitch = frame_midi
        else:
            pitch_changed = abs(frame_midi - (cur_pitch if cur_pitch is not None else frame_midi)) >= 1
            # Require at least min_seg_frames before splitting on onset or pitch change
            long_enough = (i - cur_start) >= min_seg_frames
            is_onset = (i in onset_frames) and ((i - cur_start) >= max(4, min_seg_frames + 2))
            if long_enough and (pitch_changed or is_onset):
                # Check if pitch change is genuine (>= 2 frames or clear change)
                if is_onset or (i + 1 < n_frames and active[i + 1] and abs(int(round(midi_frames[i + 1])) - cur_pitch) >= 1):
                    segments.append((cur_start, i))
                    cur_start = i
                    cur_pitch = frame_midi

    if cur_start is not None and (n_frames - cur_start) >= min_seg_frames:
        segments.append((cur_start, n_frames))

    frame_sec = hop_length / target_sr
    notes: list[NoteEvent] = []
    for s_f, e_f in segments:
        seg_midis = midi_frames[s_f:e_f]
        seg_midis = seg_midis[~np.isnan(seg_midis)]
        if len(seg_midis) == 0:
            continue

        med_midi_float = float(np.median(seg_midis))
        midi_int = int(np.clip(round(med_midi_float), 0, 127))
        cents = float(np.clip((med_midi_float - midi_int) * 100.0, -200.0, 200.0))

        seg_rms_db = float(np.mean(rms_db[s_f:e_f]))
        vel = int(np.clip(round(40 + ((seg_rms_db + 42.0) / 42.0) * 80.0), 40, 120))
        conf = float(np.clip(np.mean(voiced_prob[s_f:e_f]), 0.05, 1.0))

        raw_start = trim_start_sec + (s_f * frame_sec)
        raw_dur = max(0.025, (e_f - s_f) * frame_sec)

        notes.append(
            NoteEvent(
                id=_new_note_id(),
                stem_id=stem_id,
                midi=midi_int,
                velocity=vel,
                start_sec=round(raw_start, 6),
                duration_sec=round(raw_dur, 6),
                unquantized_start_sec=round(raw_start, 6),
                unquantized_duration_sec=round(raw_dur, 6),
                pitch_bend_cents=round(cents, 2),
                confidence=round(conf, 4),
                manually_edited=False,
                lyric="la" if include_lyrics else None,
            )
        )

    return notes


def _transcribe_basic_pitch_onnx(
    y_trimmed_mono: np.ndarray,
    sr: int,
    stem_id: str,
    trim_start_sec: float,
    pitch_min_midi: int,
    pitch_max_midi: int,
    confidence_threshold: float,
) -> list[NoteEvent]:
    if len(y_trimmed_mono) < 512 or float(np.max(np.abs(y_trimmed_mono))) < 1e-6:
        return []

    from basic_pitch import ICASSP_2022_MODEL_PATH
    from basic_pitch.inference import predict

    # SPEC §5.3 Frequency Clamp Guard (basic-pitch==0.4.0 workaround)
    min_freq = None if pitch_min_midi <= 21 else float(librosa.midi_to_hz(pitch_min_midi))
    max_freq = None if pitch_max_midi >= 108 else float(librosa.midi_to_hz(pitch_max_midi + 1))

    # Scale Basic Pitch inference thresholds cleanly while keeping permissive floor for post-filters
    frame_thresh = min(0.32, max(0.18, confidence_threshold * 0.85))
    onset_thresh = min(0.52, max(0.30, confidence_threshold * 1.35))

    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
        tmp_path = Path(tmp.name)

    try:
        sf.write(str(tmp_path), y_trimmed_mono.astype(np.float32), sr, subtype="PCM_16")
        _model_output, _midi_data, note_events = predict(
            str(tmp_path),
            model_or_model_path=ICASSP_2022_MODEL_PATH,
            onset_threshold=onset_thresh,
            frame_threshold=frame_thresh,
            minimum_note_length=55.0,
            minimum_frequency=min_freq,
            maximum_frequency=max_freq,
            melodia_trick=True,
        )
    finally:
        tmp_path.unlink(missing_ok=True)

    notes: list[NoteEvent] = []
    for ev in note_events:
        # ev: (start_time_s, end_time_s, pitch_midi, amplitude, pitch_bends)
        s_t, e_t, pitch_val, amp, bends = ev
        dur = max(0.025, float(e_t - s_t))
        midi_int = int(np.clip(round(float(pitch_val)), 0, 127))
        conf = float(np.clip(float(amp), 0.05, 1.0))
        vel = int(np.clip(round(25 + conf * 100), 1, 127))

        bend_cents = 0.0
        if bends is not None and len(bends) > 0:
            # Basic Pitch pitch_bends are in 1/3 semitone bins (~33.33 cents per bin)
            mean_bin = float(np.median(bends))
            bend_cents = float(np.clip(mean_bin * (100.0 / 3.0), -200.0, 200.0))

        raw_start = trim_start_sec + max(0.0, float(s_t))
        notes.append(
            NoteEvent(
                id=_new_note_id(),
                stem_id=stem_id,
                midi=midi_int,
                velocity=vel,
                start_sec=round(raw_start, 6),
                duration_sec=round(dur, 6),
                unquantized_start_sec=round(raw_start, 6),
                unquantized_duration_sec=round(dur, 6),
                pitch_bend_cents=round(bend_cents, 2),
                confidence=round(conf, 4),
                manually_edited=False,
                lyric=None,
            )
        )

    notes.sort(key=lambda n: (n.start_sec, n.midi))
    return notes


def _transcribe_drums_percussion(
    y_perc_trimmed: np.ndarray,
    sr: int,
    stem_id: str,
    trim_start_sec: float,
) -> list[NoteEvent]:
    if len(y_perc_trimmed) < 1024:
        return []
    peak = float(np.max(np.abs(y_perc_trimmed)))
    if peak < 1e-4:
        return []

    target_sr = 22050
    y_22k = (
        librosa.resample(y_perc_trimmed, orig_sr=sr, target_sr=target_sr).astype(np.float32)
        if sr != target_sr
        else y_perc_trimmed.astype(np.float32)
    )
    if len(y_22k) < 2048:
        return []
    hop_length = 256
    oenv = librosa.onset.onset_strength(y=y_22k, sr=target_sr, hop_length=hop_length)
    if float(np.max(oenv)) < 1e-4:
        return []

    onset_times = librosa.onset.onset_detect(
        onset_envelope=oenv,
        sr=target_sr,
        hop_length=hop_length,
        units="time",
        delta=0.2,
        wait=max(2, int(0.06 * target_sr / hop_length)),
    )

    notes: list[NoteEvent] = []
    win_samples = int(0.05 * target_sr)
    for t_rel in onset_times:
        idx = int(round(t_rel * target_sr))
        seg = y_22k[idx : min(len(y_22k), idx + win_samples)]
        if len(seg) < 64:
            continue
        seg_rms = float(np.sqrt(np.mean(seg**2)))
        if seg_rms < peak * 0.03:
            continue

        # 3-band spectral energy classification: Kick (36), Snare (38), Closed Hi-Hat (42)
        spec = np.abs(np.fft.rfft(seg * np.hanning(len(seg))))
        freqs = np.fft.rfftfreq(len(seg), d=1.0 / target_sr)
        e_low = float(np.sum(spec[freqs < 180.0] ** 2))
        e_mid = float(np.sum(spec[(freqs >= 180.0) & (freqs <= 2500.0)] ** 2))
        e_high = float(np.sum(spec[freqs > 2500.0] ** 2))
        total_e = e_low + e_mid + e_high + 1e-12

        if e_low >= e_mid and e_low >= e_high:
            drum_midi = 36
        elif e_mid >= e_high:
            drum_midi = 38
        else:
            drum_midi = 42

        conf = float(np.clip(seg_rms / max(peak, 1e-6) * 1.4, 0.25, 0.98))
        vel = int(np.clip(round(45 + conf * 75), 30, 120))
        raw_start = trim_start_sec + float(t_rel)
        notes.append(
            NoteEvent(
                id=_new_note_id(),
                stem_id=stem_id,
                midi=drum_midi,
                velocity=vel,
                start_sec=round(raw_start, 6),
                duration_sec=0.1,
                unquantized_start_sec=round(raw_start, 6),
                unquantized_duration_sec=0.1,
                pitch_bend_cents=0.0,
                confidence=round(conf, 4),
                manually_edited=False,
                lyric=None,
            )
        )

    return notes


def run_transcription_pipeline(
    audio_id: str,
    y_full: np.ndarray,
    sr: int,
    params: TranscriptionParams,
    bpm: float,
    engine_tier_default: EngineTier,
    cancel_check: Callable[[], bool] | None = None,
    progress_cb: Callable[[str, float], None] | None = None,
) -> tuple[EngineTier, list[StemTrack]]:
    """Run the requested transcription mode across [trim_start_sec, trim_end_sec]."""
    if y_full.ndim > 1:
        y_mono_full = np.mean(y_full, axis=1).astype(np.float32)
    else:
        y_mono_full = y_full.astype(np.float32)

    total_dur = len(y_mono_full) / sr
    trim_start = max(0.0, float(params.trim_start_sec))
    trim_end = total_dur if params.trim_end_sec is None else min(total_dur, float(params.trim_end_sec))

    s_idx = max(0, int(round(trim_start * sr)))
    e_idx = min(len(y_mono_full), int(round(trim_end * sr)))
    y_trimmed = y_mono_full[s_idx:e_idx]

    if cancel_check and cancel_check():
        raise InterruptedError("Job cancelled")

    mode = params.mode
    stems: list[StemTrack] = []
    engine_tier: EngineTier = engine_tier_default

    if mode == "monophonic":
        if progress_cb:
            progress_cb("Transcribing monophonic lead...", 0.55)
        raw_notes = _transcribe_pyin_line(
            y_trimmed_mono=y_trimmed,
            sr=sr,
            stem_id="lead",
            trim_start_sec=trim_start,
            pitch_min_midi=params.pitch_min_midi,
            pitch_max_midi=params.pitch_max_midi,
            confidence_threshold=params.confidence_threshold,
            include_lyrics=params.include_lyric_placeholders,
            suboctave_guard=False,
        )
        q_notes = quantize_notes(raw_notes, bpm=bpm, quantize_grid=params.quantize_grid, trim_start_sec=trim_start)
        stems.append(
            StemTrack(
                id="lead",
                name="Lead",
                clef="treble",
                midi_program=73,
                is_drum=False,
                notes=q_notes,
            )
        )

    elif mode == "polyphonic":
        if progress_cb:
            progress_cb("Transcribing polyphonic notes (Basic Pitch ONNX)...", 0.55)
        raw_notes = _transcribe_basic_pitch_onnx(
            y_trimmed_mono=y_trimmed,
            sr=sr,
            stem_id="piano",
            trim_start_sec=trim_start,
            pitch_min_midi=params.pitch_min_midi,
            pitch_max_midi=params.pitch_max_midi,
            confidence_threshold=params.confidence_threshold,
        )
        q_notes = quantize_notes(raw_notes, bpm=bpm, quantize_grid=params.quantize_grid, trim_start_sec=trim_start)
        stems.append(
            StemTrack(
                id="piano",
                name="Polyphonic",
                clef="grand",
                midi_program=0,
                is_drum=False,
                notes=q_notes,
            )
        )

    elif mode == "bassline":
        if progress_cb:
            progress_cb("Transcribing bassline...", 0.55)
        y_bass = butter_lowpass(y_trimmed, cutoff_hz=360.0, sr=sr, order=4)
        bass_min = max(params.pitch_min_midi, 28) if params.pitch_min_midi <= 28 else params.pitch_min_midi
        bass_max = min(params.pitch_max_midi, 67) if params.pitch_max_midi >= 67 else params.pitch_max_midi
        if bass_max <= bass_min:
            bass_min, bass_max = 28, 67

        raw_notes = _transcribe_pyin_line(
            y_trimmed_mono=y_bass,
            sr=sr,
            stem_id="bass",
            trim_start_sec=trim_start,
            pitch_min_midi=bass_min,
            pitch_max_midi=bass_max,
            confidence_threshold=params.confidence_threshold,
            include_lyrics=False,
            suboctave_guard=True,
        )
        q_notes = quantize_notes(raw_notes, bpm=bpm, quantize_grid=params.quantize_grid, trim_start_sec=trim_start)
        stems.append(
            StemTrack(
                id="bass",
                name="Bass",
                clef="bass",
                midi_program=33,
                is_drum=False,
                notes=q_notes,
            )
        )

    elif mode == "full_mix":
        if progress_cb:
            progress_cb("Separating audio stems...", 0.40)
        engine_tier, separated = separate_stems(
            audio_id=audio_id,
            y_full=y_full,
            sr=sr,
            trim_start_sec=trim_start,
            trim_end_sec=trim_end,
            cancel_check=cancel_check,
        )

        total_s = max(1, len(separated))
        for idx, sep in enumerate(separated):
            if cancel_check and cancel_check():
                raise InterruptedError("Job cancelled")
            if progress_cb:
                progress_cb(
                    f"Transcribing {sep.name} stem...",
                    0.50 + 0.30 * (idx / total_s),
                )

            if sep.stem_id == "vocals":
                raw = _transcribe_pyin_line(
                    y_trimmed_mono=sep.samples_trimmed,
                    sr=sr,
                    stem_id=sep.stem_id,
                    trim_start_sec=trim_start,
                    pitch_min_midi=max(params.pitch_min_midi, 36),
                    pitch_max_midi=min(params.pitch_max_midi, 96),
                    confidence_threshold=params.confidence_threshold,
                    include_lyrics=params.include_lyric_placeholders,
                    suboctave_guard=False,
                )
            elif sep.stem_id == "bass":
                y_b = butter_lowpass(sep.samples_trimmed, cutoff_hz=360.0, sr=sr, order=4)
                raw = _transcribe_pyin_line(
                    y_trimmed_mono=y_b,
                    sr=sr,
                    stem_id=sep.stem_id,
                    trim_start_sec=trim_start,
                    pitch_min_midi=28,
                    pitch_max_midi=67,
                    confidence_threshold=params.confidence_threshold,
                    include_lyrics=False,
                    suboctave_guard=True,
                )
            elif sep.stem_id == "drums":
                raw = _transcribe_drums_percussion(
                    y_perc_trimmed=sep.samples_trimmed,
                    sr=sr,
                    stem_id=sep.stem_id,
                    trim_start_sec=trim_start,
                )
            else:  # "other" / Harmonic
                raw = _transcribe_basic_pitch_onnx(
                    y_trimmed_mono=sep.samples_trimmed,
                    sr=sr,
                    stem_id=sep.stem_id,
                    trim_start_sec=trim_start,
                    pitch_min_midi=params.pitch_min_midi,
                    pitch_max_midi=params.pitch_max_midi,
                    confidence_threshold=params.confidence_threshold,
                )

            q_notes = quantize_notes(
                raw,
                bpm=bpm,
                quantize_grid=params.quantize_grid,
                trim_start_sec=trim_start,
            )
            stems.append(
                StemTrack(
                    id=sep.stem_id,
                    name=sep.name,
                    clef=sep.clef,
                    midi_program=sep.midi_program,
                    is_drum=sep.is_drum,
                    audio_url=sep.audio_url,
                    notes=q_notes,
                )
            )
    else:
        raise ValueError(f"Unsupported transcription mode: {mode}")

    return engine_tier, stems
