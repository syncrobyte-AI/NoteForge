from __future__ import annotations

from pathlib import Path
import numpy as np
import soundfile as sf

from .config import CANONICAL_SAMPLE_RATE
from .schemas import DemoPreset, DemoPresetMetadata

DEMO_SAMPLE_RATE = CANONICAL_SAMPLE_RATE


def _midi_to_hz(midi: int) -> float:
    return 440.0 * (2.0 ** ((midi - 69) / 12.0))


def _synthesize_tone(
    freqs_hz: list[float],
    duration_sec: float,
    sr: int = DEMO_SAMPLE_RATE,
    amplitude: float = 0.75,
    harmonic_weights: tuple[float, ...] = (1.0, 0.42, 0.2, 0.08),
    pulse_beats: int = 1,
) -> np.ndarray:
    """Synthesize an additive harmonic tone with clean ADSR envelope."""
    n_samples = max(1, int(round(duration_sec * sr)))
    t = np.arange(n_samples, dtype=np.float64) / sr

    signal = np.zeros(n_samples, dtype=np.float64)
    for f0 in freqs_hz:
        voice = np.zeros(n_samples, dtype=np.float64)
        for h_idx, weight in enumerate(harmonic_weights, start=1):
            freq = f0 * h_idx
            if freq < sr * 0.45:
                voice += weight * np.sin(2.0 * np.pi * freq * t)
        signal += voice

    if len(freqs_hz) > 0:
        signal /= max(1.0, np.sqrt(len(freqs_hz)) * sum(harmonic_weights) * 0.6)

    # 12ms attack, 25ms release ADSR envelope with slight natural decay
    env = np.ones(n_samples, dtype=np.float64)
    attack_n = min(n_samples // 3, int(0.012 * sr))
    release_n = min(n_samples // 3, int(0.025 * sr))

    if attack_n > 0:
        env[:attack_n] = np.linspace(0.0, 1.0, attack_n)
    if release_n > 0:
        env[-release_n:] = np.linspace(1.0, 0.0, release_n)

    # Natural acoustic decay across the note
    decay = np.exp(-1.1 * t / max(duration_sec, 0.1))
    env *= 0.65 + 0.35 * decay

    # Optional subtle beat-pulse modulation for multi-beat held chords/notes
    # so beat tracking hears the exact pulse without breaking pitch continuity.
    if pulse_beats > 1:
        beat_len = n_samples / pulse_beats
        pulse_env = np.ones(n_samples, dtype=np.float64)
        for b in range(1, pulse_beats):
            idx = int(round(b * beat_len))
            dip = min(int(0.018 * sr), idx, n_samples - idx)
            rise = min(int(0.012 * sr), n_samples - idx)
            if dip > 2 and rise > 2:
                pulse_env[idx - dip : idx] *= np.linspace(1.0, 0.55, dip)
                pulse_env[idx : idx + rise] *= np.linspace(0.55, 0.88, rise)
        env *= pulse_env

    return (signal * env * amplitude).astype(np.float32)


def generate_demo_audio(preset: DemoPreset) -> tuple[np.ndarray, int, DemoPresetMetadata]:
    """Generate deterministic 44.1 kHz mono float32 audio and expected metadata."""
    sr = DEMO_SAMPLE_RATE

    if preset == "melody":
        bpm = 120.0
        beat_sec = 60.0 / bpm
        # 4 bars in 4/4 (16 beats = 8.0s), C major
        events: list[tuple[int, float]] = [
            (60, 1.0), (62, 1.0), (64, 1.0), (67, 1.0),
            (69, 1.0), (67, 1.0), (64, 2.0),
            (65, 1.0), (64, 1.0), (62, 1.0), (60, 1.0),
            (62, 1.5), (64, 0.5), (60, 2.0),
        ]
        segments: list[np.ndarray] = []
        beat_cursor = 0.0
        for midi, beats in events:
            dur = beats * beat_sec
            # Leave a tiny 12ms gap on repeated/adjacent notes for crisp onset separation
            sound_dur = max(0.04, dur - 0.012)
            gap_n = max(0, int(round(dur * sr)) - int(round(sound_dur * sr)))
            is_downbeat = abs((beat_cursor % 4.0)) < 1e-6
            amp = 0.90 if is_downbeat else 0.68
            beat_cursor += beats
            tone = _synthesize_tone(
                [_midi_to_hz(midi)],
                sound_dur,
                sr=sr,
                amplitude=amp,
                harmonic_weights=(1.0, 0.45, 0.22, 0.08),
                pulse_beats=int(beats) if beats >= 2.0 else 1,
            )
            segments.append(tone)
            if gap_n > 0:
                segments.append(np.zeros(gap_n, dtype=np.float32))

        audio = np.concatenate(segments)
        meta = DemoPresetMetadata(
            preset="melody",
            label="Melody (C Maj, 120 BPM)",
            recommended_mode="monophonic",
            bpm=120.0,
            time_signature="4/4",
            key="C major",
            duration_sec=float(len(audio) / sr),
            expected_midis=[m for m, _ in events],
        )
        return audio, sr, meta

    if preset == "bassline":
        bpm = 100.0
        beat_sec = 60.0 / bpm
        # 4 bars in 4/4 (16 beats = 9.6s), A minor
        events = [
            (33, 2.0), (36, 1.0), (38, 1.0),
            (40, 2.0), (43, 1.0), (40, 1.0),
            (41, 2.0), (38, 2.0),
            (40, 2.0), (33, 2.0),
        ]
        segments = []
        for idx, (midi, beats) in enumerate(events):
            dur = beats * beat_sec
            sound_dur = max(0.05, dur - 0.014)
            gap_n = max(0, int(round(dur * sr)) - int(round(sound_dur * sr)))
            amp = 0.88 if idx in (0, 3, 6, 8) else 0.76
            # Richer low-end harmonic profile so both pYIN and onset strength lock cleanly
            tone = _synthesize_tone(
                [_midi_to_hz(midi)],
                sound_dur,
                sr=sr,
                amplitude=amp,
                harmonic_weights=(1.0, 0.55, 0.28, 0.12),
                pulse_beats=int(beats) if beats >= 2.0 else 1,
            )
            segments.append(tone)
            if gap_n > 0:
                segments.append(np.zeros(gap_n, dtype=np.float32))

        audio = np.concatenate(segments)
        meta = DemoPresetMetadata(
            preset="bassline",
            label="Bassline (A Min, 100 BPM)",
            recommended_mode="bassline",
            bpm=100.0,
            time_signature="4/4",
            key="A minor",
            duration_sec=float(len(audio) / sr),
            expected_midis=[m for m, _ in events],
        )
        return audio, sr, meta

    if preset == "chords":
        bpm = 108.0
        beat_sec = 60.0 / bpm
        # 4 bars in 3/4 (12 beats = ~6.67s), G major
        chords: list[tuple[list[int], float]] = [
            ([55, 59, 62], 3.0),
            ([60, 64, 67], 3.0),
            ([62, 66, 69], 3.0),
            ([55, 59, 62], 3.0),
        ]
        segments = []
        for midis, beats in chords:
            # 3/4 waltz-style chord pulse: accented downbeat (beat 1) + softer beats 2 & 3
            # so beat tracking & 3/4 meter detection lock to 108 BPM / 3/4 while Basic Pitch
            # recovers every triad cleanly.
            beat_amps = (0.90, 0.45, 0.40)
            for b_amp in beat_amps:
                sound_dur = max(0.06, beat_sec - 0.014)
                gap_n = max(0, int(round(beat_sec * sr)) - int(round(sound_dur * sr)))
                tone = _synthesize_tone(
                    [_midi_to_hz(m) for m in midis],
                    sound_dur,
                    sr=sr,
                    amplitude=b_amp,
                    harmonic_weights=(1.0, 0.32, 0.12, 0.04),
                    pulse_beats=1,
                )
                segments.append(tone)
                if gap_n > 0:
                    segments.append(np.zeros(gap_n, dtype=np.float32))

        audio = np.concatenate(segments)
        expected_midis = [m for triad, _ in chords for m in triad]
        meta = DemoPresetMetadata(
            preset="chords",
            label="Chords (G Maj, 3/4)",
            recommended_mode="polyphonic",
            bpm=108.0,
            time_signature="3/4",
            key="G major",
            duration_sec=float(len(audio) / sr),
            expected_midis=expected_midis,
        )
        return audio, sr, meta

    raise ValueError(f"Unsupported demo preset: {preset}")


def write_demo_wav(preset: DemoPreset, output_path: Path) -> DemoPresetMetadata:
    audio, sr, meta = generate_demo_audio(preset)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(output_path), audio, sr, subtype="PCM_16")
    return meta
