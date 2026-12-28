import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { apiClient } from "../api/client";
import type {
  AudioAsset,
  DemoPreset,
  EngineStatus,
  InputTab,
  NoteEvent,
  PlaybackSpeed,
  ProgressEvent,
  ProjectData,
  SpectrogramData,
  StemTrack,
  TranscriptionMode,
  TranscriptionParams,
  ViewMode,
} from "../types/noteforge";

const MAX_HISTORY = 80;

export const DEFAULT_PARAMS: TranscriptionParams = {
  mode: "polyphonic",
  trim_start_sec: 0,
  trim_end_sec: null,
  bpm_override: null,
  time_signature_override: null,
  key_override: null,
  quantize_grid: "1/16",
  min_note_duration_ms: 60,
  pitch_min_midi: 21,
  pitch_max_midi: 108,
  confidence_threshold: 0.35,
  include_lyric_placeholders: false,
};

export function createDefaultParamsForMode(mode: TranscriptionMode): Partial<TranscriptionParams> {
  switch (mode) {
    case "monophonic":
      return { pitch_min_midi: 48, pitch_max_midi: 96, include_lyric_placeholders: true };
    case "bassline":
      return { pitch_min_midi: 28, pitch_max_midi: 67, include_lyric_placeholders: false };
    case "polyphonic":
    case "full_mix":
    default:
      return { pitch_min_midi: 21, pitch_max_midi: 108, include_lyric_placeholders: false };
  }
}

export interface TranscribeProgressState {
  jobId: string;
  stage: ProgressEvent["stage"];
  message: string;
  progress: number;
}

export interface PlaybackUiState {
  isPlaying: boolean;
  currentTimeSec: number;
  loopEnabled: boolean;
  speed: PlaybackSpeed;
  audioMix: number;
  midiMix: number;
  metronomeEnabled: boolean;
}

interface ProjectStoreValue {
  engineStatus: EngineStatus | null;
  backendConnected: boolean;
  asset: AudioAsset | null;
  project: ProjectData | null;
  params: TranscriptionParams;
  projectName: string;
  activeInputTab: InputTab;
  viewMode: ViewMode;
  showSpectrogram: boolean;
  spectrogram: SpectrogramData | null;
  spectrogramLoading: boolean;
  selectedNoteIds: string[];
  activeStemId: string | null;
  sidebarCollapsed: boolean;
  transcribeJob: TranscribeProgressState | null;
  errorBanner: string | null;
  statusToast: string | null;
  playback: PlaybackUiState;
  canUndo: boolean;
  canRedo: boolean;

  setActiveInputTab: (tab: InputTab) => void;
  setViewMode: (mode: ViewMode) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setProjectName: (name: string) => void;
  setSelectedNoteIds: (ids: string[]) => void;
  setActiveStemId: (stemId: string | null) => void;
  clearError: () => void;
  showToast: (msg: string) => void;
  setError: (msg: string) => void;

  refreshEngineStatus: () => Promise<void>;
  setLoadedAsset: (asset: AudioAsset, suggestedMode?: TranscriptionMode, suggestedName?: string) => void;
  loadDemoAudio: (preset: DemoPreset) => Promise<void>;
  autoTrimSilence: () => Promise<void>;
  resetTrim: () => void;
  toggleSpectrogram: () => Promise<void>;

  updateParams: (patch: Partial<TranscriptionParams>, opts?: { reapplyQuantize?: boolean }) => void;
  setMode: (mode: TranscriptionMode) => void;
  startTranscription: () => Promise<void>;
  cancelTranscription: () => Promise<void>;

  newProject: () => void;
  loadHydratedProject: (loaded: ProjectData) => void;

  addNote: (note: Omit<NoteEvent, "id" | "unquantized_start_sec" | "unquantized_duration_sec" | "manually_edited">) => void;
  updateNote: (
    noteId: string,
    patch: Partial<Pick<NoteEvent, "midi" | "start_sec" | "duration_sec" | "velocity" | "lyric">>,
    commitHistory?: boolean
  ) => void;
  commitProjectSnapshot: (snapshotBeforeEdit: ProjectData) => void;
  deleteNotes: (noteIds: string[]) => void;

  toggleStemMute: (stemId: string) => void;
  toggleStemSolo: (stemId: string) => void;
  setStemGain: (stemId: string, gain: number) => void;

  undo: () => void;
  redo: () => void;

  setPlayback: (patch: Partial<PlaybackUiState>) => void;
  registerScoreSvgGetter: (getter: () => string[]) => void;
  getScoreSvgPages: () => string[];
}

const ProjectStoreContext = createContext<ProjectStoreValue | null>(null);

function cloneProject(proj: ProjectData): ProjectData {
  return JSON.parse(JSON.stringify(proj)) as ProjectData;
}

function makeNoteId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `note_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

export const ProjectStoreProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [engineStatus, setEngineStatus] = useState<EngineStatus | null>(null);
  const [backendConnected, setBackendConnected] = useState(false);
  const [asset, setAsset] = useState<AudioAsset | null>(null);
  const [project, setProject] = useState<ProjectData | null>(null);
  const [params, setParams] = useState<TranscriptionParams>(DEFAULT_PARAMS);
  const [projectName, setProjectNameState] = useState("Untitled Session");
  const [activeInputTab, setActiveInputTab] = useState<InputTab>("demo");
  const [viewMode, setViewMode] = useState<ViewMode>("dual_split");
  const [showSpectrogram, setShowSpectrogram] = useState(false);
  const [spectrogram, setSpectrogram] = useState<SpectrogramData | null>(null);
  const [spectrogramLoading, setSpectrogramLoading] = useState(false);
  const [selectedNoteIds, setSelectedNoteIdsState] = useState<string[]>([]);
  const [activeStemId, setActiveStemId] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [transcribeJob, setTranscribeJob] = useState<TranscribeProgressState | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [statusToast, setStatusToast] = useState<string | null>(null);

  const [past, setPast] = useState<ProjectData[]>([]);
  const [future, setFuture] = useState<ProjectData[]>([]);

  const [playback, setPlaybackState] = useState<PlaybackUiState>({
    isPlaying: false,
    currentTimeSec: 0,
    loopEnabled: false,
    speed: 1.0,
    audioMix: 0.75,
    midiMix: 0.85,
    metronomeEnabled: false,
  });

  // Synchronized ref mirrors so state updates & side effects never execute inside React updaters
  const assetRef = useRef<AudioAsset | null>(null);
  const projectRef = useRef<ProjectData | null>(null);
  const paramsRef = useRef<TranscriptionParams>(DEFAULT_PARAMS);
  const projectNameRef = useRef<string>("Untitled Session");
  const pastRef = useRef<ProjectData[]>([]);
  const futureRef = useRef<ProjectData[]>([]);
  const selectedNoteIdsRef = useRef<string[]>([]);

  const unsubscribeRef = useRef<(() => void) | null>(null);
  const renderTimerRef = useRef<number | null>(null);
  const renderSeqRef = useRef(0);
  const scoreSvgGetterRef = useRef<() => string[]>(() => []);
  const toastTimerRef = useRef<number | null>(null);

  const commitAsset = useCallback((next: AudioAsset | null) => {
    assetRef.current = next;
    setAsset(next);
  }, []);

  const commitProject = useCallback((next: ProjectData | null) => {
    projectRef.current = next;
    setProject(next);
  }, []);

  const commitParams = useCallback((next: TranscriptionParams) => {
    paramsRef.current = next;
    setParams(next);
  }, []);

  const commitProjectName = useCallback((next: string) => {
    projectNameRef.current = next;
    setProjectNameState(next);
  }, []);

  const commitPast = useCallback((next: ProjectData[]) => {
    pastRef.current = next;
    setPast(next);
  }, []);

  const commitFuture = useCallback((next: ProjectData[]) => {
    futureRef.current = next;
    setFuture(next);
  }, []);

  const setSelectedNoteIds = useCallback((ids: string[]) => {
    selectedNoteIdsRef.current = ids;
    setSelectedNoteIdsState(ids);
  }, []);

  const showToast = useCallback((msg: string) => {
    setStatusToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setStatusToast(null);
    }, 3200);
  }, []);

  const clearError = useCallback(() => setErrorBanner(null), []);
  const setError = useCallback((msg: string) => setErrorBanner(msg), []);

  const refreshEngineStatus = useCallback(async () => {
    try {
      const status = await apiClient.getEngineStatus();
      setEngineStatus(status);
      setBackendConnected(true);
    } catch {
      setBackendConnected(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const poll = async () => {
      if (!active) return;
      await refreshEngineStatus();
    };
    void poll();
    const timer = window.setInterval(() => {
      void poll();
    }, 6000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [refreshEngineStatus]);

  useEffect(() => {
    return () => {
      if (unsubscribeRef.current) unsubscribeRef.current();
      if (renderTimerRef.current !== null) window.clearTimeout(renderTimerRef.current);
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const scheduleMusicXmlRender = useCallback(
    (targetProject: ProjectData, reapplyQuantize = false) => {
      if (renderTimerRef.current !== null) {
        window.clearTimeout(renderTimerRef.current);
      }
      const seq = ++renderSeqRef.current;
      renderTimerRef.current = window.setTimeout(async () => {
        try {
          const res = await apiClient.renderMusicXml(targetProject, reapplyQuantize);
          if (seq !== renderSeqRef.current) return;
          const curr = projectRef.current;
          if (!curr) {
            commitProject(res.project);
            return;
          }
          if (reapplyQuantize) {
            commitProject({
              ...res.project,
              stems: res.project.stems.map((updatedStem) => {
                const currentStem = curr.stems.find((s) => s.id === updatedStem.id);
                if (!currentStem) return updatedStem;
                return {
                  ...updatedStem,
                  muted: currentStem.muted,
                  solo: currentStem.solo,
                  gain: currentStem.gain,
                };
              }),
            });
          } else {
            commitProject({
              ...curr,
              musicxml: res.musicxml,
            });
          }
        } catch (err) {
          setErrorBanner(err instanceof Error ? err.message : "Failed to update MusicXML preview");
        }
      }, 250);
    },
    [commitProject]
  );

  const pushHistory = useCallback(
    (snapshot: ProjectData) => {
      const next = [...pastRef.current, cloneProject(snapshot)];
      commitPast(next.length > MAX_HISTORY ? next.slice(next.length - MAX_HISTORY) : next);
      commitFuture([]);
    },
    [commitPast, commitFuture]
  );

  const setProjectName = useCallback(
    (name: string) => {
      commitProjectName(name);
      if (projectRef.current) {
        commitProject({ ...projectRef.current, project_name: name });
      }
    },
    [commitProjectName, commitProject]
  );

  const setLoadedAsset = useCallback(
    (newAsset: AudioAsset, suggestedMode?: TranscriptionMode, suggestedName?: string) => {
      commitAsset(newAsset);
      commitProject(null);
      commitPast([]);
      commitFuture([]);
      setSelectedNoteIds([]);
      setSpectrogram(null);
      setErrorBanner(null);

      const cleanBaseName =
        suggestedName ||
        newAsset.filename.replace(/\.[^.]+$/, "") ||
        "Untitled Session";
      commitProjectName(cleanBaseName);

      const prevParams = paramsRef.current;
      const mode = suggestedMode ?? prevParams.mode;
      const modeDefaults = suggestedMode ? createDefaultParamsForMode(suggestedMode) : {};
      commitParams({
        ...prevParams,
        ...modeDefaults,
        mode,
        trim_start_sec: 0,
        trim_end_sec: newAsset.duration_sec,
        bpm_override: null,
        time_signature_override: null,
        key_override: null,
      });

      setPlaybackState((prev) => ({
        ...prev,
        isPlaying: false,
        currentTimeSec: 0,
      }));
    },
    [commitAsset, commitProject, commitPast, commitFuture, setSelectedNoteIds, commitProjectName, commitParams]
  );

  const loadDemoAudio = useCallback(
    async (preset: DemoPreset) => {
      try {
        setErrorBanner(null);
        const res = await apiClient.generateDemoAudio(preset);
        const demoLabel =
          res.metadata.label ??
          `Demo ${preset.charAt(0).toUpperCase()}${preset.slice(1)} (${res.metadata.key}, ${Math.round(res.metadata.bpm)} BPM)`;
        setLoadedAsset(res.asset, res.metadata.recommended_mode, demoLabel);
        showToast(`Loaded demo: ${demoLabel}`);
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : "Failed to generate demo audio");
      }
    },
    [setLoadedAsset, showToast]
  );

  const autoTrimSilence = useCallback(async () => {
    const currAsset = assetRef.current;
    if (!currAsset) return;
    try {
      const res = await apiClient.autoTrimAudio(currAsset.audio_id);
      const nextParams: TranscriptionParams = {
        ...paramsRef.current,
        trim_start_sec: res.trim_start_sec,
        trim_end_sec: res.trim_end_sec,
      };
      commitParams(nextParams);

      const currProj = projectRef.current;
      if (currProj) {
        const nextProj: ProjectData = {
          ...currProj,
          params: {
            ...currProj.params,
            trim_start_sec: res.trim_start_sec,
            trim_end_sec: res.trim_end_sec,
          },
        };
        commitProject(nextProj);
        scheduleMusicXmlRender(nextProj, false);
      }

      showToast(
        `Trimmed to ${res.trim_start_sec.toFixed(2)}s – ${res.trim_end_sec.toFixed(2)}s`
      );
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : "Auto-trim failed");
    }
  }, [commitParams, commitProject, scheduleMusicXmlRender, showToast]);

  const resetTrim = useCallback(() => {
    const currAsset = assetRef.current;
    if (!currAsset) return;
    const nextParams: TranscriptionParams = {
      ...paramsRef.current,
      trim_start_sec: 0,
      trim_end_sec: currAsset.duration_sec,
    };
    commitParams(nextParams);

    const currProj = projectRef.current;
    if (currProj) {
      const nextProj: ProjectData = {
        ...currProj,
        params: {
          ...currProj.params,
          trim_start_sec: 0,
          trim_end_sec: currAsset.duration_sec,
        },
      };
      commitProject(nextProj);
      scheduleMusicXmlRender(nextProj, false);
    }
  }, [commitParams, commitProject, scheduleMusicXmlRender]);

  const toggleSpectrogram = useCallback(async () => {
    const nextShow = !showSpectrogram;
    setShowSpectrogram(nextShow);
    const currAsset = assetRef.current;
    if (nextShow && currAsset && !spectrogram && !spectrogramLoading) {
      setSpectrogramLoading(true);
      try {
        const data = await apiClient.getSpectrogram(
          currAsset.audio_id,
          0,
          currAsset.duration_sec,
          600,
          96
        );
        setSpectrogram(data);
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : "Failed to compute spectrogram");
      } finally {
        setSpectrogramLoading(false);
      }
    }
  }, [showSpectrogram, spectrogram, spectrogramLoading]);

  const updateParams = useCallback(
    (patch: Partial<TranscriptionParams>, opts?: { reapplyQuantize?: boolean }) => {
      const nextParams: TranscriptionParams = { ...paramsRef.current, ...patch };
      commitParams(nextParams);

      const currProj = projectRef.current;
      if (currProj) {
        const nextProj: ProjectData = {
          ...currProj,
          bpm:
            patch.bpm_override !== undefined
              ? patch.bpm_override ?? currProj.detected_bpm
              : currProj.bpm,
          time_signature:
            patch.time_signature_override !== undefined
              ? patch.time_signature_override ?? currProj.detected_time_signature
              : currProj.time_signature,
          key:
            patch.key_override !== undefined
              ? patch.key_override ?? currProj.detected_key
              : currProj.key,
          params: nextParams,
        };
        const shouldRequantize =
          opts?.reapplyQuantize ??
          (patch.quantize_grid !== undefined || patch.bpm_override !== undefined);
        commitProject(nextProj);
        scheduleMusicXmlRender(nextProj, shouldRequantize);
      }
    },
    [commitParams, commitProject, scheduleMusicXmlRender]
  );

  const setMode = useCallback(
    (mode: TranscriptionMode) => {
      const defaults = createDefaultParamsForMode(mode);
      commitParams({ ...paramsRef.current, ...defaults, mode });
    },
    [commitParams]
  );

  const startTranscription = useCallback(async () => {
    const currAsset = assetRef.current;
    if (!currAsset) {
      setErrorBanner("Load, record, or generate demo audio before transcribing.");
      return;
    }
    if (unsubscribeRef.current) {
      unsubscribeRef.current();
      unsubscribeRef.current = null;
    }
    setErrorBanner(null);

    try {
      const currParams = paramsRef.current;
      const effectiveParams: TranscriptionParams = {
        ...currParams,
        trim_start_sec: Math.max(
          0,
          Math.min(currParams.trim_start_sec, currAsset.duration_sec - 0.05)
        ),
        trim_end_sec:
          currParams.trim_end_sec !== null
            ? Math.min(
                currAsset.duration_sec,
                Math.max(currParams.trim_end_sec, currParams.trim_start_sec + 0.05)
              )
            : currAsset.duration_sec,
      };
      const { job_id } = await apiClient.startTranscription(
        currAsset.audio_id,
        effectiveParams,
        projectNameRef.current
      );
      setTranscribeJob({
        jobId: job_id,
        stage: "decoding",
        message: "Decoding audio...",
        progress: 0.05,
      });

      unsubscribeRef.current = apiClient.subscribeTranscriptionProgress(
        job_id,
        (ev) => {
          setTranscribeJob({
            jobId: ev.job_id,
            stage: ev.stage,
            message: ev.message,
            progress: ev.progress,
          });
          if (ev.stage === "completed" && ev.project) {
            commitProject(ev.project);
            commitParams(ev.project.params);
            commitProjectName(ev.project.project_name);
            commitPast([]);
            commitFuture([]);
            setSelectedNoteIds([]);
            setActiveStemId(ev.project.stems[0]?.id ?? null);
            setTranscribeJob(null);
            showToast(
              `Transcribed ${ev.project.stems.reduce((acc, s) => acc + s.notes.length, 0)} notes (${ev.project.bpm.toFixed(0)} BPM, ${ev.project.key})`
            );
          } else if (ev.stage === "failed") {
            setTranscribeJob(null);
            setErrorBanner(ev.error || ev.message || "Transcription failed");
          } else if (ev.stage === "cancelled") {
            setTranscribeJob(null);
            showToast("Transcription cancelled");
          }
        },
        (err) => {
          setTranscribeJob(null);
          setErrorBanner(err.message);
        }
      );
    } catch (err) {
      setTranscribeJob(null);
      setErrorBanner(err instanceof Error ? err.message : "Failed to start transcription");
    }
  }, [commitProject, commitParams, commitProjectName, commitPast, commitFuture, setSelectedNoteIds, showToast]);

  const cancelTranscription = useCallback(async () => {
    if (!transcribeJob) return;
    try {
      await apiClient.cancelTranscription(transcribeJob.jobId);
    } catch {
      // Ignore cancel errors if job already completed
    }
  }, [transcribeJob]);

  const newProject = useCallback(() => {
    if (unsubscribeRef.current) {
      unsubscribeRef.current();
      unsubscribeRef.current = null;
    }
    commitAsset(null);
    commitProject(null);
    commitParams(DEFAULT_PARAMS);
    commitProjectName("Untitled Session");
    commitPast([]);
    commitFuture([]);
    setSelectedNoteIds([]);
    setActiveStemId(null);
    setSpectrogram(null);
    setShowSpectrogram(false);
    setTranscribeJob(null);
    setErrorBanner(null);
    setPlaybackState((prev) => ({ ...prev, isPlaying: false, currentTimeSec: 0 }));
  }, [commitAsset, commitProject, commitParams, commitProjectName, commitPast, commitFuture, setSelectedNoteIds]);

  const loadHydratedProject = useCallback(
    (loaded: ProjectData) => {
      commitProject(loaded);
      commitParams(loaded.params);
      commitProjectName(loaded.project_name);
      commitPast([]);
      commitFuture([]);
      setSelectedNoteIds([]);
      setActiveStemId(loaded.stems[0]?.id ?? null);
      setSpectrogram(null);
      setErrorBanner(null);

      if (loaded.audio_id) {
        commitAsset({
          audio_id: loaded.audio_id,
          filename: loaded.source_filename ?? `${loaded.project_name}.wav`,
          source_path: loaded.source_path ?? null,
          sample_rate: loaded.sample_rate || 44100,
          channels: 1,
          duration_sec: loaded.duration_sec,
          waveform_peaks: new Array(600).fill(0.25),
          audio_url: `/api/audio/${loaded.audio_id}/stream`,
        });
      } else {
        commitAsset(null);
      }
      setPlaybackState((prev) => ({
        ...prev,
        isPlaying: false,
        currentTimeSec: loaded.params.trim_start_sec || 0,
      }));
      showToast(`Opened project "${loaded.project_name}"`);
    },
    [commitProject, commitParams, commitProjectName, commitPast, commitFuture, setSelectedNoteIds, commitAsset, showToast]
  );

  const commitProjectSnapshot = useCallback(
    (snapshotBeforeEdit: ProjectData) => {
      pushHistory(snapshotBeforeEdit);
    },
    [pushHistory]
  );

  const addNote = useCallback(
    (
      partial: Omit<
        NoteEvent,
        "id" | "unquantized_start_sec" | "unquantized_duration_sec" | "manually_edited"
      >
    ) => {
      const curr = projectRef.current;
      if (!curr) return;
      pushHistory(curr);
      const newNote: NoteEvent = {
        ...partial,
        id: makeNoteId(),
        unquantized_start_sec: partial.start_sec,
        unquantized_duration_sec: partial.duration_sec,
        manually_edited: true,
      };
      const targetStemId = partial.stem_id || curr.stems[0]?.id;
      const nextStems: StemTrack[] = curr.stems.map((stem) =>
        stem.id === targetStemId
          ? {
              ...stem,
              notes: [...stem.notes, newNote].sort((a, b) => a.start_sec - b.start_sec),
            }
          : stem
      );
      const nextProj: ProjectData = { ...curr, stems: nextStems };
      commitProject(nextProj);
      setSelectedNoteIds([newNote.id]);
      scheduleMusicXmlRender(nextProj, false);
    },
    [pushHistory, commitProject, setSelectedNoteIds, scheduleMusicXmlRender]
  );

  const updateNote = useCallback(
    (
      noteId: string,
      patch: Partial<Pick<NoteEvent, "midi" | "start_sec" | "duration_sec" | "velocity" | "lyric">>,
      commitHistory = true
    ) => {
      const curr = projectRef.current;
      if (!curr) return;
      if (commitHistory) {
        pushHistory(curr);
      }
      const nextStems = curr.stems.map((stem) => ({
        ...stem,
        notes: stem.notes.map((n) => {
          if (n.id !== noteId) return n;
          const nextStart =
            patch.start_sec !== undefined ? Math.max(0, patch.start_sec) : n.start_sec;
          const nextDur =
            patch.duration_sec !== undefined ? Math.max(0.03, patch.duration_sec) : n.duration_sec;
          return {
            ...n,
            ...patch,
            start_sec: nextStart,
            duration_sec: nextDur,
            unquantized_start_sec:
              patch.start_sec !== undefined ? nextStart : n.unquantized_start_sec,
            unquantized_duration_sec:
              patch.duration_sec !== undefined ? nextDur : n.unquantized_duration_sec,
            manually_edited: true,
          };
        }),
      }));
      const nextProj: ProjectData = { ...curr, stems: nextStems };
      commitProject(nextProj);
      scheduleMusicXmlRender(nextProj, false);
    },
    [pushHistory, commitProject, scheduleMusicXmlRender]
  );

  const deleteNotes = useCallback(
    (noteIds: string[]) => {
      const curr = projectRef.current;
      if (!curr || noteIds.length === 0) return;
      const toRemove = new Set(noteIds);
      pushHistory(curr);
      const nextStems = curr.stems.map((stem) => ({
        ...stem,
        notes: stem.notes.filter((n) => !toRemove.has(n.id)),
      }));
      const nextProj: ProjectData = { ...curr, stems: nextStems };
      commitProject(nextProj);
      setSelectedNoteIds(selectedNoteIdsRef.current.filter((id) => !toRemove.has(id)));
      scheduleMusicXmlRender(nextProj, false);
    },
    [pushHistory, commitProject, setSelectedNoteIds, scheduleMusicXmlRender]
  );

  const toggleStemMute = useCallback(
    (stemId: string) => {
      const curr = projectRef.current;
      if (!curr) return;
      const nextProj: ProjectData = {
        ...curr,
        stems: curr.stems.map((s) => (s.id === stemId ? { ...s, muted: !s.muted } : s)),
      };
      commitProject(nextProj);
      scheduleMusicXmlRender(nextProj, false);
    },
    [commitProject, scheduleMusicXmlRender]
  );

  const toggleStemSolo = useCallback(
    (stemId: string) => {
      const curr = projectRef.current;
      if (!curr) return;
      commitProject({
        ...curr,
        stems: curr.stems.map((s) => (s.id === stemId ? { ...s, solo: !s.solo } : s)),
      });
    },
    [commitProject]
  );

  const setStemGain = useCallback(
    (stemId: string, gain: number) => {
      const curr = projectRef.current;
      if (!curr) return;
      commitProject({
        ...curr,
        stems: curr.stems.map((s) => (s.id === stemId ? { ...s, gain } : s)),
      });
    },
    [commitProject]
  );

  const undo = useCallback(() => {
    const prevPast = pastRef.current;
    if (prevPast.length === 0) return;
    const target = prevPast[prevPast.length - 1];
    const curr = projectRef.current;

    commitPast(prevPast.slice(0, -1));
    if (curr) {
      commitFuture([cloneProject(curr), ...futureRef.current].slice(0, MAX_HISTORY));
    }
    commitProject(target);
    commitParams(target.params);
    scheduleMusicXmlRender(target, false);
  }, [commitPast, commitFuture, commitProject, commitParams, scheduleMusicXmlRender]);

  const redo = useCallback(() => {
    const prevFuture = futureRef.current;
    if (prevFuture.length === 0) return;
    const [target, ...rest] = prevFuture;
    const curr = projectRef.current;

    commitFuture(rest);
    if (curr) {
      commitPast([...pastRef.current, cloneProject(curr)].slice(-MAX_HISTORY));
    }
    commitProject(target);
    commitParams(target.params);
    scheduleMusicXmlRender(target, false);
  }, [commitFuture, commitPast, commitProject, commitParams, scheduleMusicXmlRender]);

  const setPlayback = useCallback((patch: Partial<PlaybackUiState>) => {
    setPlaybackState((prev) => ({ ...prev, ...patch }));
  }, []);

  const registerScoreSvgGetter = useCallback((getter: () => string[]) => {
    scoreSvgGetterRef.current = getter;
  }, []);

  const getScoreSvgPages = useCallback(() => {
    return scoreSvgGetterRef.current();
  }, []);

  const value: ProjectStoreValue = {
    engineStatus,
    backendConnected,
    asset,
    project,
    params,
    projectName,
    activeInputTab,
    viewMode,
    showSpectrogram,
    spectrogram,
    spectrogramLoading,
    selectedNoteIds,
    activeStemId,
    sidebarCollapsed,
    transcribeJob,
    errorBanner,
    statusToast,
    playback,
    canUndo: past.length > 0,
    canRedo: future.length > 0,

    setActiveInputTab,
    setViewMode,
    setSidebarCollapsed,
    setProjectName,
    setSelectedNoteIds,
    setActiveStemId,
    clearError,
    showToast,
    setError,

    refreshEngineStatus,
    setLoadedAsset,
    loadDemoAudio,
    autoTrimSilence,
    resetTrim,
    toggleSpectrogram,

    updateParams,
    setMode,
    startTranscription,
    cancelTranscription,

    newProject,
    loadHydratedProject,

    addNote,
    updateNote,
    commitProjectSnapshot,
    deleteNotes,

    toggleStemMute,
    toggleStemSolo,
    setStemGain,

    undo,
    redo,

    setPlayback,
    registerScoreSvgGetter,
    getScoreSvgPages,
  };

  return React.createElement(ProjectStoreContext.Provider, { value }, children);
};

export function useProjectStore(): ProjectStoreValue {
  const ctx = useContext(ProjectStoreContext);
  if (!ctx) {
    throw new Error("useProjectStore must be used inside ProjectStoreProvider");
  }
  return ctx;
}
