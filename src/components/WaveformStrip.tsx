import React, { useEffect, useRef, useState } from "react";
import { Activity, RotateCcw, Scissors } from "lucide-react";
import { useProjectStore } from "../store/useProjectStore";

interface WaveformStripProps {
  onSeek: (timeSec: number) => void;
}

export const WaveformStrip: React.FC<WaveformStripProps> = ({ onSeek }) => {
  const {
    asset,
    project,
    params,
    playback,
    showSpectrogram,
    spectrogramLoading,
    updateParams,
    autoTrimSilence,
    resetTrim,
    toggleSpectrogram,
  } = useProjectStore();

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [draggingHandle, setDraggingHandle] = useState<"in" | "out" | "scrub" | null>(null);
  const [autoTrimBusy, setAutoTrimBusy] = useState(false);

  const duration = project?.duration_sec ?? asset?.duration_sec ?? 0;
  const trimStart = params.trim_start_sec ?? 0;
  const trimEnd = params.trim_end_sec ?? duration;

  // Render waveform + trim mask + handles + playhead
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(100, Math.floor(rect.width));
    const h = Math.max(48, Math.floor(rect.height));

    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // Background
    ctx.fillStyle = "#0B0D12";
    ctx.fillRect(0, 0, w, h);

    // Center baseline
    ctx.strokeStyle = "#1E2533";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    const peaks = asset?.waveform_peaks ?? [];
    if (peaks.length > 0 && duration > 0) {
      const inX = (trimStart / duration) * w;
      const outX = (trimEnd / duration) * w;

      // Active region subtle tint
      ctx.fillStyle = "rgba(0, 212, 255, 0.05)";
      ctx.fillRect(inX, 0, Math.max(0, outX - inX), h);

      // Draw waveform bars
      const step = w / peaks.length;
      for (let i = 0; i < peaks.length; i++) {
        const x = i * step;
        const amp = Math.max(0.02, Math.min(1, peaks[i]));
        const barH = amp * (h - 10);
        const y = (h - barH) / 2;
        const insideTrim = x >= inX && x <= outX;
        ctx.fillStyle = insideTrim ? "#00D4FF" : "#334155";
        ctx.fillRect(x, y, Math.max(1, step - 0.5), barH);
      }

      // Dimmed outside trim regions
      ctx.fillStyle = "rgba(11, 13, 18, 0.55)";
      if (inX > 0) ctx.fillRect(0, 0, inX, h);
      if (outX < w) ctx.fillRect(outX, 0, w - outX, h);

      // Trim In handle
      ctx.strokeStyle = "#00D4FF";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(inX, 0);
      ctx.lineTo(inX, h);
      ctx.stroke();

      ctx.fillStyle = "#00D4FF";
      ctx.fillRect(Math.max(0, inX - 1), 0, 8, 12);

      // Trim Out handle
      ctx.strokeStyle = "#7C5CFC";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(outX, 0);
      ctx.lineTo(outX, h);
      ctx.stroke();

      ctx.fillStyle = "#7C5CFC";
      ctx.fillRect(Math.min(w - 8, outX - 7), 0, 8, 12);

      // Playhead needle
      const playX = Math.max(0, Math.min(w, (playback.currentTimeSec / duration) * w));
      ctx.strokeStyle = "#F1F5F9";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(playX, 0);
      ctx.lineTo(playX, h);
      ctx.stroke();

      ctx.fillStyle = "#F1F5F9";
      ctx.beginPath();
      ctx.moveTo(playX - 4, 0);
      ctx.lineTo(playX + 4, 0);
      ctx.lineTo(playX, 6);
      ctx.closePath();
      ctx.fill();
    }
  }, [asset, duration, trimStart, trimEnd, playback.currentTimeSec]);

  const xToTime = (clientX: number): number => {
    const canvas = canvasRef.current;
    if (!canvas || duration <= 0) return 0;
    const rect = canvas.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    return frac * duration;
  };

  useEffect(() => {
    if (!draggingHandle) return;
    const onMove = (ev: MouseEvent) => {
      if (duration <= 0) return;
      const t = xToTime(ev.clientX);
      if (draggingHandle === "in") {
        const clamped = Math.max(0, Math.min(trimEnd - 0.1, t));
        updateParams({ trim_start_sec: Number(clamped.toFixed(3)) });
      } else if (draggingHandle === "out") {
        const clamped = Math.min(duration, Math.max(trimStart + 0.1, t));
        updateParams({ trim_end_sec: Number(clamped.toFixed(3)) });
      } else if (draggingHandle === "scrub") {
        onSeek(t);
      }
    };
    const onUp = () => setDraggingHandle(null);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [draggingHandle, duration, trimStart, trimEnd, updateParams, onSeek]);

  const handleMouseDown = (ev: React.MouseEvent<HTMLCanvasElement>) => {
    if (!asset || duration <= 0) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const clickX = ev.clientX - rect.left;
    const inX = (trimStart / duration) * rect.width;
    const outX = (trimEnd / duration) * rect.width;

    if (Math.abs(clickX - inX) <= 10) {
      setDraggingHandle("in");
    } else if (Math.abs(clickX - outX) <= 10) {
      setDraggingHandle("out");
    } else {
      setDraggingHandle("scrub");
      onSeek(xToTime(ev.clientX));
    }
  };

  const handleAutoTrim = async () => {
    setAutoTrimBusy(true);
    try {
      await autoTrimSilence();
    } finally {
      setAutoTrimBusy(false);
    }
  };

  return (
    <div className="bg-[#141821] border-b border-[#1E2533] px-3 py-2 shrink-0 space-y-1.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-3 text-[11px]">
          <span className="font-semibold uppercase tracking-wider text-[#94A3B8]">
            Region &amp; Waveform
          </span>
          {asset && (
            <div className="flex items-center gap-2 font-mono text-[11px]">
              <span className="text-[#00D4FF]">In: {trimStart.toFixed(2)}s</span>
              <span className="text-[#7C5CFC]">Out: {trimEnd.toFixed(2)}s</span>
              <span className="text-[#94A3B8]">
                Active: {Math.max(0, trimEnd - trimStart).toFixed(2)}s
              </span>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={!asset || autoTrimBusy}
            onClick={handleAutoTrim}
            className="flex items-center gap-1 px-2 py-1 rounded bg-[#0B0D12] hover:bg-[#1C2230] border border-[#1E2533] text-[11px] font-medium text-[#F1F5F9] disabled:opacity-40 disabled:pointer-events-none transition-colors"
            title="Detect non-silent audio bounds automatically"
          >
            <Scissors className="w-3 h-3 text-[#00D4FF]" />
            <span>{autoTrimBusy ? "Trimming..." : "Auto-Trim Silence"}</span>
          </button>

          <button
            type="button"
            disabled={!asset}
            onClick={resetTrim}
            className="flex items-center gap-1 px-2 py-1 rounded bg-[#0B0D12] hover:bg-[#1C2230] border border-[#1E2533] text-[11px] font-medium text-[#94A3B8] hover:text-[#F1F5F9] disabled:opacity-40 disabled:pointer-events-none transition-colors"
            title="Reset trim handles to full audio"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Reset Trim</span>
          </button>

          <button
            type="button"
            disabled={!asset}
            onClick={() => void toggleSpectrogram()}
            className={`flex items-center gap-1 px-2 py-1 rounded border text-[11px] font-semibold transition-colors disabled:opacity-40 disabled:pointer-events-none ${
              showSpectrogram
                ? "bg-[#7C5CFC]/20 border-[#7C5CFC] text-[#C4B5FD]"
                : "bg-[#0B0D12] hover:bg-[#1C2230] border-[#1E2533] text-[#94A3B8] hover:text-[#F1F5F9]"
            }`}
            title="Toggle STFT Spectrogram Overlay in Piano Roll"
          >
            <Activity className="w-3 h-3" />
            <span>{spectrogramLoading ? "Loading..." : "Spectrogram Overlay"}</span>
          </button>
        </div>
      </div>

      <div ref={containerRef} className="relative h-14 w-full rounded overflow-hidden border border-[#1E2533]">
        <canvas
          ref={canvasRef}
          onMouseDown={handleMouseDown}
          className="w-full h-full block cursor-crosshair"
        />
        {!asset && (
          <div className="absolute inset-0 flex items-center justify-center text-xs text-[#94A3B8] pointer-events-none">
            Load Demo Audio, drop an audio file, or record live audio from the sidebar
          </div>
        )}
      </div>
    </div>
  );
};
