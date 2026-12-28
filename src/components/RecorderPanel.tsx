import React, { useCallback, useEffect, useRef, useState } from "react";
import { Mic, RefreshCw, Square } from "lucide-react";
import { apiClient } from "../api/client";
import {
  listAudioInputDevices,
  StudioRecorder,
  type AudioInputDevice,
  type CountInTick,
  type RecorderMeterSnapshot,
  type RecorderPhase,
} from "../audio/recorder";
import { useProjectStore } from "../store/useProjectStore";
import { parseTimeSignature } from "../types/noteforge";

export const RecorderPanel: React.FC = () => {
  const { params, project, setLoadedAsset, setError, showToast } = useProjectStore();

  const [devices, setDevices] = useState<AudioInputDevice[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
  const [monitoring, setMonitoring] = useState(false);
  const [phase, setPhase] = useState<RecorderPhase>("idle");
  const [countInBars, setCountInBars] = useState<0 | 1 | 2>(1);
  const [countInBpm, setCountInBpm] = useState<number>(120);
  const [countInTick, setCountInTick] = useState<CountInTick | null>(null);
  const [uploading, setUploading] = useState(false);
  const [meter, setMeter] = useState<RecorderMeterSnapshot>({
    rmsDbfs: -60,
    peakDbfs: -60,
    peakHoldDbfs: -60,
    clipping: false,
    waveformPeaks: new Array(160).fill(0),
    elapsedSec: 0,
  });

  const recorderRef = useRef<StudioRecorder | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const refreshDevices = useCallback(async () => {
    try {
      const list = await listAudioInputDevices();
      setDevices(list);
      if (list.length > 0 && !selectedDeviceId) {
        setSelectedDeviceId(list[0].deviceId);
      }
    } catch {
      // Ignore enumerate failure
    }
  }, [selectedDeviceId]);

  useEffect(() => {
    const rec = new StudioRecorder();
    rec.setCallbacks({
      onMeter: (snap) => setMeter(snap),
      onPhaseChange: (p) => {
        setPhase(p);
        if (p !== "count_in") setCountInTick(null);
      },
      onCountInTick: (tick) => setCountInTick(tick),
    });
    recorderRef.current = rec;
    void refreshDevices();

    return () => {
      void rec.stopMonitor();
    };
  }, [refreshDevices]);

  // Draw live scrolling waveform canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    ctx.fillStyle = "#0B0D12";
    ctx.fillRect(0, 0, w, h);

    // Center line
    ctx.strokeStyle = "#1E2533";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    const peaks = meter.waveformPeaks;
    const barW = w / Math.max(1, peaks.length);
    for (let i = 0; i < peaks.length; i++) {
      const amp = Math.max(0.02, peaks[i]);
      const barH = amp * (h - 6);
      const x = i * barW;
      const y = (h - barH) / 2;
      ctx.fillStyle = phase === "recording" ? "#EF4444" : "#00D4FF";
      ctx.fillRect(x, y, Math.max(1, barW - 0.8), barH);
    }
  }, [meter.waveformPeaks, phase]);

  const handleToggleMonitor = async () => {
    const rec = recorderRef.current;
    if (!rec) return;
    try {
      if (monitoring) {
        await rec.stopMonitor();
        setMonitoring(false);
      } else {
        await rec.startMonitor(selectedDeviceId || undefined);
        setMonitoring(true);
        await refreshDevices();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not access audio input device");
    }
  };

  const handleDeviceChange = async (nextId: string) => {
    setSelectedDeviceId(nextId);
    if (monitoring && recorderRef.current) {
      try {
        await recorderRef.current.startMonitor(nextId || undefined);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to switch audio input");
      }
    }
  };

  const handleRecordClick = async () => {
    const rec = recorderRef.current;
    if (!rec) return;

    if (phase === "count_in") {
      rec.cancelCountIn();
      return;
    }

    if (phase === "recording") {
      const result = rec.stopRecording();
      if (!result || result.durationSec < 0.08) {
        setError("Recording was too short. Try capturing at least 0.2 seconds.");
        return;
      }
      setUploading(true);
      try {
        const tsName = `Recording_${new Date().toISOString().slice(11, 19).replace(/:/g, "-")}.wav`;
        const asset = await apiClient.uploadRecordedAudio(result.blob, tsName);
        setLoadedAsset(asset, undefined, tsName.replace(/\.wav$/, ""));
        showToast(`Captured ${result.durationSec.toFixed(1)}s lossless WAV`);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to upload recorded audio");
      } finally {
        setUploading(false);
      }
      return;
    }

    try {
      if (!monitoring) {
        setMonitoring(true);
      }
      const ts = params.time_signature_override ?? project?.time_signature ?? "4/4";
      const { numerator } = parseTimeSignature(ts);
      await rec.startRecording({
        deviceId: selectedDeviceId || undefined,
        countInBars,
        bpm: countInBpm,
        beatsPerBar: numerator,
      });
      await refreshDevices();
    } catch (err) {
      setMonitoring(false);
      setError(err instanceof Error ? err.message : "Could not start recording");
    }
  };

  const dbfsToPercent = (db: number) => Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
  const rmsPct = dbfsToPercent(meter.rmsDbfs);
  const peakHoldPct = dbfsToPercent(meter.peakHoldDbfs);

  return (
    <div className="space-y-2.5">
      {/* Device Selector */}
      <div>
        <div className="flex items-center justify-between mb-1">
          <label className="text-[11px] font-medium text-[#94A3B8]">Input Device</label>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleToggleMonitor}
              disabled={phase !== "idle"}
              className={`px-2 py-0.5 rounded text-[10px] font-semibold border transition-colors ${
                monitoring
                  ? "bg-[#10B981]/15 border-[#10B981]/50 text-[#10B981]"
                  : "bg-[#0B0D12] border-[#1E2533] text-[#94A3B8] hover:text-[#F1F5F9]"
              }`}
            >
              {monitoring ? "Monitoring" : "Monitor"}
            </button>
            <button
              type="button"
              onClick={refreshDevices}
              className="p-1 rounded bg-[#0B0D12] border border-[#1E2533] text-[#94A3B8] hover:text-[#F1F5F9]"
              title="Refresh Audio Devices"
            >
              <RefreshCw className="w-3 h-3" />
            </button>
          </div>
        </div>
        <select
          value={selectedDeviceId}
          onChange={(e) => handleDeviceChange(e.target.value)}
          disabled={phase !== "idle"}
          aria-label="Audio Input Device"
          className="w-full bg-[#0B0D12] border border-[#1E2533] rounded px-2 py-1.5 text-xs text-[#F1F5F9] outline-none focus:border-[#00D4FF]"
        >
          {devices.length === 0 ? (
            <option value="">Default System Microphone</option>
          ) : (
            devices.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label}
              </option>
            ))
          )}
        </select>
      </div>

      {/* Live dBFS Meter with Peak Hold & Clip LED */}
      <div className="bg-[#0B0D12] border border-[#1E2533] rounded p-2 space-y-1.5">
        <div className="flex items-center justify-between text-[10px] font-mono">
          <span className="text-[#94A3B8]">
            LEVEL{" "}
            <span className="text-[#F1F5F9]">
              {meter.rmsDbfs <= -59.5 ? "-∞" : meter.rmsDbfs.toFixed(1)} dBFS
            </span>
          </span>
          <span
            className={`px-1.5 py-0.5 rounded font-bold tracking-wider ${
              meter.clipping
                ? "bg-[#EF4444] text-white shadow-[0_0_8px_#EF4444]"
                : "bg-[#141821] text-[#94A3B8]/50 border border-[#1E2533]"
            }`}
          >
            CLIP
          </span>
        </div>

        <div className="relative h-2.5 bg-[#141821] rounded-sm overflow-hidden border border-[#1E2533]">
          <div
            className="h-full transition-[width] duration-75"
            style={{
              width: `${rmsPct}%`,
              background:
                rmsPct > 90
                  ? "linear-gradient(90deg, #10B981 0%, #F59E0B 75%, #EF4444 100%)"
                  : "linear-gradient(90deg, #00D4FF 0%, #10B981 75%, #F59E0B 100%)",
            }}
          />
          {peakHoldPct > 1 && (
            <div
              className="absolute top-0 bottom-0 w-0.5 bg-[#F1F5F9]"
              style={{ left: `calc(${peakHoldPct}% - 1px)` }}
            />
          )}
        </div>

        {/* Real-time Waveform Canvas */}
        <canvas
          ref={canvasRef}
          width={240}
          height={44}
          className="w-full h-11 rounded border border-[#1E2533]"
        />
      </div>

      {/* Count-In & BPM */}
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="block text-[10px] font-medium text-[#94A3B8] mb-1">
            Count-In
          </label>
          <div className="grid grid-cols-3 rounded overflow-hidden border border-[#1E2533] bg-[#0B0D12]">
            {([0, 1, 2] as const).map((bars) => (
              <button
                key={bars}
                type="button"
                disabled={phase !== "idle"}
                onClick={() => setCountInBars(bars)}
                className={`py-1 text-[10px] font-semibold transition-colors ${
                  countInBars === bars
                    ? "bg-[#7C5CFC] text-white"
                    : "text-[#94A3B8] hover:text-[#F1F5F9]"
                }`}
              >
                {bars === 0 ? "Off" : `${bars}B`}
              </button>
            ))}
          </div>
        </div>
        <div>
          <label className="block text-[10px] font-medium text-[#94A3B8] mb-1">
            Click BPM
          </label>
          <input
            type="number"
            min={40}
            max={240}
            value={countInBpm}
            disabled={phase !== "idle"}
            onChange={(e) => setCountInBpm(Math.max(40, Math.min(240, Number(e.target.value) || 120)))}
            className="w-full bg-[#0B0D12] border border-[#1E2533] rounded px-2 py-1 text-xs font-mono text-[#F1F5F9] outline-none focus:border-[#00D4FF]"
          />
        </div>
      </div>

      {/* Record / Stop CTA */}
      <button
        type="button"
        onClick={handleRecordClick}
        disabled={uploading}
        className={`w-full py-2 px-3 rounded-md text-xs font-semibold flex items-center justify-center gap-2 transition-all ${
          phase === "recording"
            ? "bg-[#EF4444] hover:bg-[#DC2626] text-white shadow-[0_0_16px_rgba(239,68,68,0.4)]"
            : phase === "count_in"
              ? "bg-[#F59E0B] hover:bg-[#D97706] text-[#0B0D12]"
              : "bg-[#1C2230] hover:bg-[#252D40] border border-[#EF4444]/60 text-[#F1F5F9]"
        }`}
      >
        {phase === "recording" ? (
          <>
            <Square className="w-3.5 h-3.5 fill-current" />
            <span className="font-mono">
              Stop ({meter.elapsedSec.toFixed(1)}s)
            </span>
          </>
        ) : phase === "count_in" ? (
          <span className="font-mono font-bold">
            Count-In: Bar {countInTick?.bar ?? 1} • Beat {countInTick?.beat ?? 1} (Cancel)
          </span>
        ) : uploading ? (
          <span>Processing WAV...</span>
        ) : (
          <>
            <Mic className="w-3.5 h-3.5 text-[#EF4444]" />
            <span>Record Lossless WAV</span>
          </>
        )}
      </button>
    </div>
  );
};
