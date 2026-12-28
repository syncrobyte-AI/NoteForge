from __future__ import annotations

from typing import Literal
from pydantic import BaseModel, Field

TranscriptionMode = Literal["monophonic", "polyphonic", "bassline", "full_mix"]
QuantizeGrid = Literal["off", "1/4", "1/8", "1/16", "1/32", "1/8T", "1/16T"]
TimeSignatureStr = Literal["4/4", "3/4", "6/8", "12/8", "2/4"]
ClefType = Literal["treble", "bass", "grand", "percussion"]
EngineTier = Literal["Fast DSP Fallback", "Demucs Neural Separation"]
DemoPreset = Literal["melody", "bassline", "chords"]
ProgressStage = Literal[
    "decoding",
    "analyzing",
    "separating",
    "transcribing",
    "building_musicxml",
    "completed",
    "failed",
    "cancelled",
]


class EngineStatus(BaseModel):
    status: Literal["ok"] = "ok"
    version: str = "1.0.0"
    engine_tier: EngineTier
    demucs_available: bool
    basic_pitch_onnx: bool
    ffmpeg_available: bool
    ffmpeg_path: str | None = None


class AudioAsset(BaseModel):
    audio_id: str
    filename: str
    source_path: str | None = None
    sample_rate: int = 44100
    channels: int = 1
    duration_sec: float
    waveform_peaks: list[float]
    audio_url: str


class NoteEvent(BaseModel):
    id: str
    stem_id: str
    midi: int = Field(ge=0, le=127)
    velocity: int = Field(ge=1, le=127)
    start_sec: float = Field(ge=0.0)
    duration_sec: float = Field(gt=0.0)
    unquantized_start_sec: float = Field(ge=0.0)
    unquantized_duration_sec: float = Field(gt=0.0)
    pitch_bend_cents: float = Field(default=0.0, ge=-200.0, le=200.0)
    confidence: float = Field(default=1.0, ge=0.0, le=1.0)
    manually_edited: bool = False
    lyric: str | None = None


class StemTrack(BaseModel):
    id: str
    name: str
    clef: ClefType
    midi_program: int = Field(default=0, ge=0, le=127)
    is_drum: bool = False
    muted: bool = False
    solo: bool = False
    gain: float = Field(default=1.0, ge=0.0, le=1.5)
    audio_url: str | None = None
    notes: list[NoteEvent] = Field(default_factory=list)


class TranscriptionParams(BaseModel):
    mode: TranscriptionMode = "monophonic"
    trim_start_sec: float = Field(default=0.0, ge=0.0)
    trim_end_sec: float | None = None
    bpm_override: float | None = Field(default=None, ge=30.0, le=300.0)
    time_signature_override: TimeSignatureStr | None = None
    key_override: str | None = None
    quantize_grid: QuantizeGrid = "1/16"
    min_note_duration_ms: float = Field(default=60.0, ge=10.0, le=2000.0)
    pitch_min_midi: int = Field(default=21, ge=0, le=127)
    pitch_max_midi: int = Field(default=108, ge=0, le=127)
    confidence_threshold: float = Field(default=0.35, ge=0.05, le=0.95)
    include_lyric_placeholders: bool = False


class ProjectData(BaseModel):
    format_version: Literal["1.0"] = "1.0"
    project_name: str = "Untitled Project"
    audio_id: str | None = None
    source_filename: str | None = None
    source_path: str | None = None
    managed_audio_path: str | None = None
    embedded_audio_flac_base64: str | None = None
    sample_rate: int = 44100
    duration_sec: float = 0.0
    bpm: float = 120.0
    detected_bpm: float = 120.0
    time_signature: TimeSignatureStr = "4/4"
    detected_time_signature: TimeSignatureStr = "4/4"
    key: str = "C major"
    detected_key: str = "C major"
    engine_tier: EngineTier = "Fast DSP Fallback"
    params: TranscriptionParams = Field(default_factory=TranscriptionParams)
    stems: list[StemTrack] = Field(default_factory=list)
    musicxml: str = ""


class ProgressEvent(BaseModel):
    job_id: str
    seq: int
    stage: ProgressStage
    message: str
    progress: float = Field(ge=0.0, le=1.0)
    project: ProjectData | None = None
    error: str | None = None


class ImportPathRequest(BaseModel):
    file_path: str


class DemoRequest(BaseModel):
    preset: DemoPreset


class DemoExpectedNote(BaseModel):
    midi: int
    beat_duration: float


class DemoPresetMetadata(BaseModel):
    preset: DemoPreset
    label: str
    recommended_mode: TranscriptionMode
    bpm: float
    time_signature: TimeSignatureStr
    key: str
    duration_sec: float
    expected_midis: list[int]


class DemoResponse(BaseModel):
    asset: AudioAsset
    metadata: DemoPresetMetadata


class AutoTrimRequest(BaseModel):
    threshold_db: float = Field(default=-45.0, ge=-90.0, le=-5.0)


class AutoTrimResponse(BaseModel):
    trim_start_sec: float
    trim_end_sec: float


class SpectrogramResponse(BaseModel):
    times: list[float]
    freqs_hz: list[float]
    magnitudes_db: list[list[float]]


class TranscribeRequest(BaseModel):
    audio_id: str
    params: TranscriptionParams = Field(default_factory=TranscriptionParams)
    project_name: str | None = None


class TranscribeEnqueueResponse(BaseModel):
    job_id: str


class CancelResponse(BaseModel):
    cancelled: bool


class MusicXmlRenderRequest(BaseModel):
    project: ProjectData
    reapply_quantize: bool = False


class MusicXmlRenderResponse(BaseModel):
    musicxml: str
    project: ProjectData


class ExportMidiRequest(BaseModel):
    project: ProjectData
    variant: Literal["quantized", "unquantized"] = "quantized"


class ExportMusicXmlRequest(BaseModel):
    project: ProjectData
    compressed: bool = False


class ExportPdfRequest(BaseModel):
    project: ProjectData


class ProjectSaveRequest(BaseModel):
    project: ProjectData


class ProjectLoadRequest(BaseModel):
    noteforge_json: dict | str
