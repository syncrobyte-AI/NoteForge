from __future__ import annotations

from collections import defaultdict
from fractions import Fraction
import io
import math
import re
import tempfile
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
from matplotlib.backends.backend_pdf import PdfPages
import matplotlib.pyplot as plt
from matplotlib.patches import Ellipse
import mido
from music21 import chord as m21_chord
from music21 import clef as m21_clef
from music21 import duration as m21_duration
from music21 import key as m21_key
from music21 import layout as m21_layout
from music21 import metadata as m21_metadata
from music21 import meter as m21_meter
from music21 import note as m21_note
from music21 import pitch as m21_pitch
from music21 import stream as m21_stream
from music21 import tempo as m21_tempo
from music21.musicxml.m21ToXml import GeneralObjectExporter

from .schemas import NoteEvent, ProjectData, StemTrack
from .transcription import filter_active_notes

_MIDO_VALID_KEYS = {
    "C", "G", "D", "A", "E", "B", "F#", "C#",
    "F", "Bb", "Eb", "Ab", "Db", "Gb", "Cb",
    "Am", "Em", "Bm", "F#m", "C#m", "G#m", "D#m", "A#m",
    "Dm", "Gm", "Cm", "Fm", "Bbm", "Ebm", "Abm",
}


def _parse_key_parts(key_str: str) -> tuple[str, str]:
    parts = (key_str or "C major").strip().split()
    tonic = parts[0] if parts else "C"
    mode = parts[1].lower() if len(parts) > 1 else "major"
    if mode not in ("major", "minor"):
        mode = "major"
    return tonic, mode


def _to_mido_key_name(key_str: str) -> str:
    tonic, mode = _parse_key_parts(key_str)
    # Normalize unicode flats/sharps
    tonic_norm = tonic.replace("♭", "b").replace("♯", "#")
    candidate = f"{tonic_norm}m" if mode == "minor" else tonic_norm
    if candidate in _MIDO_VALID_KEYS:
        return candidate
    enharmonic = {
        "Dbm": "C#m",
        "Gbm": "F#m",
        "Cbm": "Bm",
        "D#": "Eb",
        "G#": "Ab",
        "A#": "Bb",
    }
    if tonic_norm in enharmonic:
        cand2 = f"{enharmonic[tonic_norm]}m" if mode == "minor" else enharmonic[tonic_norm]
        if cand2 in _MIDO_VALID_KEYS:
            return cand2
    return "Am" if mode == "minor" else "C"


def _to_music21_key(key_str: str) -> m21_key.Key:
    tonic, mode = _parse_key_parts(key_str)
    m21_tonic = tonic.replace("b", "-")
    try:
        return m21_key.Key(m21_tonic, mode)
    except Exception:
        return m21_key.Key("C", "major")


def _spell_pitch_for_key(midi_val: int, key_obj: m21_key.Key) -> m21_pitch.Pitch:
    p = m21_pitch.Pitch(midi=int(max(0, min(127, midi_val))))
    # Prefer scale pitches from the current key first
    scale_pitches = key_obj.getScale().getPitches()
    pc = p.pitchClass
    for sp in scale_pitches:
        if sp.pitchClass == pc:
            p.name = sp.name
            return p

    # Otherwise align accidentals with key signature direction (sharps vs flats)
    if p.accidental is not None and p.accidental.alter != 0:
        if key_obj.sharps < 0 and p.accidental.alter > 0:
            p = p.getEnharmonic()
        elif key_obj.sharps > 0 and p.accidental.alter < 0:
            p = p.getEnharmonic()
    return p


def _snap_ql(ql: float, quantize_grid: str) -> float:
    if quantize_grid in ("1/8T", "1/16T"):
        denom = 6
    else:
        denom = 8
    snapped = Fraction(max(1, round(ql * denom)), denom)
    return float(snapped)


def _snap_offset_ql(ql: float, quantize_grid: str) -> float:
    if quantize_grid in ("1/8T", "1/16T"):
        denom = 6
    else:
        denom = 8
    snapped = Fraction(max(0, round(ql * denom)), denom)
    return float(snapped)


def _active_stems_for_export(project: ProjectData) -> list[StemTrack]:
    non_muted = [s for s in project.stems if not s.muted]
    soloed = [s for s in non_muted if s.solo]
    return soloed if soloed else non_muted


def _populate_part_with_notes(
    part: m21_stream.Part,
    notes: list[NoteEvent],
    bpm: float,
    trim_start_sec: float,
    quantize_grid: str,
    key_obj: m21_key.Key,
    time_sig_str: str,
    clef_obj: m21_clef.Clef,
    measure_ql: float,
) -> None:
    part.append(clef_obj)
    part.append(key_obj)
    part.append(m21_meter.TimeSignature(time_sig_str))
    part.append(m21_tempo.MetronomeMark(number=round(bpm, 1)))

    if not notes:
        r = m21_note.Rest(quarterLength=measure_ql)
        part.insert(0.0, r)
        part.makeMeasures(inPlace=True)
        return

    bps = max(bpm, 30.0) / 60.0
    # Group simultaneous notes by snapped quarter-length offset
    grouped: dict[float, list[NoteEvent]] = defaultdict(list)
    for n in notes:
        rel_start = max(0.0, n.start_sec - trim_start_sec)
        off_ql = _snap_offset_ql(rel_start * bps, quantize_grid)
        grouped[off_ql].append(n)

    for off_ql in sorted(grouped.keys()):
        group = grouped[off_ql]
        # Deduplicate identical MIDI pitches at the exact same offset
        unique_by_midi: dict[int, NoteEvent] = {}
        for item in group:
            if item.midi not in unique_by_midi:
                unique_by_midi[item.midi] = item
        deduped = list(unique_by_midi.values())

        if len(deduped) == 1:
            item = deduped[0]
            dur_ql = _snap_ql(item.duration_sec * bps, quantize_grid)
            p = _spell_pitch_for_key(item.midi, key_obj)
            m_note = m21_note.Note(p)
            m_note.duration = m21_duration.Duration(dur_ql)
            m_note.volume.velocity = item.velocity
            if item.lyric:
                m_note.lyric = item.lyric
            part.insert(off_ql, m_note)
        else:
            # Group by snapped duration so chords share identical duration
            by_dur: dict[float, list[NoteEvent]] = defaultdict(list)
            for item in deduped:
                d_ql = _snap_ql(item.duration_sec * bps, quantize_grid)
                by_dur[d_ql].append(item)
            for d_ql, sub in by_dur.items():
                if len(sub) == 1:
                    item = sub[0]
                    p = _spell_pitch_for_key(item.midi, key_obj)
                    m_note = m21_note.Note(p)
                    m_note.duration = m21_duration.Duration(d_ql)
                    m_note.volume.velocity = item.velocity
                    part.insert(off_ql, m_note)
                else:
                    pitches = [_spell_pitch_for_key(it.midi, key_obj) for it in sub]
                    m_chord = m21_chord.Chord(pitches)
                    m_chord.duration = m21_duration.Duration(d_ql)
                    avg_vel = int(round(sum(it.velocity for it in sub) / len(sub)))
                    m_chord.volume.velocity = avg_vel
                    part.insert(off_ql, m_chord)

    # Convert overlapping monophonic/polyphonic offsets cleanly into measures & ties
    try:
        part.makeVoices(inPlace=True, allowOverlap=False)
    except Exception:
        pass
    part.makeMeasures(inPlace=True)
    try:
        part.makeTies(inPlace=True)
    except Exception:
        pass


def build_music21_score(project: ProjectData) -> m21_stream.Score:
    score = m21_stream.Score()
    score.metadata = m21_metadata.Metadata()
    score.metadata.title = project.project_name or "NoteForge Score"
    score.metadata.composer = "NoteForge"

    key_obj = _to_music21_key(project.key)
    ts_str = project.time_signature or "4/4"
    ts_probe = m21_meter.TimeSignature(ts_str)
    measure_ql = float(ts_probe.barDuration.quarterLength)
    bpm = float(project.bpm or 120.0)
    trim_start = float(project.params.trim_start_sec or 0.0)
    q_grid = project.params.quantize_grid

    active_stems = [s for s in _active_stems_for_export(project) if not s.is_drum]

    if not active_stems:
        part = m21_stream.Part(id="P1")
        part.partName = "Score"
        _populate_part_with_notes(
            part=part,
            notes=[],
            bpm=bpm,
            trim_start_sec=trim_start,
            quantize_grid=q_grid,
            key_obj=key_obj,
            time_sig_str=ts_str,
            clef_obj=m21_clef.TrebleClef(),
            measure_ql=measure_ql,
        )
        score.append(part)
        return score

    for idx, stem in enumerate(active_stems, start=1):
        filtered = filter_active_notes(stem.notes, project.params)
        if stem.clef == "grand":
            treble_notes = [n for n in filtered if n.midi >= 60]
            bass_notes = [n for n in filtered if n.midi < 60]

            p_treble = m21_stream.PartStaff(id=f"{stem.id}_treble_{idx}")
            p_treble.partName = stem.name
            _populate_part_with_notes(
                part=p_treble,
                notes=treble_notes,
                bpm=bpm,
                trim_start_sec=trim_start,
                quantize_grid=q_grid,
                key_obj=key_obj,
                time_sig_str=ts_str,
                clef_obj=m21_clef.TrebleClef(),
                measure_ql=measure_ql,
            )

            p_bass = m21_stream.PartStaff(id=f"{stem.id}_bass_{idx}")
            p_bass.partName = f"{stem.name} (Bass)"
            _populate_part_with_notes(
                part=p_bass,
                notes=bass_notes,
                bpm=bpm,
                trim_start_sec=trim_start,
                quantize_grid=q_grid,
                key_obj=key_obj,
                time_sig_str=ts_str,
                clef_obj=m21_clef.BassClef(),
                measure_ql=measure_ql,
            )

            score.append(p_treble)
            score.append(p_bass)
            sg = m21_layout.StaffGroup([p_treble, p_bass], name=stem.name, symbol="brace")
            score.insert(0, sg)
        else:
            part = m21_stream.Part(id=f"{stem.id}_{idx}")
            part.partName = stem.name
            clef_obj = m21_clef.BassClef() if stem.clef == "bass" else m21_clef.TrebleClef()
            _populate_part_with_notes(
                part=part,
                notes=filtered,
                bpm=bpm,
                trim_start_sec=trim_start,
                quantize_grid=q_grid,
                key_obj=key_obj,
                time_sig_str=ts_str,
                clef_obj=clef_obj,
                measure_ql=measure_ql,
            )
            score.append(part)

    return score


def render_musicxml_string(project: ProjectData) -> str:
    score = build_music21_score(project)
    xml_bytes = GeneralObjectExporter(score).parse()
    xml_str = xml_bytes.decode("utf-8") if isinstance(xml_bytes, (bytes, bytearray)) else str(xml_bytes)
    # Enforce MusicXML 4.0 score-partwise attribute
    if "<score-partwise" in xml_str:
        if 'version="' in xml_str.split("<score-partwise", 1)[1].split(">", 1)[0]:
            xml_str = re.sub(
                r'(<score-partwise[^>]*?version=")[^"]*(")',
                r'\g<1>4.0\g<2>',
                xml_str,
                count=1,
            )
        else:
            xml_str = xml_str.replace("<score-partwise", '<score-partwise version="4.0"', 1)
    return xml_str


def export_mxl_bytes(project: ProjectData) -> bytes:
    score = build_music21_score(project)
    with tempfile.NamedTemporaryFile(suffix=".mxl", delete=False) as tmp:
        tmp_path = Path(tmp.name)
    try:
        score.write("mxl", fp=str(tmp_path))
        return tmp_path.read_bytes()
    finally:
        tmp_path.unlink(missing_ok=True)


def export_midi_bytes(project: ProjectData, variant: str = "quantized") -> bytes:
    unquantized = variant == "unquantized"
    mid = mido.MidiFile(type=1, ticks_per_beat=480)
    ticks_per_beat = mid.ticks_per_beat
    bpm = float(project.bpm or 120.0)
    tempo_us = mido.bpm2tempo(bpm)
    bps = max(bpm, 30.0) / 60.0
    trim_start = float(project.params.trim_start_sec or 0.0)

    # Track 0: Conductor metadata
    conductor = mido.MidiTrack()
    conductor.append(mido.MetaMessage("track_name", name=project.project_name or "NoteForge", time=0))
    conductor.append(mido.MetaMessage("set_tempo", tempo=tempo_us, time=0))

    num_str, _, den_str = (project.time_signature or "4/4").partition("/")
    try:
        num = int(num_str)
        den = int(den_str)
    except ValueError:
        num, den = 4, 4
    conductor.append(
        mido.MetaMessage(
            "time_signature",
            numerator=num,
            denominator=den,
            clocks_per_click=24,
            notated_32nd_notes_per_beat=8,
            time=0,
        )
    )
    conductor.append(mido.MetaMessage("key_signature", key=_to_mido_key_name(project.key), time=0))
    conductor.append(mido.MetaMessage("end_of_track", time=0))
    mid.tracks.append(conductor)

    active_stems = _active_stems_for_export(project)
    melodic_channels = [c for c in range(16) if c != 9]
    melodic_idx = 0

    for stem in active_stems:
        track = mido.MidiTrack()
        track.append(mido.MetaMessage("track_name", name=stem.name, time=0))
        if stem.is_drum:
            ch = 9
        else:
            ch = melodic_channels[melodic_idx % len(melodic_channels)]
            melodic_idx += 1
            track.append(mido.Message("program_change", program=int(stem.midi_program), channel=ch, time=0))

        filtered = filter_active_notes(stem.notes, project.params)
        # Collect (tick, sort_order, message) events
        raw_events: list[tuple[int, int, mido.Message]] = []

        for n in filtered:
            s_t = n.unquantized_start_sec if unquantized else n.start_sec
            d_t = n.unquantized_duration_sec if unquantized else n.duration_sec
            rel_start = max(0.0, s_t - trim_start)
            dur = max(0.02, d_t)

            start_tick = max(0, int(round(rel_start * bps * ticks_per_beat)))
            end_tick = max(start_tick + 1, int(round((rel_start + dur) * bps * ticks_per_beat)))

            if unquantized and abs(n.pitch_bend_cents) > 0.5 and not stem.is_drum:
                pb_val = int(max(-8192, min(8191, round((n.pitch_bend_cents / 200.0) * 8191.0))))
                raw_events.append((start_tick, 0, mido.Message("pitchwheel", channel=ch, pitch=pb_val, time=0)))
                raw_events.append((end_tick, 3, mido.Message("pitchwheel", channel=ch, pitch=0, time=0)))

            raw_events.append(
                (start_tick, 1, mido.Message("note_on", channel=ch, note=int(n.midi), velocity=int(n.velocity), time=0))
            )
            raw_events.append(
                (end_tick, 2, mido.Message("note_off", channel=ch, note=int(n.midi), velocity=0, time=0))
            )

        raw_events.sort(key=lambda item: (item[0], item[1]))
        prev_tick = 0
        for tick, _order, msg in raw_events:
            delta = max(0, tick - prev_tick)
            prev_tick = tick
            track.append(msg.copy(time=delta))

        track.append(mido.MetaMessage("end_of_track", time=0))
        mid.tracks.append(track)

    buf = io.BytesIO()
    mid.save(file=buf)
    return buf.getvalue()


def _midi_to_diatonic_staff_pos(midi: int, clef_type: str) -> float:
    """Map MIDI pitch to staff step (0 = bottom line, 8 = top line; 1.0 = two steps / line-to-line)."""
    # Diatonic steps from C0 (0=C,1=D,2=E,3=F,4=G,5=A,6=B)
    pc_to_diatonic = [0, 0, 1, 1, 2, 3, 3, 4, 4, 5, 5, 6]
    octave = (midi // 12) - 1
    pc = midi % 12
    diatonic = octave * 7 + pc_to_diatonic[pc]
    # Treble bottom line E4 = 4*7 + 2 = 30
    # Bass bottom line G2 = 2*7 + 4 = 18
    ref = 18 if clef_type == "bass" else 30
    return (diatonic - ref) * 0.5  # 0.5 staff units per diatonic step (1.0 = 1 staff space)


def export_pdf_bytes(project: ProjectData) -> bytes:
    """Render a clean multi-page vector score PDF using matplotlib PdfPages."""
    bpm = float(project.bpm or 120.0)
    bps = max(bpm, 30.0) / 60.0
    trim_start = float(project.params.trim_start_sec or 0.0)
    ts_str = project.time_signature or "4/4"
    num_s, _, den_s = ts_str.partition("/")
    try:
        beats_per_bar = int(num_s) * (4.0 / int(den_s))
    except ValueError:
        beats_per_bar = 4.0

    active_stems = [s for s in _active_stems_for_export(project) if not s.is_drum]
    all_notes: list[tuple[NoteEvent, str]] = []
    for stem in active_stems:
        for n in filter_active_notes(stem.notes, project.params):
            clef_t = "bass" if (stem.clef == "bass" or (stem.clef == "grand" and n.midi < 60)) else "treble"
            all_notes.append((n, clef_t))

    max_rel_sec = max(
        [max(0.0, (n.start_sec - trim_start) + n.duration_sec) for n, _ in all_notes] + [4.0 / bps]
    )
    total_beats = max(beats_per_bar, max_rel_sec * bps)
    total_bars = max(1, int(math.ceil(total_beats / beats_per_bar)))

    bars_per_system = 4
    systems_per_page = 4
    total_systems = max(1, int(math.ceil(total_bars / bars_per_system)))
    total_pages = max(1, int(math.ceil(total_systems / systems_per_page)))

    has_treble = any(c == "treble" for _, c in all_notes) or not all_notes
    has_bass = any(c == "bass" for _, c in all_notes)

    buf = io.BytesIO()
    with PdfPages(buf) as pdf:
        for page_idx in range(total_pages):
            fig = plt.figure(figsize=(8.5, 11.0), dpi=150)
            ax = fig.add_axes([0.06, 0.05, 0.88, 0.89])
            ax.set_xlim(0.0, 100.0)
            ax.set_ylim(0.0, 100.0)
            ax.axis("off")

            if page_idx == 0:
                ax.text(
                    50.0,
                    97.0,
                    project.project_name or "NoteForge Score",
                    ha="center",
                    va="top",
                    fontsize=16,
                    fontweight="bold",
                    color="#0F172A",
                )
                ax.text(
                    50.0,
                    93.3,
                    f"Key: {project.key}   |   Time: {ts_str}   |   Tempo: {round(bpm, 1)} BPM",
                    ha="center",
                    va="top",
                    fontsize=9.5,
                    color="#334155",
                )
            else:
                ax.text(
                    98.0,
                    97.5,
                    f"{project.project_name or 'NoteForge Score'} — Page {page_idx + 1}",
                    ha="right",
                    va="top",
                    fontsize=8.5,
                    color="#475569",
                )

            sys_start = page_idx * systems_per_page
            sys_end = min(total_systems, sys_start + systems_per_page)
            top_y = 84.0 if page_idx == 0 else 89.0
            sys_spacing = 20.5

            for local_sys_idx, sys_idx in enumerate(range(sys_start, sys_end)):
                y_base = top_y - local_sys_idx * sys_spacing
                bar_start = sys_idx * bars_per_system
                bar_end = min(total_bars, bar_start + bars_per_system)
                n_bars_here = max(1, bar_end - bar_start)

                staves_to_draw = []
                if has_treble and has_bass:
                    staves_to_draw = [("treble", y_base), ("bass", y_base - 8.0)]
                elif has_bass:
                    staves_to_draw = [("bass", y_base - 2.0)]
                else:
                    staves_to_draw = [("treble", y_base - 2.0)]

                x_left = 8.0
                x_right = 96.0
                bar_w = (x_right - x_left) / bars_per_system
                x_sys_end = x_left + n_bars_here * bar_w

                for clef_name, staff_y0 in staves_to_draw:
                    # 5 staff lines (step = 0.9 units)
                    line_step = 0.9
                    for li in range(5):
                        ly = staff_y0 + li * line_step
                        ax.plot([x_left, x_sys_end], [ly, ly], color="#334155", linewidth=0.7)

                    # Clef label & barlines
                    clef_label = "G" if clef_name == "treble" else "F"
                    ax.text(
                        x_left + 0.8,
                        staff_y0 + 1.8 * line_step,
                        clef_label,
                        fontsize=10,
                        fontweight="bold",
                        color="#0F172A",
                        va="center",
                    )

                    for b_i in range(n_bars_here + 1):
                        bx = x_left + b_i * bar_w
                        ax.plot(
                            [bx, bx],
                            [staff_y0, staff_y0 + 4 * line_step],
                            color="#0F172A",
                            linewidth=1.1 if b_i in (0, n_bars_here) else 0.75,
                        )
                        if b_i < n_bars_here and clef_name == staves_to_draw[0][0]:
                            ax.text(
                                bx + 0.4,
                                staff_y0 + 4.7 * line_step,
                                str(bar_start + b_i + 1),
                                fontsize=6.5,
                                color="#64748B",
                            )

                    # Draw notes falling in this system & clef
                    sys_beat_start = bar_start * beats_per_bar
                    sys_beat_end = bar_end * beats_per_bar
                    for n, n_clef in all_notes:
                        if n_clef != clef_name:
                            continue
                        n_beat = max(0.0, (n.start_sec - trim_start) * bps)
                        if not (sys_beat_start <= n_beat < sys_beat_end):
                            continue
                        rel_beat = n_beat - sys_beat_start
                        nx = x_left + 2.5 + (rel_beat / (bars_per_system * beats_per_bar)) * (x_right - x_left - 3.5)
                        staff_pos = _midi_to_diatonic_staff_pos(n.midi, clef_name)
                        ny = staff_y0 + staff_pos * line_step

                        # Ledger lines if outside 0..4
                        if staff_pos < -0.5:
                            for lp in range(-1, int(math.floor(staff_pos)) - 1, -1):
                                ly = staff_y0 + lp * line_step
                                ax.plot([nx - 1.1, nx + 1.1], [ly, ly], color="#334155", linewidth=0.7)
                        elif staff_pos > 4.5:
                            for lp in range(5, int(math.ceil(staff_pos)) + 1):
                                ly = staff_y0 + lp * line_step
                                ax.plot([nx - 1.1, nx + 1.1], [ly, ly], color="#334155", linewidth=0.7)

                        dur_beats = n.duration_sec * bps
                        is_open = dur_beats >= 1.75
                        ellipse = Ellipse(
                            (nx, ny),
                            width=1.45,
                            height=0.82,
                            angle=20,
                            facecolor="white" if is_open else "#0F172A",
                            edgecolor="#0F172A",
                            linewidth=1.0,
                            zorder=4,
                        )
                        ax.add_patch(ellipse)
                        if dur_beats < 3.5:
                            stem_dir = 1.0 if staff_pos < 2.0 else -1.0
                            sx = nx + (0.65 if stem_dir > 0 else -0.65)
                            ax.plot([sx, sx], [ny, ny + stem_dir * 3.0], color="#0F172A", linewidth=0.85, zorder=3)

                        if n.lyric:
                            ax.text(nx, staff_y0 - 2.1, n.lyric, ha="center", va="top", fontsize=6.5, color="#475569")

            ax.text(
                50.0,
                1.5,
                f"Generated by NoteForge (100% Offline) — Page {page_idx + 1} of {total_pages}",
                ha="center",
                va="bottom",
                fontsize=7.5,
                color="#94A3B8",
            )
            pdf.savefig(fig)
            plt.close(fig)

    return buf.getvalue()
