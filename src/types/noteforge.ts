export type TranscriptionMode = "monophonic" | "polyphonic" | "bassline" | "full_mix";
export type QuantizeGrid = "off" | "1/4" | "1/8" | "1/16" | "1/32" | "1/8T" | "1/16T";
export type TimeSignatureStr = "4/4" | "3/4" | "6/8" | "12/8" | "2/4";
export type ClefType = "treble" | "bass" | "grand" | "percussion";
export type EngineTier = "Fast DSP Fallback" | "Demucs Neural Separation";
export type DemoPreset = "melody" | "bassline" | "chords";
export type ViewMode = "piano_roll" | "sheet_music" | "dual_split";
export type PlaybackSpeed = 0.5 | 0.75 | 1.0;
export type InputTab = "record" | "upload" | "demo";

export interface EngineStatus {
  status: "ok";
  version: string;
  engine_tier: EngineTier;
  demucs_available: boolean;
  basic_pitch_onnx: boolean;
  ffmpeg_available: boolean;
  ffmpeg_path: string | null;
}

export interface AudioAsset {
  audio_id: string;
  filename: string;
  source_path: string | null;
  sample_rate: number;
  channels: number;
  duration_sec: number;
  waveform_peaks: number[];
  audio_url: string;
}

export interface DemoPresetMetadata {
  preset: DemoPreset;
  label?: string;
  bpm: number;
  time_signature: TimeSignatureStr;
  key: string;
  recommended_mode: TranscriptionMode;
  duration_sec: number;
  expected_midis: number[];
}

export interface DemoAudioResponse {
  asset: AudioAsset;
  metadata: DemoPresetMetadata;
}

export interface AutoTrimResult {
  trim_start_sec: number;
  trim_end_sec: number;
}

export interface SpectrogramData {
  times: number[];
  freqs_hz: number[];
  magnitudes_db: number[][];
}

export interface NoteEvent {
  id: string;
  stem_id: string;
  midi: number;
  velocity: number;
  start_sec: number;
  duration_sec: number;
  unquantized_start_sec: number;
  unquantized_duration_sec: number;
  pitch_bend_cents: number;
  confidence: number;
  manually_edited: boolean;
  lyric?: string | null;
}

export interface StemTrack {
  id: string;
  name: string;
  clef: ClefType;
  midi_program: number;
  is_drum: boolean;
  muted: boolean;
  solo: boolean;
  gain: number;
  audio_url: string | null;
  notes: NoteEvent[];
}

export interface TranscriptionParams {
  mode: TranscriptionMode;
  trim_start_sec: number;
  trim_end_sec: number | null;
  bpm_override: number | null;
  time_signature_override: TimeSignatureStr | null;
  key_override: string | null;
  quantize_grid: QuantizeGrid;
  min_note_duration_ms: number;
  pitch_min_midi: number;
  pitch_max_midi: number;
  confidence_threshold: number;
  include_lyric_placeholders: boolean;
}

export interface ProjectData {
  format_version: "1.0";
  project_name: string;
  audio_id: string | null;
  source_filename: string | null;
  source_path: string | null;
  managed_audio_path?: string | null;
  embedded_audio_flac_base64?: string | null;
  sample_rate: number;
  duration_sec: number;
  bpm: number;
  detected_bpm: number;
  time_signature: TimeSignatureStr;
  detected_time_signature: TimeSignatureStr;
  key: string;
  detected_key: string;
  engine_tier: EngineTier;
  params: TranscriptionParams;
  stems: StemTrack[];
  musicxml: string;
}

export interface ProgressEvent {
  job_id: string;
  seq: number;
  stage:
    | "decoding"
    | "analyzing"
    | "separating"
    | "transcribing"
    | "building_musicxml"
    | "completed"
    | "failed"
    | "cancelled";
  message: string;
  progress: number;
  project?: ProjectData | null;
  error?: string | null;
}

export interface RenderMusicXmlResponse {
  musicxml: string;
  project: ProjectData;
}

export interface NoteforgeBridge {
  getBackendUrl(): Promise<string>;
  getDroppedFilePath(file: File): string;
  openAudioFileDialog(): Promise<{ filePath: string; name: string } | null>;
  openProjectDialog(): Promise<{ filePath: string; content: string } | null>;
  saveFileDialog(opts: {
    title: string;
    defaultPath: string;
    filters: { name: string; extensions: string[] }[];
  }): Promise<string | null>;
  writeBinaryFile(filePath: string, base64Data: string): Promise<void>;
  writeTextFile(filePath: string, textData: string): Promise<void>;
  exportScorePdf(opts: {
    filePath: string;
    title: string;
    subtitle: string;
    svgPages: string[];
  }): Promise<void>;
}

declare global {
  interface Window {
    noteforge?: NoteforgeBridge;
  }
}

export const KEY_OPTIONS: string[] = [
  "C major",
  "G major",
  "D major",
  "A major",
  "E major",
  "B major",
  "F# major",
  "F major",
  "Bb major",
  "Eb major",
  "Ab major",
  "Db major",
  "A minor",
  "E minor",
  "B minor",
  "F# minor",
  "C# minor",
  "G# minor",
  "D minor",
  "G minor",
  "C minor",
  "F minor",
  "Bb minor",
  "Eb minor",
];

export const TIME_SIGNATURES: TimeSignatureStr[] = ["4/4", "3/4", "6/8", "12/8", "2/4"];

export const QUANTIZE_GRIDS: { value: QuantizeGrid; label: string }[] = [
  { value: "off", label: "Off (Expressive)" },
  { value: "1/4", label: "1/4 Note" },
  { value: "1/8", label: "1/8 Note" },
  { value: "1/16", label: "1/16 Note" },
  { value: "1/32", label: "1/32 Note" },
  { value: "1/8T", label: "1/8 Triplet" },
  { value: "1/16T", label: "1/16 Triplet" },
];

export const STEM_COLORS: Record<string, string> = {
  lead: "#00D4FF",
  vocals: "#00D4FF",
  piano: "#7C5CFC",
  other: "#7C5CFC",
  bass: "#10B981",
  drums: "#F59E0B",
};

export function getStemColor(stemId: string): string {
  return STEM_COLORS[stemId.toLowerCase()] ?? "#00D4FF";
}

export function midiToNoteName(midi: number): string {
  const names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  const octave = Math.floor(clamped / 12) - 1;
  return `${names[clamped % 12]}${octave}`;
}

export function filterActiveNotes(notes: NoteEvent[], params: TranscriptionParams): NoteEvent[] {
  return notes.filter((n) => {
    if (n.manually_edited) return true;
    if (n.confidence < params.confidence_threshold) return false;
    if (n.duration_sec * 1000 < params.min_note_duration_ms) return false;
    if (n.midi < params.pitch_min_midi || n.midi > params.pitch_max_midi) return false;
    return true;
  });
}

export function parseTimeSignature(ts: TimeSignatureStr): { numerator: number; denominator: number } {
  const [numStr, denStr] = ts.split("/");
  return {
    numerator: Math.max(1, parseInt(numStr, 10) || 4),
    denominator: Math.max(1, parseInt(denStr, 10) || 4),
  };
}
