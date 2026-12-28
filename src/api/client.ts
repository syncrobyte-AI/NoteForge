import type {
  AudioAsset,
  AutoTrimResult,
  DemoAudioResponse,
  DemoPreset,
  EngineStatus,
  ProgressEvent,
  ProjectData,
  RenderMusicXmlResponse,
  SpectrogramData,
  TranscriptionParams,
} from "../types/noteforge";

let cachedBackendUrl: string | null = null;

export async function getBackendUrl(): Promise<string> {
  if (cachedBackendUrl) return cachedBackendUrl;
  if (typeof window !== "undefined" && window.noteforge?.getBackendUrl) {
    try {
      const url = await window.noteforge.getBackendUrl();
      if (url) {
        cachedBackendUrl = url.replace(/\/+$/, "");
        return cachedBackendUrl;
      }
    } catch {
      // Fallback to default local backend URL
    }
  }
  cachedBackendUrl = "http://127.0.0.1:8765";
  return cachedBackendUrl;
}

export async function resolveBackendPath(pathOrUrl: string): Promise<string> {
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  const base = await getBackendUrl();
  const normalized = pathOrUrl.startsWith("/") ? pathOrUrl : `/${pathOrUrl}`;
  return `${base}${normalized}`;
}

async function parseErrorDetail(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return `Request failed (${res.status})`;
    try {
      const json = JSON.parse(text);
      if (typeof json.detail === "string") return json.detail;
      if (Array.isArray(json.detail)) {
        return json.detail.map((d: { msg?: string }) => d.msg ?? JSON.stringify(d)).join("; ");
      }
      if (typeof json.error === "string") return json.error;
      return text;
    } catch {
      return text;
    }
  } catch {
    return `Request failed (${res.status})`;
  }
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const url = await resolveBackendPath(path);
  const res = await fetch(url, init);
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res));
  }
  return (await res.json()) as T;
}

async function fetchBlob(path: string, init?: RequestInit): Promise<Blob> {
  const url = await resolveBackendPath(path);
  const res = await fetch(url, init);
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res));
  }
  return await res.blob();
}

export const apiClient = {
  getBackendUrl,
  resolveBackendPath,

  async getHealth(): Promise<EngineStatus> {
    return fetchJson<EngineStatus>("/health");
  },

  async getEngineStatus(): Promise<EngineStatus> {
    return fetchJson<EngineStatus>("/api/engine/status");
  },

  async uploadAudio(file: File): Promise<AudioAsset> {
    const formData = new FormData();
    formData.append("file", file);
    return fetchJson<AudioAsset>("/api/audio/upload", {
      method: "POST",
      body: formData,
    });
  },

  async importAudioPath(filePath: string): Promise<AudioAsset> {
    return fetchJson<AudioAsset>("/api/audio/import-path", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file_path: filePath }),
    });
  },

  async uploadRecordedAudio(blob: Blob, filename = "recording.wav"): Promise<AudioAsset> {
    const formData = new FormData();
    formData.append("file", blob, filename);
    return fetchJson<AudioAsset>("/api/audio/record", {
      method: "POST",
      body: formData,
    });
  },

  async generateDemoAudio(preset: DemoPreset): Promise<DemoAudioResponse> {
    return fetchJson<DemoAudioResponse>("/api/audio/demo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ preset }),
    });
  },

  async autoTrimAudio(audioId: string, thresholdDb = -45.0): Promise<AutoTrimResult> {
    return fetchJson<AutoTrimResult>(`/api/audio/${encodeURIComponent(audioId)}/auto-trim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threshold_db: thresholdDb }),
    });
  },

  async getSpectrogram(
    audioId: string,
    startSec = 0,
    endSec: number | null = null,
    maxFrames = 600,
    nBins = 96
  ): Promise<SpectrogramData> {
    const params = new URLSearchParams({
      start_sec: String(startSec),
      max_frames: String(maxFrames),
      n_bins: String(nBins),
    });
    if (endSec !== null) {
      params.set("end_sec", String(endSec));
    }
    return fetchJson<SpectrogramData>(
      `/api/audio/${encodeURIComponent(audioId)}/spectrogram?${params.toString()}`
    );
  },

  async startTranscription(
    audioId: string,
    params: TranscriptionParams,
    projectName?: string
  ): Promise<{ job_id: string }> {
    return fetchJson<{ job_id: string }>("/api/transcribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        audio_id: audioId,
        params,
        project_name: projectName,
      }),
    });
  },

  async getTranscribeStatus(jobId: string): Promise<ProgressEvent> {
    return fetchJson<ProgressEvent>(`/api/transcribe/${encodeURIComponent(jobId)}`);
  },

  async cancelTranscription(jobId: string): Promise<{ cancelled: boolean }> {
    return fetchJson<{ cancelled: boolean }>(
      `/api/transcribe/${encodeURIComponent(jobId)}/cancel`,
      { method: "POST" }
    );
  },

  subscribeTranscriptionProgress(
    jobId: string,
    onEvent: (ev: ProgressEvent) => void,
    onError: (err: Error) => void
  ): () => void {
    let closed = false;
    let eventSource: EventSource | null = null;
    let pollTimer: number | null = null;
    let lastSeq = -1;
    let settled = false;

    const handleEvent = (ev: ProgressEvent) => {
      if (closed || settled) return;
      if (typeof ev.seq === "number" && ev.seq <= lastSeq) return;
      if (typeof ev.seq === "number") lastSeq = ev.seq;
      onEvent(ev);
      if (ev.stage === "completed" || ev.stage === "failed" || ev.stage === "cancelled") {
        settled = true;
        cleanup();
      }
    };

    const startPollingFallback = () => {
      if (closed || settled || pollTimer !== null) return;
      pollTimer = window.setInterval(async () => {
        if (closed || settled) return;
        try {
          const ev = await apiClient.getTranscribeStatus(jobId);
          handleEvent(ev);
        } catch (err) {
          if (!settled && !closed) {
            settled = true;
            cleanup();
            onError(err instanceof Error ? err : new Error(String(err)));
          }
        }
      }, 250);
    };

    const cleanup = () => {
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    (async () => {
      try {
        const sseUrl = await resolveBackendPath(
          `/api/transcribe/${encodeURIComponent(jobId)}/events`
        );
        if (closed || settled) return;
        eventSource = new EventSource(sseUrl);
        eventSource.onmessage = (msg) => {
          try {
            const parsed = JSON.parse(msg.data) as ProgressEvent;
            handleEvent(parsed);
          } catch {
            // Ignore malformed keepalive frames
          }
        };
        eventSource.onerror = () => {
          if (closed || settled) return;
          if (eventSource) {
            eventSource.close();
            eventSource = null;
          }
          startPollingFallback();
        };
      } catch {
        startPollingFallback();
      }
    })();

    return () => {
      closed = true;
      cleanup();
    };
  },

  async renderMusicXml(
    project: ProjectData,
    reapplyQuantize = false
  ): Promise<RenderMusicXmlResponse> {
    return fetchJson<RenderMusicXmlResponse>("/api/musicxml/render", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project,
        reapply_quantize: reapplyQuantize,
      }),
    });
  },

  async exportMidi(project: ProjectData, variant: "quantized" | "unquantized"): Promise<Blob> {
    return fetchBlob("/api/export/midi", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project, variant }),
    });
  },

  async exportMusicXml(project: ProjectData, compressed: boolean): Promise<Blob> {
    return fetchBlob("/api/export/musicxml", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project, compressed }),
    });
  },

  async exportPdf(project: ProjectData): Promise<Blob> {
    return fetchBlob("/api/export/pdf", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project }),
    });
  },

  async saveProject(project: ProjectData): Promise<Record<string, unknown>> {
    return fetchJson<Record<string, unknown>>("/api/projects/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project }),
    });
  },

  async loadProject(noteforgeJson: Record<string, unknown> | string): Promise<ProjectData> {
    return fetchJson<ProjectData>("/api/projects/load", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ noteforge_json: noteforgeJson }),
    });
  },
};
