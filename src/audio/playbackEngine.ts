import * as Tone from "tone";
import { apiClient } from "../api/client";
import {
  filterActiveNotes,
  midiToNoteName,
  parseTimeSignature,
  type AudioAsset,
  type PlaybackSpeed,
  type ProjectData,
  type StemTrack,
} from "../types/noteforge";

export interface PlaybackEngineConfig {
  asset: AudioAsset | null;
  project: ProjectData | null;
  speed: PlaybackSpeed;
  audioMix: number;
  midiMix: number;
  metronomeEnabled: boolean;
  loopEnabled: boolean;
}

export class PlaybackEngine {
  private isPlaying = false;
  private currentTimeSec = 0;
  private lastTickPerfMs = 0;
  private rafId: number | null = null;

  private config: PlaybackEngineConfig = {
    asset: null,
    project: null,
    speed: 1.0,
    audioMix: 0.75,
    midiMix: 0.85,
    metronomeEnabled: false,
    loopEnabled: false,
  };

  private masterAudioEl: HTMLAudioElement | null = null;
  private masterAudioUrl: string | null = null;
  private stemAudioEls = new Map<string, { el: HTMLAudioElement; url: string }>();

  private stemSynths = new Map<string, Tone.PolySynth>();
  private drumKick: Tone.MembraneSynth | null = null;
  private drumSnare: Tone.NoiseSynth | null = null;
  private drumHat: Tone.MetalSynth | null = null;
  private metroSynth: Tone.Synth | null = null;
  private midiMasterGain: Tone.Gain | null = null;

  private scheduledEventIds: number[] = [];
  private metroRepeatId: number | null = null;

  private onTimeUpdate?: (timeSec: number) => void;
  private onEnded?: () => void;

  public setCallbacks(callbacks: {
    onTimeUpdate?: (timeSec: number) => void;
    onEnded?: () => void;
  }): void {
    this.onTimeUpdate = callbacks.onTimeUpdate;
    this.onEnded = callbacks.onEnded;
  }

  public getCurrentTimeSec(): number {
    return this.currentTimeSec;
  }

  public getIsPlaying(): boolean {
    return this.isPlaying;
  }

  private getTimelineDuration(): number {
    return this.config.project?.duration_sec ?? this.config.asset?.duration_sec ?? 0;
  }

  private getLoopBounds(): { start: number; end: number } {
    const duration = this.getTimelineDuration();
    const trimStart = this.config.project?.params.trim_start_sec ?? 0;
    const trimEnd = this.config.project?.params.trim_end_sec ?? duration;
    return {
      start: Math.max(0, trimStart),
      end: Math.max(Math.max(0, trimStart) + 0.1, Math.min(duration || 0.1, trimEnd ?? duration)),
    };
  }

  private ensureToneNodes(): void {
    if (!this.midiMasterGain) {
      this.midiMasterGain = new Tone.Gain(this.config.midiMix).toDestination();
    }
    if (!this.metroSynth) {
      this.metroSynth = new Tone.Synth({
        oscillator: { type: "triangle" },
        envelope: { attack: 0.002, decay: 0.05, sustain: 0, release: 0.02 },
      }).toDestination();
      this.metroSynth.volume.value = -6;
    }
    if (!this.drumKick) {
      this.drumKick = new Tone.MembraneSynth({
        pitchDecay: 0.04,
        octaves: 6,
        envelope: { attack: 0.001, decay: 0.25, sustain: 0, release: 0.05 },
      }).connect(this.midiMasterGain);
    }
    if (!this.drumSnare) {
      this.drumSnare = new Tone.NoiseSynth({
        noise: { type: "white" },
        envelope: { attack: 0.002, decay: 0.14, sustain: 0, release: 0.04 },
      }).connect(this.midiMasterGain);
    }
    if (!this.drumHat) {
      this.drumHat = new Tone.MetalSynth({
        envelope: { attack: 0.001, decay: 0.06, release: 0.02 },
        harmonicity: 5.1,
        modulationIndex: 32,
        resonance: 4000,
        octaves: 1.5,
      }).connect(this.midiMasterGain);
      this.drumHat.volume.value = -10;
    }
  }

  private getOrCreateStemSynth(stem: StemTrack): Tone.PolySynth {
    this.ensureToneNodes();
    const existing = this.stemSynths.get(stem.id);
    if (existing) return existing;

    const oscType =
      stem.id === "bass"
        ? "sawtooth"
        : stem.id === "lead" || stem.id === "vocals"
          ? "triangle"
          : "sine";

    const synth = new Tone.PolySynth(Tone.Synth, {
      oscillator: { type: oscType },
      envelope: {
        attack: 0.012,
        decay: 0.18,
        sustain: stem.id === "bass" ? 0.55 : 0.45,
        release: 0.18,
      },
    }).connect(this.midiMasterGain!);
    synth.maxPolyphony = 16;
    synth.volume.value = -6;
    this.stemSynths.set(stem.id, synth);
    return synth;
  }

  private isStemAudible(stem: StemTrack, allStems: StemTrack[]): boolean {
    const anySolo = allStems.some((s) => s.solo);
    if (anySolo) return stem.solo && !stem.muted;
    return !stem.muted;
  }

  private async syncAudioElementsSetup(): Promise<void> {
    const project = this.config.project;
    const asset = this.config.asset;

    const separatedStems = (project?.stems ?? []).filter((s) => Boolean(s.audio_url));
    if (separatedStems.length > 0) {
      // Disable master asset audio if per-stem audio exists
      if (this.masterAudioEl) {
        this.masterAudioEl.pause();
      }
      const activeIds = new Set(separatedStems.map((s) => s.id));
      for (const [id, entry] of this.stemAudioEls.entries()) {
        if (!activeIds.has(id)) {
          entry.el.pause();
          entry.el.src = "";
          this.stemAudioEls.delete(id);
        }
      }
      for (const stem of separatedStems) {
        const resolvedUrl = await apiClient.resolveBackendPath(stem.audio_url!);
        const existing = this.stemAudioEls.get(stem.id);
        if (!existing || existing.url !== resolvedUrl) {
          if (existing) {
            existing.el.pause();
          }
          const el = new Audio(resolvedUrl);
          el.preload = "auto";
          el.preservesPitch = true;
          this.stemAudioEls.set(stem.id, { el, url: resolvedUrl });
        }
      }
    } else {
      // Clear stem audios
      for (const entry of this.stemAudioEls.values()) {
        entry.el.pause();
        entry.el.src = "";
      }
      this.stemAudioEls.clear();

      if (asset?.audio_url) {
        const resolvedUrl = await apiClient.resolveBackendPath(asset.audio_url);
        if (!this.masterAudioEl || this.masterAudioUrl !== resolvedUrl) {
          if (this.masterAudioEl) {
            this.masterAudioEl.pause();
          }
          const el = new Audio(resolvedUrl);
          el.preload = "auto";
          el.preservesPitch = true;
          this.masterAudioEl = el;
          this.masterAudioUrl = resolvedUrl;
        }
      } else if (this.masterAudioEl) {
        this.masterAudioEl.pause();
        this.masterAudioEl = null;
        this.masterAudioUrl = null;
      }
    }

    this.applyAudioElementMixAndRate();
  }

  private applyAudioElementMixAndRate(): void {
    const { speed, audioMix, project } = this.config;
    const stems = project?.stems ?? [];

    if (this.stemAudioEls.size > 0 && stems.length > 0) {
      for (const stem of stems) {
        const entry = this.stemAudioEls.get(stem.id);
        if (!entry) continue;
        const audible = this.isStemAudible(stem, stems);
        entry.el.preservesPitch = true;
        entry.el.playbackRate = speed;
        entry.el.volume = audible ? Math.max(0, Math.min(1, audioMix * stem.gain)) : 0;
      }
    } else if (this.masterAudioEl) {
      this.masterAudioEl.preservesPitch = true;
      this.masterAudioEl.playbackRate = speed;
      this.masterAudioEl.volume = Math.max(0, Math.min(1, audioMix));
    }
  }

  private getActiveAudioElements(): HTMLAudioElement[] {
    if (this.stemAudioEls.size > 0) {
      return Array.from(this.stemAudioEls.values()).map((e) => e.el);
    }
    return this.masterAudioEl ? [this.masterAudioEl] : [];
  }

  private clearScheduledToneEvents(): void {
    for (const id of this.scheduledEventIds) {
      Tone.Transport.clear(id);
    }
    this.scheduledEventIds = [];
    if (this.metroRepeatId !== null) {
      Tone.Transport.clear(this.metroRepeatId);
      this.metroRepeatId = null;
    }
    for (const synth of this.stemSynths.values()) {
      synth.releaseAll();
    }
  }

  private scheduleToneNotes(): void {
    this.clearScheduledToneEvents();
    const project = this.config.project;
    if (!project) return;

    this.ensureToneNodes();
    const bpm = Math.max(40, Math.min(240, project.bpm || 120));
    const ppq = Tone.Transport.PPQ;
    Tone.Transport.bpm.value = bpm * this.config.speed;

    for (const stem of project.stems) {
      const activeNotes = filterActiveNotes(stem.notes, project.params);
      const synth = stem.is_drum ? null : this.getOrCreateStemSynth(stem);

      for (const note of activeNotes) {
        const beatPos = Math.max(0, (note.start_sec * bpm) / 60);
        const beatDur = Math.max(0.05, (note.duration_sec * bpm) / 60);
        const tickPos = Math.round(beatPos * ppq);
        const tickDur = Math.max(1, Math.round(beatDur * ppq));
        const velocity = Math.max(0.05, Math.min(1, (note.velocity / 127) * stem.gain));

        const evId = Tone.Transport.schedule((time) => {
          const currentProject = this.config.project;
          const currentStem = currentProject?.stems.find((s) => s.id === stem.id) ?? stem;
          if (currentProject && !this.isStemAudible(currentStem, currentProject.stems)) {
            return;
          }
          if (currentStem.is_drum) {
            if (note.midi <= 37) {
              this.drumKick?.triggerAttackRelease("C1", "8n", time, velocity);
            } else if (note.midi <= 40) {
              this.drumSnare?.triggerAttackRelease("16n", time, velocity * 0.8);
            } else {
              this.drumHat?.triggerAttackRelease("C6", "32n", time, velocity * 0.5);
            }
          } else if (synth) {
            const noteName = midiToNoteName(note.midi);
            const durSeconds = Math.max(0.03, (tickDur / ppq) * (60 / Tone.Transport.bpm.value));
            synth.triggerAttackRelease(noteName, durSeconds, time, velocity);
          }
        }, `${tickPos}i`);

        this.scheduledEventIds.push(evId);
      }
    }

    // Metronome click scheduled in musical beats starting at trim_start_sec
    const { numerator } = parseTimeSignature(project.time_signature);
    const trimStartBeat = ((project.params.trim_start_sec || 0) * bpm) / 60;
    const startTick = Math.round(trimStartBeat * ppq);
    let beatCounter = 0;

    this.metroRepeatId = Tone.Transport.scheduleRepeat(
      (time) => {
        if (!this.config.metronomeEnabled) {
          beatCounter++;
          return;
        }
        const isDownbeat = beatCounter % numerator === 0;
        this.metroSynth?.triggerAttackRelease(
          isDownbeat ? "C6" : "G5",
          0.035,
          time,
          isDownbeat ? 0.8 : 0.45
        );
        beatCounter++;
      },
      `${ppq}i`,
      `${startTick}i`
    );
  }

  public async updateConfig(next: Partial<PlaybackEngineConfig>): Promise<void> {
    const prevProject = this.config.project;
    const prevAsset = this.config.asset;
    const prevSpeed = this.config.speed;

    this.config = { ...this.config, ...next };

    if (this.midiMasterGain) {
      this.midiMasterGain.gain.value = Math.max(0, Math.min(1.2, this.config.midiMix));
    }

    if (next.asset !== undefined && next.asset?.audio_id !== prevAsset?.audio_id) {
      await this.syncAudioElementsSetup();
    } else if (next.project !== undefined && next.project !== prevProject) {
      await this.syncAudioElementsSetup();
      this.scheduleToneNotes();
    }

    if (next.speed !== undefined && next.speed !== prevSpeed) {
      if (this.config.project) {
        Tone.Transport.bpm.value = (this.config.project.bpm || 120) * this.config.speed;
      }
      this.applyAudioElementMixAndRate();
    }

    if (next.audioMix !== undefined || next.project !== undefined) {
      this.applyAudioElementMixAndRate();
    }
  }

  private setTransportToTimelineSec(sec: number): void {
    const clamped = Math.max(0, Math.min(this.getTimelineDuration() || sec, sec));
    this.currentTimeSec = clamped;

    const bpm = this.config.project?.bpm || 120;
    const beats = (clamped * bpm) / 60;
    const targetTicks = Math.round(beats * Tone.Transport.PPQ);
    Tone.Transport.ticks = targetTicks;

    for (const el of this.getActiveAudioElements()) {
      if (Math.abs(el.currentTime - clamped) > 0.025) {
        try {
          el.currentTime = clamped;
        } catch {
          // Ignore seek before metadata loaded
        }
      }
    }
  }

  public async play(): Promise<void> {
    if (this.isPlaying) return;
    await Tone.start();
    await this.syncAudioElementsSetup();

    const bounds = this.getLoopBounds();
    if (this.currentTimeSec >= bounds.end - 0.02 || this.currentTimeSec < bounds.start) {
      this.setTransportToTimelineSec(bounds.start);
    } else {
      this.setTransportToTimelineSec(this.currentTimeSec);
    }

    if (this.config.project) {
      if (this.scheduledEventIds.length === 0) {
        this.scheduleToneNotes();
      }
      Tone.Transport.bpm.value = (this.config.project.bpm || 120) * this.config.speed;
      Tone.Transport.start();
    }

    this.applyAudioElementMixAndRate();
    for (const el of this.getActiveAudioElements()) {
      try {
        el.currentTime = this.currentTimeSec;
        await el.play();
      } catch {
        // Ignore autoplay or empty stream issues
      }
    }

    this.isPlaying = true;
    this.lastTickPerfMs = performance.now();
    this.startLoop();
  }

  public pause(): void {
    if (!this.isPlaying) return;
    this.isPlaying = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    Tone.Transport.pause();
    for (const synth of this.stemSynths.values()) {
      synth.releaseAll();
    }
    for (const el of this.getActiveAudioElements()) {
      el.pause();
    }
  }

  public stop(): void {
    this.pause();
    Tone.Transport.stop();
    const startSec = this.config.project?.params.trim_start_sec ?? 0;
    this.setTransportToTimelineSec(startSec);
    this.onTimeUpdate?.(startSec);
  }

  public seek(sec: number): void {
    const wasPlaying = this.isPlaying;
    for (const synth of this.stemSynths.values()) {
      synth.releaseAll();
    }
    this.setTransportToTimelineSec(sec);
    this.onTimeUpdate?.(this.currentTimeSec);
    if (wasPlaying) {
      for (const el of this.getActiveAudioElements()) {
        if (el.paused) {
          void el.play().catch(() => {});
        }
      }
    }
  }

  private startLoop(): void {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);

    const step = () => {
      if (!this.isPlaying) return;

      const now = performance.now();
      const dtSec = Math.max(0, (now - this.lastTickPerfMs) / 1000);
      this.lastTickPerfMs = now;

      let nextTime = this.currentTimeSec;
      if (this.config.project && Tone.Transport.state === "started") {
        const bpm = this.config.project.bpm || 120;
        const beats = Tone.Transport.ticks / Tone.Transport.PPQ;
        nextTime = (beats * 60) / bpm;
      } else {
        const primaryEl = this.getActiveAudioElements()[0];
        if (primaryEl && !primaryEl.paused && !Number.isNaN(primaryEl.currentTime)) {
          nextTime = primaryEl.currentTime;
        } else {
          nextTime += dtSec * this.config.speed;
        }
      }

      const bounds = this.getLoopBounds();
      // Drift resync for active <audio> elements (> 45ms)
      for (const el of this.getActiveAudioElements()) {
        if (!el.paused && Math.abs(el.currentTime - nextTime) > 0.045) {
          try {
            el.currentTime = nextTime;
          } catch {
            // ignore
          }
        }
      }

      if (nextTime >= bounds.end) {
        if (this.config.loopEnabled) {
          this.setTransportToTimelineSec(bounds.start);
          this.onTimeUpdate?.(bounds.start);
        } else {
          this.stop();
          this.onEnded?.();
          return;
        }
      } else {
        this.currentTimeSec = nextTime;
        this.onTimeUpdate?.(nextTime);
      }

      this.rafId = requestAnimationFrame(step);
    };

    this.rafId = requestAnimationFrame(step);
  }

  public dispose(): void {
    this.stop();
    this.clearScheduledToneEvents();
    for (const synth of this.stemSynths.values()) {
      synth.dispose();
    }
    this.stemSynths.clear();
    this.drumKick?.dispose();
    this.drumSnare?.dispose();
    this.drumHat?.dispose();
    this.metroSynth?.dispose();
    this.midiMasterGain?.dispose();
    for (const entry of this.stemAudioEls.values()) {
      entry.el.src = "";
    }
    this.stemAudioEls.clear();
    if (this.masterAudioEl) {
      this.masterAudioEl.src = "";
      this.masterAudioEl = null;
    }
  }
}
