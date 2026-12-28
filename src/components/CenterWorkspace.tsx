import React from "react";
import { Columns2, FileMusic, Piano, Sparkles, Wand2 } from "lucide-react";
import { useProjectStore } from "../store/useProjectStore";
import { PianoRoll } from "./PianoRoll";
import { SheetMusicPreview } from "./SheetMusicPreview";
import { WaveformStrip } from "./WaveformStrip";

interface CenterWorkspaceProps {
  onSeek: (timeSec: number) => void;
}

export const CenterWorkspace: React.FC<CenterWorkspaceProps> = ({ onSeek }) => {
  const {
    asset,
    project,
    viewMode,
    setViewMode,
    transcribeJob,
    loadDemoAudio,
    startTranscription,
  } = useProjectStore();

  const totalNotes =
    project?.stems.reduce((acc, s) => acc + s.notes.length, 0) ?? 0;

  return (
    <main className="flex-1 flex flex-col min-w-0 h-full bg-[#0B0D12] overflow-hidden relative">
      {/* Waveform & Trim Strip */}
      <WaveformStrip onSeek={onSeek} />

      {/* View Switcher & Metadata Bar */}
      <div className="h-9 shrink-0 bg-[#141821] border-b border-[#1E2533] px-3 flex items-center justify-between gap-2">
        <div className="flex items-center bg-[#0B0D12] p-0.5 rounded border border-[#1E2533]">
          {(
            [
              { id: "piano_roll", label: "Piano Roll", icon: Piano },
              { id: "sheet_music", label: "Sheet Music", icon: FileMusic },
              { id: "dual_split", label: "Dual Split", icon: Columns2 },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setViewMode(id)}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] font-semibold transition-colors ${
                viewMode === id
                  ? "bg-[#1C2230] text-[#00D4FF]"
                  : "text-[#94A3B8] hover:text-[#F1F5F9]"
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{label}</span>
            </button>
          ))}
        </div>

        {project && (
          <div className="flex items-center gap-2 text-[11px] font-mono">
            <span className="px-2 py-0.5 rounded bg-[#0B0D12] border border-[#1E2533] text-[#00D4FF]">
              {Math.round(project.bpm)} BPM
            </span>
            <span className="px-2 py-0.5 rounded bg-[#0B0D12] border border-[#1E2533] text-[#7C5CFC]">
              {project.key}
            </span>
            <span className="px-2 py-0.5 rounded bg-[#0B0D12] border border-[#1E2533] text-[#F1F5F9]">
              {project.time_signature}
            </span>
            <span className="hidden sm:inline text-[#94A3B8]">
              {totalNotes} notes
            </span>
          </div>
        )}
      </div>

      {/* Main Editor Content */}
      <div className="flex-1 min-h-0 relative overflow-hidden">
        {!project ? (
          <div className="h-full flex items-center justify-center p-6">
            <div className="max-w-md w-full bg-[#141821] border border-[#1E2533] rounded-xl p-6 text-center space-y-4 shadow-2xl">
              <div className="w-12 h-12 mx-auto rounded-xl bg-gradient-to-br from-[#00D4FF]/20 to-[#7C5CFC]/20 border border-[#00D4FF]/40 flex items-center justify-center">
                {asset ? (
                  <Wand2 className="w-6 h-6 text-[#00D4FF]" />
                ) : (
                  <Sparkles className="w-6 h-6 text-[#7C5CFC]" />
                )}
              </div>

              {asset ? (
                <>
                  <div>
                    <h2 className="text-base font-semibold text-[#F1F5F9]">
                      Audio Ready: {asset.filename}
                    </h2>
                    <p className="text-xs text-[#94A3B8] mt-1">
                      Adjust trim handles above or choose a transcription mode in the sidebar, then
                      click <strong className="text-[#00D4FF]">Transcribe</strong> to generate MIDI
                      and MusicXML.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void startTranscription()}
                    disabled={Boolean(transcribeJob)}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-md text-xs font-bold uppercase tracking-wider bg-gradient-to-r from-[#00D4FF] to-[#7C5CFC] text-[#0B0D12] hover:brightness-110 disabled:opacity-40"
                  >
                    <Wand2 className="w-4 h-4" />
                    <span>Transcribe Now</span>
                  </button>
                </>
              ) : (
                <>
                  <div>
                    <h2 className="text-base font-semibold text-[#F1F5F9]">
                      Local-First Audio-to-MIDI &amp; MusicXML Studio
                    </h2>
                    <p className="text-xs text-[#94A3B8] mt-1">
                      100% offline transcription using local pYIN, Spotify Basic Pitch (ONNX), and
                      Music21. Record live, drop WAV/MP3/FLAC/OGG/M4A/MP4 audio, or start with a
                      built-in demo.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => void loadDemoAudio("melody")}
                      className="px-3.5 py-2 rounded-md bg-[#0B0D12] hover:bg-[#1C2230] border border-[#00D4FF]/50 text-xs font-semibold text-[#00D4FF] transition-colors"
                    >
                      Load Demo Melody
                    </button>
                    <button
                      type="button"
                      onClick={() => void loadDemoAudio("chords")}
                      className="px-3.5 py-2 rounded-md bg-[#0B0D12] hover:bg-[#1C2230] border border-[#7C5CFC]/50 text-xs font-semibold text-[#C4B5FD] transition-colors"
                    >
                      Load Demo Chords
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        ) : viewMode === "piano_roll" ? (
          <PianoRoll onSeek={onSeek} />
        ) : viewMode === "sheet_music" ? (
          <SheetMusicPreview />
        ) : (
          <div className="h-full grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-[#1E2533] overflow-hidden">
            <div className="min-h-0 h-full overflow-hidden">
              <PianoRoll onSeek={onSeek} />
            </div>
            <div className="min-h-0 h-full overflow-hidden">
              <SheetMusicPreview />
            </div>
          </div>
        )}

        {/* Active Transcription Progress Overlay */}
        {transcribeJob && (
          <div className="absolute inset-0 bg-[#0B0D12]/75 backdrop-blur-sm flex items-center justify-center z-30">
            <div className="w-80 bg-[#141821] border border-[#1E2533] rounded-xl p-5 space-y-3 shadow-2xl">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-[#F1F5F9]">Transcribing Audio...</span>
                <span className="font-mono text-[#00D4FF]">
                  {Math.round(transcribeJob.progress * 100)}%
                </span>
              </div>
              <div className="h-2 bg-[#0B0D12] rounded-full overflow-hidden border border-[#1E2533]">
                <div
                  className="h-full bg-gradient-to-r from-[#00D4FF] to-[#7C5CFC] transition-all duration-200"
                  style={{ width: `${Math.max(4, Math.round(transcribeJob.progress * 100))}%` }}
                />
              </div>
              <div className="text-[11px] font-mono text-[#94A3B8]">{transcribeJob.message}</div>
            </div>
          </div>
        )}
      </div>
    </main>
  );
};
