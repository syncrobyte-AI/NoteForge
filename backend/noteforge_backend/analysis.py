from __future__ import annotations

from dataclasses import dataclass
import librosa
import numpy as np

from .schemas import TimeSignatureStr

# Krumhansl-Schmuckler tonal profiles (C = index 0)
_MAJOR_PROFILE = np.array(
    [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88],
    dtype=np.float64,
)
_MINOR_PROFILE = np.array(
    [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17],
    dtype=np.float64,
)

_MAJOR_TONICS = ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]
_MINOR_TONICS = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "G#", "A", "Bb", "B"]


@dataclass
class AnalysisResult:
    bpm: float
    beat_times_sec: list[float]
    time_signature: TimeSignatureStr
    key: str


def _autocorr_at_lag(x: np.ndarray, lag: int) -> float:
    if lag <= 0 or lag >= len(x):
        return 0.0
    a = x[:-lag]
    b = x[lag:]
    a_zm = a - np.mean(a)
    b_zm = b - np.mean(b)
    denom = float(np.sqrt(np.sum(a_zm**2) * np.sum(b_zm**2)))
    if denom < 1e-9:
        return 0.0
    return float(np.sum(a_zm * b_zm) / denom)


def _detect_bpm_and_beats(y_22k: np.ndarray, sr: int = 22050) -> tuple[float, np.ndarray, np.ndarray]:
    hop_length = 512
    oenv = librosa.onset.onset_strength(y=y_22k, sr=sr, hop_length=hop_length)
    if len(oenv) < 8 or float(np.max(oenv)) <= 1e-7:
        return 120.0, np.array([], dtype=int), oenv

    tempo_raw, beat_frames = librosa.beat.beat_track(
        onset_envelope=oenv,
        sr=sr,
        hop_length=hop_length,
        trim=False,
    )
    raw_bpm = float(np.atleast_1d(tempo_raw)[0]) if np.size(tempo_raw) > 0 else 120.0
    if not np.isfinite(raw_bpm) or raw_bpm <= 0:
        raw_bpm = 120.0

    # Octave-normalization guard into [70, 165] BPM using onset autocorrelation energy
    fps = sr / hop_length
    ac = librosa.autocorrelate(oenv, max_size=min(len(oenv), int(fps * 4.0)))

    def _ac_energy_for_bpm(bpm_val: float) -> float:
        lag = int(round((60.0 / max(bpm_val, 20.0)) * fps))
        if lag <= 1 or lag >= len(ac):
            return 0.0
        lo = max(1, lag - 2)
        hi = min(len(ac), lag + 3)
        return float(np.max(ac[lo:hi]))

    bpm = raw_bpm
    if bpm < 70.0 or bpm > 165.0:
        raw_energy = max(_ac_energy_for_bpm(raw_bpm), 1e-9)
        candidates = []
        for mult in (0.5, 2.0, 0.25, 4.0):
            cand = raw_bpm * mult
            if 70.0 <= cand <= 165.0:
                candidates.append(cand)
        best_cand = None
        best_ratio = 0.0
        for cand in candidates:
            ratio = _ac_energy_for_bpm(cand) / raw_energy
            if ratio >= 0.85 and ratio > best_ratio:
                best_ratio = ratio
                best_cand = cand
        if best_cand is not None:
            bpm = best_cand
            # Re-run beat track with folded start_bpm for accurate beat grid
            tempo_refined, beat_frames = librosa.beat.beat_track(
                onset_envelope=oenv,
                sr=sr,
                hop_length=hop_length,
                start_bpm=bpm,
                trim=False,
            )
            refined_val = float(np.atleast_1d(tempo_refined)[0]) if np.size(tempo_refined) > 0 else bpm
            if 65.0 <= refined_val <= 175.0:
                bpm = refined_val

    bpm = float(np.clip(bpm, 40.0, 240.0))
    return round(bpm, 1), beat_frames, oenv


def _detect_time_signature(
    oenv: np.ndarray,
    beat_frames: np.ndarray,
    bpm: float,
    sr: int = 22050,
    hop_length: int = 512,
) -> TimeSignatureStr:
    if len(beat_frames) < 4 or len(oenv) < 16:
        return "4/4"

    # Extract beat-synchronous onset energy (plus small neighborhood peak around each beat)
    beat_env = np.zeros(len(beat_frames), dtype=np.float64)
    for i, bf in enumerate(beat_frames):
        lo = max(0, int(bf) - 2)
        hi = min(len(oenv), int(bf) + 3)
        beat_env[i] = float(np.max(oenv[lo:hi])) if hi > lo else 0.0

    # Score candidate bar groupings {2, 3, 4, 6} via autocorrelation + downbeat contrast
    scores: dict[int, float] = {}
    for k in (2, 3, 4, 6):
        if len(beat_env) <= k + 1:
            continue
        corr = _autocorr_at_lag(beat_env, k)
        # Compute best downbeat phase accent contrast for period k
        best_contrast = 0.0
        mean_all = float(np.mean(beat_env)) + 1e-9
        for phase in range(k):
            downbeats = beat_env[phase::k]
            others = np.delete(beat_env, np.arange(phase, len(beat_env), k))
            if len(downbeats) > 0 and len(others) > 0:
                contrast = (float(np.mean(downbeats)) - float(np.mean(others))) / mean_all
                best_contrast = max(best_contrast, contrast)
        # Slight preference against spurious k=2 or k=6 unless clearly dominant
        penalty = 0.12 if k == 2 else (0.08 if k == 6 else 0.0)
        scores[k] = 0.65 * max(0.0, corr) + 0.35 * max(0.0, best_contrast) - penalty

    if not scores:
        return "4/4"

    ranked = sorted(scores.items(), key=lambda kv: kv[1], reverse=True)
    best_k, best_score = ranked[0]
    # Compare against the strongest non-multiple competing grouping (k=6 is 2*3, not a rival to k=3)
    competing = [
        (k, sc)
        for k, sc in ranked[1:]
        if not (best_k == 3 and k == 6)
    ]
    runner_up_score = competing[0][1] if competing else 0.0

    # Sub-beat triplet vs duple onset energy ratio between consecutive beats.
    # Measure excess onset peak above local segment baseline so note decay
    # near f0 does not bias toward 1/3 beat over 1/2 beat.
    duple_vals = []
    triplet_vals = []
    for i in range(len(beat_frames) - 1):
        f0 = int(beat_frames[i])
        f1 = int(beat_frames[i + 1])
        span = f1 - f0
        if span >= 8:
            mid_lo = f0 + max(2, span // 5)
            mid_hi = f1 - max(2, span // 5)
            if mid_hi <= mid_lo:
                continue
            baseline = float(np.median(oenv[mid_lo:mid_hi]))
            duple_idx = min(len(oenv) - 1, f0 + span // 2)
            t1_idx = min(len(oenv) - 1, f0 + span // 3)
            t2_idx = min(len(oenv) - 1, f0 + (2 * span) // 3)
            d_excess = max(0.0, float(oenv[duple_idx]) - baseline)
            t_excess = max(0.0, 0.5 * float(oenv[t1_idx] + oenv[t2_idx]) - baseline)
            duple_vals.append(d_excess)
            triplet_vals.append(t_excess)

    duple_energy = float(np.mean(duple_vals)) if duple_vals else 0.0
    triplet_energy = float(np.mean(triplet_vals)) if triplet_vals else 0.0
    mean_beat_e = float(np.mean(beat_env)) + 1e-9
    has_subbeat_activity = triplet_energy > (mean_beat_e * 0.12)
    is_triplet_feel = has_subbeat_activity and (triplet_energy > (duple_energy * 1.35 + 1e-5))

    if (best_score - runner_up_score) < 0.08:
        return "4/4"

    if best_k == 3:
        return "6/8" if is_triplet_feel and bpm > 110.0 else "3/4"
    if best_k == 6:
        return "6/8"
    if best_k == 4:
        return "12/8" if is_triplet_feel else "4/4"
    if best_k == 2:
        return "6/8" if is_triplet_feel else "2/4"
    return "4/4"


def _detect_key(y_22k: np.ndarray, sr: int = 22050) -> str:
    if len(y_22k) < 4096:
        return "C major"

    # librosa.effects.harmonic calls hpss -> scipy.ndimage.median_filter(size=31);
    # require >= 16384 samples (>= 32 STFT frames) to avoid short-array OOB in scipy 1.14.1.
    y_harm = librosa.effects.harmonic(y_22k) if len(y_22k) >= 16384 else y_22k
    chroma = librosa.feature.chroma_cqt(y=y_harm, sr=sr, hop_length=512)
    if chroma.size == 0:
        return "C major"

    # Weight / filter by active voiced frames
    frame_energy = np.sum(chroma, axis=0)
    max_e = float(np.max(frame_energy))
    if max_e <= 1e-7:
        return "C major"

    active_mask = frame_energy >= (max_e * 0.1)
    if not np.any(active_mask):
        active_mask = np.ones(chroma.shape[1], dtype=bool)

    mean_chroma = np.mean(chroma[:, active_mask], axis=1)
    if float(np.std(mean_chroma)) < 1e-8:
        return "C major"

    best_corr = -2.0
    best_key = "C major"

    for shift in range(12):
        maj_rot = np.roll(_MAJOR_PROFILE, shift)
        min_rot = np.roll(_MINOR_PROFILE, shift)

        corr_maj = float(np.corrcoef(mean_chroma, maj_rot)[0, 1])
        corr_min = float(np.corrcoef(mean_chroma, min_rot)[0, 1])

        if np.isfinite(corr_maj) and corr_maj > best_corr:
            best_corr = corr_maj
            best_key = f"{_MAJOR_TONICS[shift]} major"
        if np.isfinite(corr_min) and corr_min > best_corr:
            best_corr = corr_min
            best_key = f"{_MINOR_TONICS[shift]} minor"

    return best_key


def analyze_audio(y: np.ndarray, sr: int) -> AnalysisResult:
    """Detect BPM, beat grid, time signature, and key signature."""
    if len(y) == 0:
        return AnalysisResult(bpm=120.0, beat_times_sec=[], time_signature="4/4", key="C major")

    if y.ndim > 1:
        y = np.mean(y, axis=1)

    y_22k = y.astype(np.float32)
    if sr != 22050:
        y_22k = librosa.resample(y_22k, orig_sr=sr, target_sr=22050).astype(np.float32)

    if len(y_22k) < 4096:
        return AnalysisResult(bpm=120.0, beat_times_sec=[], time_signature="4/4", key="C major")

    bpm, beat_frames, oenv = _detect_bpm_and_beats(y_22k, sr=22050)
    beat_times = librosa.frames_to_time(beat_frames, sr=22050, hop_length=512).tolist()
    ts = _detect_time_signature(oenv, beat_frames, bpm, sr=22050, hop_length=512)
    key = _detect_key(y_22k, sr=22050)

    return AnalysisResult(
        bpm=bpm,
        beat_times_sec=[round(float(t), 4) for t in beat_times],
        time_signature=ts,
        key=key,
    )
