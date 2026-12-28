import React, { useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Cpu,
  Disc3,
  FileAudio,
  Mic,
  Sparkles,
  Upload,
  Wand2,
  X,
} from "lucide-react";
import { apiClient } from "../api/client";
import { useProjectStore } from "../store/useProjectStore";
import {
  KEY_OPTIONS,
  QUANTIZE_GRIDS,
  TIME_SIGNATURES,
  getStemColor,
  midiToNoteName,
  type DemoPreset,
  type QuantizeGrid,
  type TimeSignatureStr,
  type TranscriptionMode,
} from "../types/noteforge";
import { RecorderPanel } from "./RecorderPanel";

const MODE_OPTIONS: { value: TranscriptionMode; label: string; desc: string }[] = [
  { value: "monophonic", label: "Monophonic", desc: "Vocals / Lead melody (pYIN + rests)" },
  { value: "polyphonic", label: "Polyphonic", desc: "Piano / Guitar chords (Basic Pitch ONNX)" },
  { value: "bassline", label: "Bassline", desc: "Low-end tuned tracking (Bass clef)" },
  { value: "full_mix", label: "Full Mix", desc: "Multi-stem separation & transcription" },
];

const DEMO_PRESETS: { preset: DemoPreset; title: string; subtitle: string }[] = [
  { preset: "melody", title: "Melody", subtitle: "C Major • 120 BPM • 4/4" },
  { preset: "bassline", title: "Bassline", subtitle: "A Minor • 100 BPM • 4/4" },
  { preset: "chords", title: "Chords", subtitle: "G Major • 108 BPM • 3/4" },
];

export const LeftSidebar: React.FC = () => {
  const {
    engineStatus,
    asset,
    project,
    params,
    activeInputTab,
    setActiveInputTab,
    sidebarCollapsed,
    setSidebarCollapsed,
    setLoadedAsset,
    loadDemoAudio,
    updateParams,
    setMode,
    startTranscription,
    cancelTranscription,
    transcribeJob,
    toggleStemMute,
    activeStemId,
    setActiveStemId,
    setError,
    showToast,
  } = useProjectStore();

  const [dragOver, setDragOver] = useState(false);
  const [uploadingFile, setUploadingFile] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const importFromBrowserFile = async (file: File) => {
    setUploadingFile(true);
    try {
      const electronPath = window.noteforge?.getDroppedFilePath?.(file);
      const imported = electronPath
        ? await apiClient.importAudioPath(electronPath)
        : await apiClient.uploadAudio(file);
      setLoadedAsset(imported);
      showToast(`Loaded ${imported.filename}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to import audio file");
    } finally {
      setUploadingFile(false);
    }
  };

  const handleBrowseClick = async () => {
    if (window.noteforge?.openAudioFileDialog) {
      try {
        const picked = await window.noteforge.openAudioFileDialog();
        if (!picked) return;
        setUploadingFile(true);
        const imported = await apiClient.importAudioPath(picked.filePath);
        setLoadedAsset(imported);
        showToast(`Loaded ${imported.filename}`);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to import audio");
      } finally {
        setUploadingFile(false);
      }
    } else {
      fileInputRef.current?.click();
    }
  };

  const handleDrop = async (ev: React.DragEvent<HTMLDivElement>) => {
    ev.preventDefault();
    ev.stopPropagation();
    setDragOver(false);
    const file = ev.dataTransfer.files?.[0];
    if (file) {
      await importFromBrowserFile(file);
    }
  };

  if (sidebarCollapsed) {
    return (
      <aside className="w-11 shrink-0 bg-[#141821] border-r border-[#1E2533] flex flex-col items-center py-2.5 gap-3">
        <button
          type="button"
          onClick={() => setSidebarCollapsed(false)}
          className="p-1.5 rounded bg-[#0B0D12] border border-[#1E2533] text-[#94A3B8] hover:text-[#00D4FF] transition-colors"
          title="Expand Studio Sidebar"
          aria-label="Expand Sidebar"
        >
          <ChevronRight className="w-4 h-4" />
        </button>
        <div className="w-6 h-px bg-[#1E2533]" />
        <button
          type="button"
          onClick={() => {
            setSidebarCollapsed(false);
            setActiveInputTab("record");
          }}
          className="p-1.5 rounded text-[#94A3B8] hover:text-[#F1F5F9]"
          title="Record Audio"
        >
          <Mic className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={() => {
            setSidebarCollapsed(false);
            setActiveInputTab("upload");
          }}
          className="p-1.5 rounded text-[#94A3B8] hover:text-[#F1F5F9]"
          title="Import Audio"
        >
          <Upload className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={() => {
            setSidebarCollapsed(false);
            setActiveInputTab("demo");
          }}
          className="p-1.5 rounded text-[#94A3B8] hover:text-[#F1F5F9]"
          title="Demo Audio"
        >
          <Sparkles className="w-4 h-4" />
        </button>
      </aside>
    );
  }

  const isDemucs = engineStatus?.engine_tier === "Demucs Neural Separation";
  const effectiveBpm = params.bpm_override ?? project?.bpm ?? "";
  const effectiveKey = params.key_override ?? "";
  const effectiveTs = params.time_signature_override ?? "";

  return (
    <aside className="w-80 shrink-0 bg-[#141821] border-r border-[#1E2533] flex flex-col h-full overflow-hidden">
      {/* Sidebar Header */}
      <div className="px-3 py-2 border-b border-[#1E2533] flex items-center justify-between shrink-0">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
          Input &amp; Transcription
        </span>
        <button
          type="button"
          onClick={() => setSidebarCollapsed(true)}
          className="p-1 rounded hover:bg-[#1C2230] text-[#94A3B8] hover:text-[#F1F5F9] transition-colors"
          title="Collapse Sidebar"
          aria-label="Collapse Sidebar"
        >
          <ChevronLeft className="w-4 h-4" />
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 overflow-y-auto p-3 space-y-4">
        {/* Input Source Tabs */}
        <section className="space-y-2.5">
          <div className="grid grid-cols-3 bg-[#0B0D12] p-0.5 rounded-md border border-[#1E2533]">
            {(
              [
                { id: "record", label: "Record", icon: Mic },
                { id: "upload", label: "Upload", icon: Upload },
                { id: "demo", label: "Demo Audio", icon: Sparkles },
              ] as const
            ).map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setActiveInputTab(id)}
                className={`flex items-center justify-center gap-1 py-1.5 rounded text-[11px] font-semibold transition-colors ${
                  activeInputTab === id
                    ? "bg-[#1C2230] text-[#00D4FF] shadow-sm"
                    : "text-[#94A3B8] hover:text-[#F1F5F9]"
                }`}
              >
                <Icon className="w-3 h-3" />
                <span>{label}</span>
              </button>
            ))}
          </div>

          {activeInputTab === "record" && <RecorderPanel />}

          {activeInputTab === "upload" && (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={handleDrop}
              className={`border border-dashed rounded-lg p-4 text-center transition-colors ${
                dragOver
                  ? "border-[#00D4FF] bg-[#00D4FF]/10"
                  : "border-[#1E2533] bg-[#0B0D12]/60 hover:border-[#2E384D]"
              }`}
            >
              <FileAudio className="w-7 h-7 mx-auto mb-2 text-[#00D4FF]" />
              <p className="text-xs font-medium text-[#F1F5F9]">
                Drop audio or video file here
              </p>
              <p className="text-[10px] text-[#94A3B8] mt-0.5">
                WAV, MP3, FLAC, OGG, M4A, MP4 (local FFmpeg)
              </p>
              <button
                type="button"
                onClick={handleBrowseClick}
                disabled={uploadingFile}
                className="mt-3 px-3 py-1.5 rounded bg-[#1C2230] hover:bg-[#252D40] border border-[#1E2533] text-xs font-semibold text-[#F1F5F9] transition-colors"
              >
                {uploadingFile ? "Decoding..." : "Browse File"}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".wav,.mp3,.flac,.ogg,.m4a,.mp4"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void importFromBrowserFile(file);
                }}
              />
            </div>
          )}

          {activeInputTab === "demo" && (
            <div className="space-y-1.5">
              {DEMO_PRESETS.map((item) => (
                <button
                  key={item.preset}
                  type="button"
                  onClick={() => void loadDemoAudio(item.preset)}
                  className="w-full text-left px-3 py-2 rounded-md bg-[#0B0D12] hover:bg-[#1C2230] border border-[#1E2533] hover:border-[#00D4FF]/50 transition-all flex items-center justify-between group"
                >
                  <div>
                    <div className="text-xs font-semibold text-[#F1F5F9] group-hover:text-[#00D4FF]">
                      Load Demo: {item.title}
                    </div>
                    <div className="text-[10px] text-[#94A3B8] font-mono">{item.subtitle}</div>
                  </div>
                  <Disc3 className="w-4 h-4 text-[#7C5CFC] shrink-0" />
                </button>
              ))}
            </div>
          )}

          {asset && (
            <div className="px-2.5 py-1.5 rounded bg-[#0B0D12] border border-[#1E2533] flex items-center justify-between text-[11px]">
              <span className="truncate text-[#F1F5F9] font-medium" title={asset.filename}>
                {asset.filename}
              </span>
              <span className="font-mono text-[#00D4FF] shrink-0 ml-2">
                {asset.duration_sec.toFixed(2)}s
              </span>
            </div>
          )}
        </section>

        <div className="border-t border-[#1E2533]" />

        {/* Transcription Mode & Engine Badge */}
        <section className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
              Mode &amp; Engine
            </span>
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                isDemucs
                  ? "bg-[#7C5CFC]/15 border-[#7C5CFC]/50 text-[#C4B5FD]"
                  : "bg-[#00D4FF]/10 border-[#00D4FF]/40 text-[#00D4FF]"
              }`}
              title={
                engineStatus
                  ? `Basic Pitch ONNX: ${engineStatus.basic_pitch_onnx ? "Ready" : "Missing"} | FFmpeg: ${engineStatus.ffmpeg_available ? "Ready" : "Missing"}`
                  : "Checking local engine capabilities"
              }
            >
              <Cpu className="w-2.5 h-2.5" />
              {engineStatus?.engine_tier ?? "Fast DSP Fallback"}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            {MODE_OPTIONS.map((m) => (
              <button
                key={m.value}
                type="button"
                onClick={() => setMode(m.value)}
                title={m.desc}
                className={`px-2.5 py-1.5 rounded text-left border transition-all ${
                  params.mode === m.value
                    ? "bg-[#00D4FF]/15 border-[#00D4FF] text-[#F1F5F9]"
                    : "bg-[#0B0D12] border-[#1E2533] text-[#94A3B8] hover:text-[#F1F5F9]"
                }`}
              >
                <div className="text-[11px] font-semibold">{m.label}</div>
              </button>
            ))}
          </div>

          {params.mode === "monophonic" && (
            <label className="flex items-center justify-between px-2.5 py-1.5 rounded bg-[#0B0D12] border border-[#1E2533] text-[11px] text-[#94A3B8] cursor-pointer">
              <span>Lyric Placeholders (&quot;la&quot;)</span>
              <input
                type="checkbox"
                checked={params.include_lyric_placeholders}
                onChange={(e) =>
                  updateParams({ include_lyric_placeholders: e.target.checked })
                }
                className="accent-[#00D4FF]"
              />
            </label>
          )}
        </section>

        {/* Musical Parameters */}
        <section className="space-y-2.5">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            Musical &amp; DSP Controls
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="block text-[10px] text-[#94A3B8] mb-1">
                Key {project?.detected_key ? `(Det: ${project.detected_key})` : ""}
              </label>
              <select
                value={effectiveKey}
                onChange={(e) =>
                  updateParams({ key_override: e.target.value ? e.target.value : null })
                }
                className="w-full bg-[#0B0D12] border border-[#1E2533] rounded px-2 py-1 text-xs text-[#F1F5F9] outline-none focus:border-[#00D4FF]"
              >
                <option value="">
                  {project ? `Auto (${project.detected_key})` : "Auto-Detect"}
                </option>
                {KEY_OPTIONS.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[10px] text-[#94A3B8] mb-1">
                Time Sig {project ? `(${project.detected_time_signature})` : ""}
              </label>
              <select
                value={effectiveTs}
                onChange={(e) =>
                  updateParams({
                    time_signature_override: e.target.value
                      ? (e.target.value as TimeSignatureStr)
                      : null,
                  })
                }
                className="w-full bg-[#0B0D12] border border-[#1E2533] rounded px-2 py-1 text-xs text-[#F1F5F9] outline-none focus:border-[#00D4FF]"
              >
                <option value="">
                  {project ? `Auto (${project.detected_time_signature})` : "Auto-Detect"}
                </option>
                {TIME_SIGNATURES.map((ts) => (
                  <option key={ts} value={ts}>
                    {ts}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="block text-[10px] text-[#94A3B8] mb-1">
                BPM {project ? `(Det: ${Math.round(project.detected_bpm)})` : ""}
              </label>
              <input
                type="number"
                min={40}
                max={240}
                placeholder={project ? String(Math.round(project.detected_bpm)) : "Auto"}
                value={effectiveBpm}
                onChange={(e) => {
                  const val = e.target.value.trim();
                  updateParams(
                    {
                      bpm_override: val ? Math.max(40, Math.min(240, Number(val))) : null,
                    },
                    { reapplyQuantize: true }
                  );
                }}
                className="w-full bg-[#0B0D12] border border-[#1E2533] rounded px-2 py-1 text-xs font-mono text-[#F1F5F9] outline-none focus:border-[#00D4FF]"
              />
            </div>

            <div>
              <label className="block text-[10px] text-[#94A3B8] mb-1">Quantize Grid</label>
              <select
                value={params.quantize_grid}
                onChange={(e) =>
                  updateParams(
                    { quantize_grid: e.target.value as QuantizeGrid },
                    { reapplyQuantize: true }
                  )
                }
                className="w-full bg-[#0B0D12] border border-[#1E2533] rounded px-2 py-1 text-xs text-[#F1F5F9] outline-none focus:border-[#00D4FF]"
              >
                {QUANTIZE_GRIDS.map((q) => (
                  <option key={q.value} value={q.value}>
                    {q.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Confidence Slider */}
          <div>
            <div className="flex items-center justify-between text-[10px] mb-1">
              <span className="text-[#94A3B8]">Confidence Threshold</span>
              <span className="font-mono text-[#00D4FF]">
                {Math.round(params.confidence_threshold * 100)}%
              </span>
            </div>
            <input
              type="range"
              min={0.05}
              max={0.95}
              step={0.05}
              value={params.confidence_threshold}
              onChange={(e) => updateParams({ confidence_threshold: Number(e.target.value) })}
              className="w-full nf-slider"
            />
          </div>

          {/* Min Duration Slider */}
          <div>
            <div className="flex items-center justify-between text-[10px] mb-1">
              <span className="text-[#94A3B8]">Min Note Duration</span>
              <span className="font-mono text-[#7C5CFC]">{params.min_note_duration_ms} ms</span>
            </div>
            <input
              type="range"
              min={20}
              max={300}
              step={10}
              value={params.min_note_duration_ms}
              onChange={(e) => updateParams({ min_note_duration_ms: Number(e.target.value) })}
              className="w-full nf-slider nf-slider-violet"
            />
          </div>

          {/* Pitch Range */}
          <div>
            <div className="flex items-center justify-between text-[10px] mb-1">
              <span className="text-[#94A3B8]">Pitch Range</span>
              <span className="font-mono text-[#F1F5F9]">
                {midiToNoteName(params.pitch_min_midi)} – {midiToNoteName(params.pitch_max_midi)}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="number"
                min={21}
                max={params.pitch_max_midi - 1}
                value={params.pitch_min_midi}
                onChange={(e) =>
                  updateParams({
                    pitch_min_midi: Math.max(
                      21,
                      Math.min(params.pitch_max_midi - 1, Number(e.target.value) || 21)
                    ),
                  })
                }
                className="w-full bg-[#0B0D12] border border-[#1E2533] rounded px-2 py-1 text-xs font-mono text-[#F1F5F9]"
                title="Minimum MIDI Pitch"
              />
              <input
                type="number"
                min={params.pitch_min_midi + 1}
                max={108}
                value={params.pitch_max_midi}
                onChange={(e) =>
                  updateParams({
                    pitch_max_midi: Math.min(
                      108,
                      Math.max(params.pitch_min_midi + 1, Number(e.target.value) || 108)
                    ),
                  })
                }
                className="w-full bg-[#0B0D12] border border-[#1E2533] rounded px-2 py-1 text-xs font-mono text-[#F1F5F9]"
                title="Maximum MIDI Pitch"
              />
            </div>
          </div>
        </section>

        {/* Stems List */}
        {project && project.stems.length > 0 && (
          <section className="space-y-1.5">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
              Stems ({project.stems.length})
            </div>
            <div className="space-y-1">
              {project.stems.map((stem) => {
                const color = getStemColor(stem.id);
                const isActive = (activeStemId ?? project.stems[0]?.id) === stem.id;
                return (
                  <div
                    key={stem.id}
                    onClick={() => setActiveStemId(stem.id)}
                    className={`px-2.5 py-1.5 rounded border flex items-center justify-between cursor-pointer transition-colors ${
                      isActive
                        ? "bg-[#1C2230] border-[#00D4FF]/60"
                        : "bg-[#0B0D12] border-[#1E2533] hover:border-[#2E384D]"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="w-2.5 h-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: color }}
                      />
                      <span className="text-xs font-medium text-[#F1F5F9] truncate">
                        {stem.name}
                      </span>
                      <span className="text-[10px] font-mono text-[#94A3B8]">
                        ({stem.notes.length})
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleStemMute(stem.id);
                      }}
                      className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                        stem.muted
                          ? "bg-[#EF4444]/20 text-[#EF4444] border border-[#EF4444]/40"
                          : "bg-[#141821] text-[#94A3B8] border border-[#1E2533]"
                      }`}
                    >
                      {stem.muted ? "MUTED" : "ON"}
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>

      {/* Bottom Sticky Transcribe CTA & Streaming Progress */}
      <div className="p-3 border-t border-[#1E2533] bg-[#141821] shrink-0 space-y-2">
        {transcribeJob && (
          <div className="bg-[#0B0D12] border border-[#1E2533] rounded-md p-2 space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-[#00D4FF] font-medium truncate">
                {transcribeJob.message}
              </span>
              <button
                type="button"
                onClick={cancelTranscription}
                className="text-[#94A3B8] hover:text-[#EF4444] ml-2 shrink-0"
                title="Cancel Transcription"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="h-1.5 bg-[#141821] rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-[#00D4FF] to-[#7C5CFC] transition-all duration-200"
                style={{ width: `${Math.max(4, Math.round(transcribeJob.progress * 100))}%` }}
              />
            </div>
          </div>
        )}

        <button
          type="button"
          onClick={startTranscription}
          disabled={!asset || Boolean(transcribeJob)}
          className="w-full py-2.5 px-4 rounded-md text-xs font-bold tracking-wide uppercase flex items-center justify-center gap-2 bg-gradient-to-r from-[#00D4FF] to-[#7C5CFC] text-[#0B0D12] hover:brightness-110 disabled:opacity-40 disabled:pointer-events-none transition-all shadow-[0_0_20px_rgba(0,212,255,0.2)]"
        >
          <Wand2 className="w-4 h-4" />
          <span>{transcribeJob ? "Transcribing..." : "Transcribe"}</span>
        </button>
      </div>
    </aside>
  );
};
