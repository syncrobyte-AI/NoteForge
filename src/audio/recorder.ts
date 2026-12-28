export interface AudioInputDevice {
  deviceId: string;
  label: string;
}

export interface RecorderMeterSnapshot {
  rmsDbfs: number;
  peakDbfs: number;
  peakHoldDbfs: number;
  clipping: boolean;
  waveformPeaks: number[];
  elapsedSec: number;
}

export type RecorderPhase = "idle" | "count_in" | "recording";

export interface CountInTick {
  bar: number;
  beat: number;
  totalBeats: number;
  currentBeatIndex: number;
}

export function encodeFloat32ToWavBlob(samples: Float32Array, sampleRate: number): Blob {
  const numChannels = 1;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataByteLength = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataByteLength, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // 16-bit
  writeString(36, "data");
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: "audio/wav" });
}

export async function listAudioInputDevices(): Promise<AudioInputDevice[]> {
  if (!navigator.mediaDevices?.enumerateDevices) {
    return [];
  }
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter((d) => d.kind === "audioinput")
    .map((d, idx) => ({
      deviceId: d.deviceId,
      label: d.label || `Audio Input ${idx + 1}`,
    }));
}

export class StudioRecorder {
  private audioCtx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  private silentGain: GainNode | null = null;

  private chunks: Float32Array[] = [];
  private totalSamples = 0;
  private isCapturing = false;
  private isMonitoring = false;
  private phase: RecorderPhase = "idle";
  private countInCancelled = false;

  private peakHoldDbfs = -60;
  private peakHoldUntil = 0;
  private clipUntil = 0;
  private waveformHistory: number[] = new Array(160).fill(0);
  private recordStartMs = 0;

  private onMeter?: (snap: RecorderMeterSnapshot) => void;
  private onPhaseChange?: (phase: RecorderPhase) => void;
  private onCountInTick?: (tick: CountInTick) => void;

  public setCallbacks(callbacks: {
    onMeter?: (snap: RecorderMeterSnapshot) => void;
    onPhaseChange?: (phase: RecorderPhase) => void;
    onCountInTick?: (tick: CountInTick) => void;
  }): void {
    this.onMeter = callbacks.onMeter;
    this.onPhaseChange = callbacks.onPhaseChange;
    this.onCountInTick = callbacks.onCountInTick;
  }

  public getPhase(): RecorderPhase {
    return this.phase;
  }

  private setPhase(phase: RecorderPhase): void {
    this.phase = phase;
    this.onPhaseChange?.(phase);
  }

  public async startMonitor(deviceId?: string): Promise<void> {
    await this.stopMonitor();

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Microphone capture is not supported in this environment.");
    }

    const constraints: MediaStreamConstraints = {
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
      video: false,
    };

    this.stream = await navigator.mediaDevices.getUserMedia(constraints);
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.audioCtx = new AudioCtx();
    if (this.audioCtx.state === "suspended") {
      await this.audioCtx.resume();
    }

    this.sourceNode = this.audioCtx.createMediaStreamSource(this.stream);
    this.processorNode = this.audioCtx.createScriptProcessor(2048, 1, 1);
    this.silentGain = this.audioCtx.createGain();
    this.silentGain.gain.value = 0;

    this.processorNode.onaudioprocess = (ev) => {
      const input = ev.inputBuffer.getChannelData(0);
      let sumSq = 0;
      let peak = 0;
      for (let i = 0; i < input.length; i++) {
        const v = Math.abs(input[i]);
        if (v > peak) peak = v;
        sumSq += input[i] * input[i];
      }
      const rms = Math.sqrt(sumSq / Math.max(1, input.length));
      const rmsDbfs = rms > 1e-6 ? Math.max(-60, 20 * Math.log10(rms)) : -60;
      const peakDbfs = peak > 1e-6 ? Math.max(-60, 20 * Math.log10(peak)) : -60;

      const now = performance.now();
      if (peakDbfs >= this.peakHoldDbfs || now > this.peakHoldUntil) {
        this.peakHoldDbfs = peakDbfs;
        this.peakHoldUntil = now + 1500;
      } else {
        this.peakHoldDbfs = Math.max(-60, this.peakHoldDbfs - 0.35);
      }

      if (peakDbfs >= -0.5) {
        this.clipUntil = now + 1200;
      }

      this.waveformHistory.push(Math.min(1, peak));
      if (this.waveformHistory.length > 160) {
        this.waveformHistory.shift();
      }

      if (this.isCapturing) {
        const copy = new Float32Array(input.length);
        copy.set(input);
        this.chunks.push(copy);
        this.totalSamples += copy.length;
      }

      this.onMeter?.({
        rmsDbfs,
        peakDbfs,
        peakHoldDbfs: this.peakHoldDbfs,
        clipping: now < this.clipUntil,
        waveformPeaks: [...this.waveformHistory],
        elapsedSec: this.isCapturing ? (now - this.recordStartMs) / 1000 : 0,
      });
    };

    this.sourceNode.connect(this.processorNode);
    this.processorNode.connect(this.silentGain);
    this.silentGain.connect(this.audioCtx.destination);
    this.isMonitoring = true;
  }

  public async stopMonitor(): Promise<void> {
    this.isCapturing = false;
    this.isMonitoring = false;
    this.countInCancelled = true;
    this.setPhase("idle");

    if (this.processorNode) {
      this.processorNode.onaudioprocess = null;
      this.processorNode.disconnect();
      this.processorNode = null;
    }
    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }
    if (this.silentGain) {
      this.silentGain.disconnect();
      this.silentGain = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.audioCtx) {
      try {
        await this.audioCtx.close();
      } catch {
        // ignore close errors
      }
      this.audioCtx = null;
    }
  }

  private playClick(accent: boolean): void {
    if (!this.audioCtx) return;
    const now = this.audioCtx.currentTime;
    const osc = this.audioCtx.createOscillator();
    const gain = this.audioCtx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(accent ? 1200 : 820, now);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(accent ? 0.35 : 0.22, now + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.06);
    osc.connect(gain);
    gain.connect(this.audioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.065);
  }

  public async startRecording(opts: {
    deviceId?: string;
    countInBars: 0 | 1 | 2;
    bpm: number;
    beatsPerBar: number;
  }): Promise<void> {
    if (!this.isMonitoring) {
      await this.startMonitor(opts.deviceId);
    }
    if (this.audioCtx && this.audioCtx.state === "suspended") {
      await this.audioCtx.resume();
    }

    this.chunks = [];
    this.totalSamples = 0;
    this.countInCancelled = false;

    if (opts.countInBars > 0) {
      this.setPhase("count_in");
      const totalBeats = opts.countInBars * Math.max(1, opts.beatsPerBar);
      const beatMs = (60 / Math.max(40, Math.min(240, opts.bpm))) * 1000;
      for (let i = 0; i < totalBeats; i++) {
        if (this.countInCancelled) {
          this.setPhase("idle");
          return;
        }
        const bar = Math.floor(i / opts.beatsPerBar) + 1;
        const beat = (i % opts.beatsPerBar) + 1;
        this.playClick(beat === 1);
        this.onCountInTick?.({
          bar,
          beat,
          totalBeats,
          currentBeatIndex: i + 1,
        });
        await new Promise((resolve) => setTimeout(resolve, beatMs));
      }
      if (this.countInCancelled) {
        this.setPhase("idle");
        return;
      }
    }

    this.chunks = [];
    this.totalSamples = 0;
    this.recordStartMs = performance.now();
    this.isCapturing = true;
    this.setPhase("recording");
  }

  public cancelCountIn(): void {
    this.countInCancelled = true;
    this.isCapturing = false;
    this.setPhase("idle");
  }

  public stopRecording(): { blob: Blob; durationSec: number } | null {
    if (!this.isCapturing) {
      this.countInCancelled = true;
      this.setPhase("idle");
      return null;
    }
    this.isCapturing = false;
    this.setPhase("idle");

    const sampleRate = this.audioCtx?.sampleRate ?? 44100;
    const merged = new Float32Array(this.totalSamples);
    let offset = 0;
    for (const chunk of this.chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    this.chunks = [];
    this.totalSamples = 0;

    const blob = encodeFloat32ToWavBlob(merged, sampleRate);
    return {
      blob,
      durationSec: merged.length / sampleRate,
    };
  }
}
