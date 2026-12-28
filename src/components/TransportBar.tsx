import React from "react";
import { Pause, Play, Repeat, Square, Volume2 } from "lucide-react";
import { useProjectStore } from "../store/useProjectStore";
import { getStemColor, parseTimeSignature, type PlaybackSpeed } from "../types/noteforge";

interface TransportBarProps {
  onTogglePlay: () => void;
  onStop: () => void;
}

const SPEEDS: PlaybackSpeed[] = [0.5, 0.75, 1.0];

function formatTimecode(sec: number): string {
  const clamped = Math.max(0, sec);
  const mins = Math.floor(clamped / 60);
  const secs = Math.floor(clamped % 60);
  const ms = Math.floor((clamped - Math.floor(clamped)) * 1000);
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

function formatBarBeatTick(
  sec: number,
  bpm: number,
  ts: "4/4" | "3/4" | "6/8" | "12/8" | "2/4",
  trimStartSec: number
): string {
  const { numerator } = parseTimeSignature(ts);
  const relSec = Math.max(0, sec - trimStartSec);
  const totalBeats = (relSec * Math.max(40, bpm)) / 60;
  const bar = Math.floor(totalBeats / numerator) + 1;
  const beat = Math.floor(totalBeats % numerator) + 1;
  const tick = Math.floor((totalBeats - Math.floor(totalBeats)) * 480);
  return `${String(bar).padStart(3, "0")}:${beat}:${String(tick).padStart(3, "0")}`;
}

export const TransportBar: React.FC<TransportBarProps> = ({ onTogglePlay, onStop }) => {
  const {
    asset,
    project,
    playback,
    setPlayback,
    toggleStemMute,
    toggleStemSolo,
  } = useProjectStore();

  const canPlay = Boolean(asset || project);
  const bpm = project?.bpm ?? 120;
  const ts = project?.time_signature ?? "4/4";
  const trimStart = project?.params.trim_start_sec ?? 0;

  return (
    <footer className="h-14 shrink-0 bg-[#141821] border-t border-[#1E2533] px-3 flex items-center justify-between gap-3 select-none overflow-x-auto">
      {/* Left: Transport Controls + Speed + Timecode */}
      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onTogglePlay}
          disabled={!canPlay}
          title="Play / Pause (Space)"
          aria-label="Play or Pause"
          className={`w-8 h-8 rounded-full flex items-center justify-center transition-all disabled:opacity-40 disabled:pointer-events-none ${
            playback.isPlaying
              ? "bg-[#00D4FF] text-[#0B0D12] shadow-[0_0_12px_rgba(0,212,255,0.45)]"
              : "bg-[#1C2230] hover:bg-[#252D40] border border-[#1E2533] text-[#F1F5F9]"
          }`}
        >
          {playback.isPlaying ? (
            <Pause className="w-4 h-4 fill-current" />
          ) : (
            <Play className="w-4 h-4 fill-current ml-0.5" />
          )}
        </button>

        <button
          type="button"
          onClick={onStop}
          disabled={!canPlay}
          title="Stop"
          aria-label="Stop"
          className="w-7 h-7 rounded flex items-center justify-center bg-[#0B0D12] hover:bg-[#1C2230] border border-[#1E2533] text-[#94A3B8] hover:text-[#F1F5F9] disabled:opacity-40"
        >
          <Square className="w-3.5 h-3.5 fill-current" />
        </button>

        <button
          type="button"
          onClick={() => setPlayback({ loopEnabled: !playback.loopEnabled })}
          disabled={!canPlay}
          title="Loop Region"
          className={`px-2 py-1 rounded text-[11px] font-semibold border flex items-center gap-1 transition-colors disabled:opacity-40 ${
            playback.loopEnabled
              ? "bg-[#7C5CFC]/20 border-[#7C5CFC] text-[#C4B5FD]"
              : "bg-[#0B0D12] border-[#1E2533] text-[#94A3B8] hover:text-[#F1F5F9]"
          }`}
        >
          <Repeat className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">Loop</span>
        </button>

        <button
          type="button"
          onClick={() => setPlayback({ metronomeEnabled: !playback.metronomeEnabled })}
          disabled={!project}
          title="Toggle Metronome Click"
          className={`px-2 py-1 rounded text-[11px] font-semibold border transition-colors disabled:opacity-40 ${
            playback.metronomeEnabled
              ? "bg-[#00D4FF]/20 border-[#00D4FF] text-[#00D4FF]"
              : "bg-[#0B0D12] border-[#1E2533] text-[#94A3B8] hover:text-[#F1F5F9]"
          }`}
        >
          Click
        </button>

        {/* Speed Selector */}
        <div className="flex items-center bg-[#0B0D12] p-0.5 rounded border border-[#1E2533]">
          {SPEEDS.map((sp) => (
            <button
              key={sp}
              type="button"
              onClick={() => setPlayback({ speed: sp })}
              className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold transition-colors ${
                playback.speed === sp
                  ? "bg-[#00D4FF] text-[#0B0D12]"
                  : "text-[#94A3B8] hover:text-[#F1F5F9]"
              }`}
              title={`Pitch-preserved ${sp}x speed`}
            >
              {sp === 1 ? "1.0x" : `${sp}x`}
            </button>
          ))}
        </div>

        {/* Timecode & Bar:Beat:Tick */}
        <div className="bg-[#0B0D12] border border-[#1E2533] rounded px-2.5 py-1 flex items-center gap-2 font-mono text-xs">
          <span className="text-[#00D4FF]">
            {formatBarBeatTick(playback.currentTimeSec, bpm, ts, trimStart)}
          </span>
          <span className="text-[#1E2533]">|</span>
          <span className="text-[#F1F5F9]">{formatTimecode(playback.currentTimeSec)}</span>
        </div>
      </div>

      {/* Center: Per-Stem Mute/Solo Pills */}
      {project && project.stems.length > 0 && (
        <div className="flex items-center gap-1.5 overflow-x-auto py-0.5">
          {project.stems.map((stem) => {
            const color = getStemColor(stem.id);
            return (
              <div
                key={stem.id}
                className="flex items-center gap-1 px-2 py-1 rounded bg-[#0B0D12] border border-[#1E2533] text-[10px] shrink-0"
              >
                <span
                  className="w-2 h-2 rounded-full"
                  style={{ backgroundColor: color }}
                />
                <span className="font-medium text-[#F1F5F9] max-w-[70px] truncate">
                  {stem.name}
                </span>
                <button
                  type="button"
                  onClick={() => toggleStemMute(stem.id)}
                  className={`px-1 rounded font-bold ${
                    stem.muted
                      ? "bg-[#EF4444] text-white"
                      : "bg-[#141821] text-[#94A3B8] hover:text-[#F1F5F9]"
                  }`}
                  title={`Mute ${stem.name}`}
                >
                  M
                </button>
                <button
                  type="button"
                  onClick={() => toggleStemSolo(stem.id)}
                  className={`px-1 rounded font-bold ${
                    stem.solo
                      ? "bg-[#F59E0B] text-[#0B0D12]"
                      : "bg-[#141821] text-[#94A3B8] hover:text-[#F1F5F9]"
                  }`}
                  title={`Solo ${stem.name}`}
                >
                  S
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Right: A/B Original Audio vs Synthesized MIDI Faders */}
      <div className="flex items-center gap-3 shrink-0">
        <div className="flex items-center gap-1.5">
          <Volume2 className="w-3.5 h-3.5 text-[#00D4FF]" />
          <span className="text-[10px] font-semibold text-[#94A3B8] w-10">Audio</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={playback.audioMix}
            onChange={(e) => setPlayback({ audioMix: Number(e.target.value) })}
            className="w-20 nf-slider"
            aria-label="Original Audio Mix"
          />
          <span className="font-mono text-[10px] text-[#94A3B8] w-7 text-right">
            {Math.round(playback.audioMix * 100)}%
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-[10px] font-semibold text-[#94A3B8] w-8">MIDI</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={playback.midiMix}
            onChange={(e) => setPlayback({ midiMix: Number(e.target.value) })}
            className="w-20 nf-slider nf-slider-violet"
            aria-label="Synthesized MIDI Mix"
          />
          <span className="font-mono text-[10px] text-[#94A3B8] w-7 text-right">
            {Math.round(playback.midiMix * 100)}%
          </span>
        </div>
      </div>
    </footer>
  );
};
