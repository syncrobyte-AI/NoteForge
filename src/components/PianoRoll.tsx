import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Trash2, ZoomIn, ZoomOut } from "lucide-react";
import { useProjectStore } from "../store/useProjectStore";
import {
  filterActiveNotes,
  getStemColor,
  midiToNoteName,
  parseTimeSignature,
  type NoteEvent,
  type ProjectData,
  type QuantizeGrid,
} from "../types/noteforge";

interface PianoRollProps {
  onSeek: (timeSec: number) => void;
}

const MIN_MIDI = 21; // A0
const MAX_MIDI = 108; // C8
const TOTAL_PITCHES = MAX_MIDI - MIN_MIDI + 1;
const KEYBOARD_WIDTH = 56;
const RULER_HEIGHT = 24;
const VELOCITY_HEIGHT = 64;
const ROW_HEIGHT = 14;

const BLACK_KEY_CLASSES = new Set([1, 3, 6, 8, 10]);

function quantizeStepBeats(grid: QuantizeGrid): number {
  switch (grid) {
    case "1/4":
      return 1.0;
    case "1/8":
      return 0.5;
    case "1/16":
      return 0.25;
    case "1/32":
      return 0.125;
    case "1/8T":
      return 1 / 3;
    case "1/16T":
      return 1 / 6;
    case "off":
    default:
      return 0.25;
  }
}

function snapSecToGrid(
  sec: number,
  bpm: number,
  trimStartSec: number,
  grid: QuantizeGrid
): number {
  if (grid === "off") return Math.max(0, sec);
  const stepBeats = quantizeStepBeats(grid);
  const stepSec = (stepBeats * 60) / Math.max(40, bpm);
  const rel = Math.max(0, sec - trimStartSec);
  const snapped = Math.round(rel / stepSec) * stepSec + trimStartSec;
  return Math.max(0, snapped);
}

interface DragState {
  mode: "move" | "resize_left" | "resize_right";
  noteId: string;
  stemId: string;
  origStartSec: number;
  origDurationSec: number;
  origMidi: number;
  startClientX: number;
  startClientY: number;
  snapshotBefore: ProjectData;
  hasMoved: boolean;
}

export const PianoRoll: React.FC<PianoRollProps> = ({ onSeek }) => {
  const {
    project,
    params,
    playback,
    showSpectrogram,
    spectrogram,
    selectedNoteIds,
    setSelectedNoteIds,
    activeStemId,
    addNote,
    updateNote,
    commitProjectSnapshot,
    deleteNotes,
  } = useProjectStore();

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const gridCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const keysCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const velocityCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [pxPerSec, setPxPerSec] = useState(140);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [velDragNoteId, setVelDragNoteId] = useState<string | null>(null);
  const [velSnapshot, setVelSnapshot] = useState<ProjectData | null>(null);
  const [hoverCursor, setHoverCursor] = useState<string>("crosshair");

  const duration = Math.max(4, project?.duration_sec ?? 8);
  const bpm = project?.bpm ?? 120;
  const ts = project?.time_signature ?? "4/4";
  const trimStart = project?.params.trim_start_sec ?? params.trim_start_sec ?? 0;

  const visibleNotes = useMemo(() => {
    if (!project) return [];
    const list: { note: NoteEvent; stemName: string; isDrum: boolean }[] = [];
    for (const stem of project.stems) {
      if (stem.muted) continue;
      for (const note of filterActiveNotes(stem.notes, project.params)) {
        list.push({ note, stemName: stem.name, isDrum: stem.is_drum });
      }
    }
    return list;
  }, [project]);

  const canvasWidth = Math.max(700, Math.ceil(duration * pxPerSec));
  const canvasHeight = TOTAL_PITCHES * ROW_HEIGHT;

  // Auto-scroll vertically to median note pitch when project first loads
  useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller || !project) return;
    const allMidis = visibleNotes.map((v) => v.note.midi);
    const centerMidi =
      allMidis.length > 0
        ? allMidis.reduce((a, b) => a + b, 0) / allMidis.length
        : 60;
    const rowIdx = MAX_MIDI - Math.round(centerMidi);
    const targetTop = Math.max(0, rowIdx * ROW_HEIGHT - scroller.clientHeight / 2);
    scroller.scrollTop = targetTop;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.audio_id, project?.stems.length]);

  // Precompute spectrogram offscreen canvas for smooth scrolling & zooming
  const specImageCanvas = useMemo(() => {
    if (!showSpectrogram || !spectrogram || spectrogram.times.length === 0) return null;
    const off = document.createElement("canvas");
    const nTimes = spectrogram.times.length;
    off.width = nTimes;
    off.height = TOTAL_PITCHES;
    const ctx = off.getContext("2d");
    if (!ctx) return null;

    const img = ctx.createImageData(nTimes, TOTAL_PITCHES);
    const freqs = spectrogram.freqs_hz;
    const mags = spectrogram.magnitudes_db;

    // Map each MIDI row (y=0 -> MAX_MIDI) to nearest frequency bin
    const midiToFreqBin = new Int32Array(TOTAL_PITCHES);
    for (let row = 0; row < TOTAL_PITCHES; row++) {
      const midi = MAX_MIDI - row;
      const targetHz = 440 * Math.pow(2, (midi - 69) / 12);
      let bestBin = 0;
      let bestDiff = Infinity;
      for (let b = 0; b < freqs.length; b++) {
        const diff = Math.abs(freqs[b] - targetHz);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestBin = b;
        }
      }
      midiToFreqBin[row] = bestBin;
    }

    for (let t = 0; t < nTimes; t++) {
      for (let row = 0; row < TOTAL_PITCHES; row++) {
        const bin = midiToFreqBin[row];
        const raw = mags[bin]?.[t] ?? mags[t]?.[bin] ?? 0;
        const val = Math.max(0, Math.min(1, raw));
        const idx = (row * nTimes + t) * 4;
        // Cyan/violet heatmap
        img.data[idx] = Math.round(val * 124);
        img.data[idx + 1] = Math.round(val * 212 * 0.75);
        img.data[idx + 2] = Math.round(val * 255);
        img.data[idx + 3] = Math.round(val * 175);
      }
    }
    ctx.putImageData(img, 0, 0);
    return off;
  }, [showSpectrogram, spectrogram]);

  // Draw Piano Keyboard Strip
  useEffect(() => {
    const canvas = keysCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    canvas.width = KEYBOARD_WIDTH;
    canvas.height = canvasHeight;

    ctx.fillStyle = "#141821";
    ctx.fillRect(0, 0, KEYBOARD_WIDTH, canvasHeight);

    for (let midi = MAX_MIDI; midi >= MIN_MIDI; midi--) {
      const row = MAX_MIDI - midi;
      const y = row * ROW_HEIGHT;
      const pc = midi % 12;
      const isBlack = BLACK_KEY_CLASSES.has(pc);

      ctx.fillStyle = isBlack ? "#0B0D12" : "#1C2230";
      ctx.fillRect(0, y, KEYBOARD_WIDTH - 1, ROW_HEIGHT - 0.5);

      ctx.strokeStyle = "#1E2533";
      ctx.lineWidth = 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y + ROW_HEIGHT);
      ctx.lineTo(KEYBOARD_WIDTH, y + ROW_HEIGHT);
      ctx.stroke();

      if (pc === 0) {
        ctx.fillStyle = "#94A3B8";
        ctx.font = "10px JetBrains Mono, monospace";
        ctx.fillText(midiToNoteName(midi), 6, y + ROW_HEIGHT - 3);
      }
    }
  }, [canvasHeight]);

  // Draw Main Piano Roll Grid, Spectrogram, Notes & Playhead
  useEffect(() => {
    const canvas = gridCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    canvas.width = canvasWidth;
    canvas.height = canvasHeight;

    // Row backgrounds
    for (let midi = MAX_MIDI; midi >= MIN_MIDI; midi--) {
      const row = MAX_MIDI - midi;
      const y = row * ROW_HEIGHT;
      const isBlack = BLACK_KEY_CLASSES.has(midi % 12);
      ctx.fillStyle = isBlack ? "#090B10" : "#0D1017";
      ctx.fillRect(0, y, canvasWidth, ROW_HEIGHT);

      ctx.strokeStyle = midi % 12 === 0 ? "#252F42" : "#141925";
      ctx.lineWidth = midi % 12 === 0 ? 1 : 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y + ROW_HEIGHT);
      ctx.lineTo(canvasWidth, y + ROW_HEIGHT);
      ctx.stroke();
    }

    // Optional STFT Spectrogram Overlay
    if (showSpectrogram && specImageCanvas && spectrogram) {
      const specStart = spectrogram.times[0] ?? 0;
      const specEnd = spectrogram.times[spectrogram.times.length - 1] ?? duration;
      const sx = specStart * pxPerSec;
      const sw = Math.max(1, (specEnd - specStart) * pxPerSec);
      ctx.save();
      ctx.globalAlpha = 0.72;
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(specImageCanvas, sx, 0, sw, canvasHeight);
      ctx.restore();
    }

    // Vertical Beat / Bar Grid
    const { numerator } = parseTimeSignature(ts);
    const beatSec = 60 / Math.max(40, bpm);
    const subDiv = quantizeStepBeats(params.quantize_grid);
    const subSec = subDiv * beatSec;

    if (subSec * pxPerSec >= 10) {
      ctx.strokeStyle = "rgba(30, 37, 51, 0.55)";
      ctx.lineWidth = 0.5;
      for (let t = trimStart; t <= duration; t += subSec) {
        const x = t * pxPerSec;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, canvasHeight);
        ctx.stroke();
      }
    }

    let beatIdx = 0;
    for (let t = trimStart; t <= duration; t += beatSec) {
      const x = t * pxPerSec;
      const isBar = beatIdx % numerator === 0;
      ctx.strokeStyle = isBar ? "#2E3A52" : "#1B2230";
      ctx.lineWidth = isBar ? 1.2 : 0.8;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, canvasHeight);
      ctx.stroke();
      beatIdx++;
    }

    // Draw Notes
    const selectedSet = new Set(selectedNoteIds);
    for (const { note } of visibleNotes) {
      if (note.midi < MIN_MIDI || note.midi > MAX_MIDI) continue;
      const x = note.start_sec * pxPerSec;
      const w = Math.max(6, note.duration_sec * pxPerSec);
      const y = (MAX_MIDI - note.midi) * ROW_HEIGHT + 1;
      const h = ROW_HEIGHT - 2;
      const color = getStemColor(note.stem_id);
      const isSelected = selectedSet.has(note.id);

      ctx.fillStyle = color;
      ctx.globalAlpha = 0.35 + (note.velocity / 127) * 0.55;
      ctx.fillRect(x, y, w, h);
      ctx.globalAlpha = 1;

      ctx.strokeStyle = isSelected ? "#F1F5F9" : color;
      ctx.lineWidth = isSelected ? 1.8 : 1;
      ctx.strokeRect(x + 0.5, y + 0.5, Math.max(4, w - 1), h - 1);

      // Resize handles visual affordance on selected notes
      if (isSelected && w >= 12) {
        ctx.fillStyle = "#F1F5F9";
        ctx.fillRect(x + 1, y + 2, 2, h - 4);
        ctx.fillRect(x + w - 3, y + 2, 2, h - 4);
      }

      if (w >= 26) {
        ctx.fillStyle = "#F1F5F9";
        ctx.font = "9px Inter, sans-serif";
        const label = note.lyric ? `${midiToNoteName(note.midi)} "${note.lyric}"` : midiToNoteName(note.midi);
        ctx.fillText(label, x + 4, y + h - 3);
      }
    }

    // Playhead Needle
    const playX = playback.currentTimeSec * pxPerSec;
    ctx.strokeStyle = "#F1F5F9";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(playX, 0);
    ctx.lineTo(playX, canvasHeight);
    ctx.stroke();
  }, [
    canvasWidth,
    canvasHeight,
    visibleNotes,
    selectedNoteIds,
    pxPerSec,
    bpm,
    ts,
    trimStart,
    duration,
    params.quantize_grid,
    playback.currentTimeSec,
    showSpectrogram,
    specImageCanvas,
    spectrogram,
  ]);

  // Draw Velocity Lane
  useEffect(() => {
    const canvas = velocityCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    canvas.width = canvasWidth;
    canvas.height = VELOCITY_HEIGHT;

    ctx.fillStyle = "#0B0D12";
    ctx.fillRect(0, 0, canvasWidth, VELOCITY_HEIGHT);

    // Midline (vel 64)
    ctx.strokeStyle = "#1E2533";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, VELOCITY_HEIGHT / 2);
    ctx.lineTo(canvasWidth, VELOCITY_HEIGHT / 2);
    ctx.stroke();

    const selectedSet = new Set(selectedNoteIds);
    for (const { note } of visibleNotes) {
      const x = note.start_sec * pxPerSec;
      const barH = Math.max(4, (note.velocity / 127) * (VELOCITY_HEIGHT - 8));
      const y = VELOCITY_HEIGHT - barH;
      const isSelected = selectedSet.has(note.id);
      const color = getStemColor(note.stem_id);

      ctx.fillStyle = isSelected ? "#F1F5F9" : color;
      ctx.fillRect(x, y, 5, barH);
      ctx.fillStyle = color;
      ctx.fillRect(x, y, 5, 3);
    }

    const playX = playback.currentTimeSec * pxPerSec;
    ctx.strokeStyle = "#F1F5F9";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(playX, 0);
    ctx.lineTo(playX, VELOCITY_HEIGHT);
    ctx.stroke();
  }, [canvasWidth, visibleNotes, selectedNoteIds, pxPerSec, playback.currentTimeSec]);

  const hitTestNote = useCallback(
    (x: number, y: number): { note: NoteEvent; edge: "left" | "right" | "body" } | null => {
      for (let i = visibleNotes.length - 1; i >= 0; i--) {
        const { note } = visibleNotes[i];
        const nx = note.start_sec * pxPerSec;
        const nw = Math.max(6, note.duration_sec * pxPerSec);
        const ny = (MAX_MIDI - note.midi) * ROW_HEIGHT;
        if (y >= ny && y <= ny + ROW_HEIGHT && x >= nx - 2 && x <= nx + nw + 2) {
          if (x <= nx + 5 && nw >= 10) return { note, edge: "left" };
          if (x >= nx + nw - 5 && nw >= 10) return { note, edge: "right" };
          return { note, edge: "body" };
        }
      }
      return null;
    },
    [visibleNotes, pxPerSec]
  );

  const handleGridMouseDown = (ev: React.MouseEvent<HTMLCanvasElement>) => {
    if (!project) return;
    const canvas = gridCanvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    const y = ev.clientY - rect.top;

    const hit = hitTestNote(x, y);
    if (ev.button === 2) {
      // Right-click delete
      if (hit) {
        deleteNotes([hit.note.id]);
      }
      return;
    }

    if (hit) {
      setSelectedNoteIds([hit.note.id]);
      setDragState({
        mode:
          hit.edge === "left"
            ? "resize_left"
            : hit.edge === "right"
              ? "resize_right"
              : "move",
        noteId: hit.note.id,
        stemId: hit.note.stem_id,
        origStartSec: hit.note.start_sec,
        origDurationSec: hit.note.duration_sec,
        origMidi: hit.note.midi,
        startClientX: ev.clientX,
        startClientY: ev.clientY,
        snapshotBefore: JSON.parse(JSON.stringify(project)) as ProjectData,
        hasMoved: false,
      });
    } else {
      setSelectedNoteIds([]);
    }
  };

  const handleGridDoubleClick = (ev: React.MouseEvent<HTMLCanvasElement>) => {
    if (!project) return;
    const canvas = gridCanvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    const y = ev.clientY - rect.top;

    const hit = hitTestNote(x, y);
    if (hit) return;

    const rawSec = Math.max(0, x / pxPerSec);
    const snappedStart = snapSecToGrid(rawSec, bpm, trimStart, params.quantize_grid);
    const stepBeats = quantizeStepBeats(params.quantize_grid);
    const defaultDur = Math.max(0.08, (stepBeats * 60) / Math.max(40, bpm));
    const midi = Math.max(
      MIN_MIDI,
      Math.min(MAX_MIDI, MAX_MIDI - Math.floor(y / ROW_HEIGHT))
    );
    const targetStem =
      project.stems.find((s) => s.id === activeStemId && !s.muted) ??
      project.stems.find((s) => !s.muted) ??
      project.stems[0];
    if (!targetStem) return;

    addNote({
      stem_id: targetStem.id,
      midi,
      velocity: 92,
      start_sec: snappedStart,
      duration_sec: defaultDur,
      pitch_bend_cents: 0,
      confidence: 1.0,
      lyric: targetStem.id === "vocals" || targetStem.id === "lead" ? "la" : null,
    });
  };

  const handleGridMouseMoveHover = (ev: React.MouseEvent<HTMLCanvasElement>) => {
    if (dragState) return;
    const canvas = gridCanvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const hit = hitTestNote(ev.clientX - rect.left, ev.clientY - rect.top);
    if (!hit) {
      setHoverCursor("crosshair");
    } else if (hit.edge === "left" || hit.edge === "right") {
      setHoverCursor("ew-resize");
    } else {
      setHoverCursor("grab");
    }
  };

  useEffect(() => {
    if (!dragState) return;

    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - dragState.startClientX;
      const dy = ev.clientY - dragState.startClientY;
      const dtSec = dx / pxPerSec;
      const dMidi = -Math.round(dy / ROW_HEIGHT);

      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
        dragState.hasMoved = true;
      }

      if (dragState.mode === "move") {
        const rawStart = Math.max(0, dragState.origStartSec + dtSec);
        const nextStart =
          params.quantize_grid === "off"
            ? rawStart
            : snapSecToGrid(rawStart, bpm, trimStart, params.quantize_grid);
        const nextMidi = Math.max(MIN_MIDI, Math.min(MAX_MIDI, dragState.origMidi + dMidi));
        updateNote(dragState.noteId, { start_sec: nextStart, midi: nextMidi }, false);
      } else if (dragState.mode === "resize_right") {
        const rawEnd = dragState.origStartSec + dragState.origDurationSec + dtSec;
        const snappedEnd =
          params.quantize_grid === "off"
            ? rawEnd
            : snapSecToGrid(rawEnd, bpm, trimStart, params.quantize_grid);
        const nextDur = Math.max(0.05, snappedEnd - dragState.origStartSec);
        updateNote(dragState.noteId, { duration_sec: nextDur }, false);
      } else if (dragState.mode === "resize_left") {
        const origEnd = dragState.origStartSec + dragState.origDurationSec;
        const rawStart = Math.max(0, Math.min(origEnd - 0.05, dragState.origStartSec + dtSec));
        const nextStart =
          params.quantize_grid === "off"
            ? rawStart
            : Math.min(origEnd - 0.05, snapSecToGrid(rawStart, bpm, trimStart, params.quantize_grid));
        const nextDur = Math.max(0.05, origEnd - nextStart);
        updateNote(
          dragState.noteId,
          { start_sec: nextStart, duration_sec: nextDur },
          false
        );
      }
    };

    const onUp = () => {
      if (dragState.hasMoved) {
        commitProjectSnapshot(dragState.snapshotBefore);
      }
      setDragState(null);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [dragState, pxPerSec, bpm, trimStart, params.quantize_grid, updateNote, commitProjectSnapshot]);

  // Velocity lane interaction
  const handleVelocityMouseDown = (ev: React.MouseEvent<HTMLCanvasElement>) => {
    if (!project) return;
    const canvas = velocityCanvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    const y = ev.clientY - rect.top;

    // Find closest note bar within 10px
    let best: NoteEvent | null = null;
    let bestDist = 12;
    for (const { note } of visibleNotes) {
      const nx = note.start_sec * pxPerSec;
      const d = Math.abs(x - nx);
      if (d < bestDist) {
        bestDist = d;
        best = note;
      }
    }
    if (!best) return;

    setSelectedNoteIds([best.id]);
    setVelSnapshot(JSON.parse(JSON.stringify(project)) as ProjectData);
    setVelDragNoteId(best.id);
    const vel = Math.max(
      1,
      Math.min(127, Math.round((1 - y / VELOCITY_HEIGHT) * 127))
    );
    updateNote(best.id, { velocity: vel }, false);
  };

  useEffect(() => {
    if (!velDragNoteId) return;
    const onMove = (ev: MouseEvent) => {
      const canvas = velocityCanvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const y = Math.max(0, Math.min(VELOCITY_HEIGHT, ev.clientY - rect.top));
      const vel = Math.max(1, Math.min(127, Math.round((1 - y / VELOCITY_HEIGHT) * 127)));
      updateNote(velDragNoteId, { velocity: vel }, false);
    };
    const onUp = () => {
      if (velSnapshot) {
        commitProjectSnapshot(velSnapshot);
      }
      setVelDragNoteId(null);
      setVelSnapshot(null);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [velDragNoteId, velSnapshot, updateNote, commitProjectSnapshot]);

  // Keyboard delete inside PianoRoll
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const tag = (ev.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      if ((ev.key === "Delete" || ev.key === "Backspace") && selectedNoteIds.length > 0) {
        ev.preventDefault();
        deleteNotes(selectedNoteIds);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedNoteIds, deleteNotes]);

  const beatMarkers = useMemo(() => {
    const { numerator } = parseTimeSignature(ts);
    const beatSec = 60 / Math.max(40, bpm);
    const bars: { bar: number; x: number }[] = [];
    let beatIdx = 0;
    for (let t = trimStart; t <= duration; t += beatSec) {
      if (beatIdx % numerator === 0) {
        bars.push({ bar: Math.floor(beatIdx / numerator) + 1, x: t * pxPerSec });
      }
      beatIdx++;
    }
    return bars;
  }, [ts, bpm, trimStart, duration, pxPerSec]);

  return (
    <div className="flex flex-col h-full bg-[#0B0D12] select-none overflow-hidden">
      {/* Piano Roll Toolbar */}
      <div className="h-8 shrink-0 bg-[#141821] border-b border-[#1E2533] px-3 flex items-center justify-between text-[11px]">
        <div className="flex items-center gap-3 text-[#94A3B8]">
          <span className="font-semibold text-[#F1F5F9]">Piano Roll</span>
          <span className="hidden sm:inline">
            Double-click to add • Drag to move/resize • Right-click or Del to remove
          </span>
        </div>
        <div className="flex items-center gap-2">
          {selectedNoteIds.length > 0 && (
            <button
              type="button"
              onClick={() => deleteNotes(selectedNoteIds)}
              className="flex items-center gap-1 px-2 py-0.5 rounded bg-[#EF4444]/15 border border-[#EF4444]/40 text-[#EF4444] hover:bg-[#EF4444]/25"
            >
              <Trash2 className="w-3 h-3" />
              <span>Delete ({selectedNoteIds.length})</span>
            </button>
          )}
          <div className="flex items-center gap-1 bg-[#0B0D12] border border-[#1E2533] rounded px-1.5 py-0.5">
            <button
              type="button"
              onClick={() => setPxPerSec((z) => Math.max(50, z - 25))}
              className="text-[#94A3B8] hover:text-[#F1F5F9]"
              title="Zoom Out"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span className="font-mono text-[10px] text-[#94A3B8] w-10 text-center">
              {Math.round((pxPerSec / 140) * 100)}%
            </span>
            <button
              type="button"
              onClick={() => setPxPerSec((z) => Math.min(360, z + 25))}
              className="text-[#94A3B8] hover:text-[#F1F5F9]"
              title="Zoom In"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Main Scrollable Grid */}
      <div ref={scrollContainerRef} className="flex-1 overflow-auto relative">
        <div style={{ width: KEYBOARD_WIDTH + canvasWidth }} className="relative">
          {/* Sticky Top Beat Ruler */}
          <div
            className="sticky top-0 z-20 flex bg-[#141821] border-b border-[#1E2533]"
            style={{ height: RULER_HEIGHT }}
          >
            <div
              className="sticky left-0 z-30 bg-[#141821] border-r border-[#1E2533] flex items-center justify-center text-[10px] font-mono text-[#94A3B8]"
              style={{ width: KEYBOARD_WIDTH, minWidth: KEYBOARD_WIDTH }}
            >
              PITCH
            </div>
            <div
              className="relative flex-1 cursor-pointer"
              onClick={(ev) => {
                const rect = ev.currentTarget.getBoundingClientRect();
                const x = ev.clientX - rect.left;
                onSeek(Math.max(0, Math.min(duration, x / pxPerSec)));
              }}
            >
              {beatMarkers.map((m) => (
                <div
                  key={m.bar}
                  className="absolute top-0 bottom-0 border-l border-[#2E3A52] pl-1 text-[10px] font-mono text-[#94A3B8] flex items-center"
                  style={{ left: m.x }}
                >
                  {m.bar}
                </div>
              ))}
              <div
                className="absolute top-0 bottom-0 w-0.5 bg-[#00D4FF]"
                style={{ left: playback.currentTimeSec * pxPerSec }}
              />
            </div>
          </div>

          {/* Keyboard + Grid Body */}
          <div className="flex">
            <div
              className="sticky left-0 z-10 shrink-0 border-r border-[#1E2533]"
              style={{ width: KEYBOARD_WIDTH }}
            >
              <canvas ref={keysCanvasRef} className="block" />
            </div>
            <canvas
              ref={gridCanvasRef}
              onMouseDown={handleGridMouseDown}
              onDoubleClick={handleGridDoubleClick}
              onMouseMove={handleGridMouseMoveHover}
              onContextMenu={(e) => e.preventDefault()}
              style={{ cursor: hoverCursor }}
              className="block"
            />
          </div>

          {/* Velocity Lane */}
          <div className="sticky bottom-0 z-20 flex bg-[#141821] border-t border-[#1E2533]">
            <div
              className="sticky left-0 z-30 bg-[#141821] border-r border-[#1E2533] flex items-center justify-center text-[10px] font-mono text-[#94A3B8]"
              style={{ width: KEYBOARD_WIDTH, minWidth: KEYBOARD_WIDTH, height: VELOCITY_HEIGHT }}
            >
              VEL
            </div>
            <canvas
              ref={velocityCanvasRef}
              onMouseDown={handleVelocityMouseDown}
              className="block cursor-ns-resize"
            />
          </div>
        </div>
      </div>
    </div>
  );
};
