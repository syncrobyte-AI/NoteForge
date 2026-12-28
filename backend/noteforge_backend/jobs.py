from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
import threading
import uuid
from typing import Any

from fastapi import HTTPException

from .analysis import analyze_audio
from .audio_io import get_audio_asset, get_canonical_wav_path, load_stereo_or_mono_audio
from .exporters import render_musicxml_string
from .schemas import ProgressEvent, ProgressStage, ProjectData, TranscriptionParams
from .separation import get_engine_status
from .transcription import run_transcription_pipeline

_TERMINAL_STAGES = {"completed", "failed", "cancelled"}


@dataclass
class _Subscriber:
    loop: asyncio.AbstractEventLoop
    queue: asyncio.Queue[ProgressEvent]


@dataclass
class JobState:
    job_id: str
    audio_id: str
    params: TranscriptionParams
    project_name: str
    lock: threading.Lock = field(default_factory=threading.Lock)
    cancel_flag: threading.Event = field(default_factory=threading.Event)
    events: list[ProgressEvent] = field(default_factory=list)
    subscribers: list[_Subscriber] = field(default_factory=list)
    done: bool = False

    def emit(
        self,
        stage: ProgressStage,
        message: str,
        progress: float,
        project: ProjectData | None = None,
        error: str | None = None,
    ) -> ProgressEvent:
        with self.lock:
            seq = len(self.events)
            ev = ProgressEvent(
                job_id=self.job_id,
                seq=seq,
                stage=stage,
                message=message,
                progress=min(1.0, max(0.0, float(progress))),
                project=project,
                error=error,
            )
            self.events.append(ev)
            if stage in _TERMINAL_STAGES:
                self.done = True
            subs = list(self.subscribers)

        for sub in subs:
            try:
                sub.loop.call_soon_threadsafe(sub.queue.put_nowait, ev)
            except RuntimeError:
                pass
        return ev

    def subscribe(self, loop: asyncio.AbstractEventLoop) -> tuple[list[ProgressEvent], asyncio.Queue[ProgressEvent], bool]:
        q: asyncio.Queue[ProgressEvent] = asyncio.Queue()
        with self.lock:
            backlog = list(self.events)
            is_done = self.done
            if not is_done:
                self.subscribers.append(_Subscriber(loop=loop, queue=q))
        return backlog, q, is_done

    def unsubscribe(self, q: asyncio.Queue[ProgressEvent]) -> None:
        with self.lock:
            self.subscribers = [s for s in self.subscribers if s.queue is not q]

    def latest_event(self) -> ProgressEvent:
        with self.lock:
            if not self.events:
                return ProgressEvent(
                    job_id=self.job_id,
                    seq=0,
                    stage="decoding",
                    message="Queued...",
                    progress=0.0,
                )
            return self.events[-1]


class TranscriptionJobManager:
    def __init__(self, max_workers: int = 2, max_history: int = 50) -> None:
        self._max_workers = max_workers
        self._executor: ThreadPoolExecutor | None = ThreadPoolExecutor(
            max_workers=max_workers,
            thread_name_prefix="nf-job",
        )
        self._jobs: dict[str, JobState] = {}
        self._job_order: list[str] = []
        self._lock = threading.Lock()
        self._max_history = max_history

    def _get_executor(self) -> ThreadPoolExecutor:
        if self._executor is None or getattr(self._executor, "_shutdown", False):
            self._executor = ThreadPoolExecutor(
                max_workers=self._max_workers,
                thread_name_prefix="nf-job",
            )
        return self._executor

    def ensure_started(self) -> None:
        with self._lock:
            self._get_executor()

    def enqueue(
        self,
        audio_id: str,
        params: TranscriptionParams,
        project_name: str | None = None,
    ) -> str:
        asset = get_audio_asset(audio_id)
        wav_path = get_canonical_wav_path(audio_id)

        # Validate trim bounds (caller also checks for HTTP 422)
        if params.trim_start_sec < 0 or params.trim_start_sec >= asset.duration_sec:
            raise HTTPException(
                status_code=422,
                detail=f"trim_start_sec ({params.trim_start_sec}) must be in [0, {asset.duration_sec})",
            )
        if params.trim_end_sec is not None and params.trim_end_sec <= params.trim_start_sec:
            raise HTTPException(
                status_code=422,
                detail=f"trim_end_sec ({params.trim_end_sec}) must be > trim_start_sec ({params.trim_start_sec})",
            )

        job_id = uuid.uuid4().hex[:12]
        name = (project_name or "").strip() or Path(asset.filename).stem or "Untitled Project"
        job = JobState(
            job_id=job_id,
            audio_id=audio_id,
            params=params,
            project_name=name,
        )
        # Emit initial event immediately so seq=0 is buffered before SSE/WS connects
        job.emit("decoding", "Decoding audio...", 0.05)

        with self._lock:
            self._jobs[job_id] = job
            self._job_order.append(job_id)
            while len(self._job_order) > self._max_history:
                old_id = self._job_order.pop(0)
                old_job = self._jobs.get(old_id)
                if old_job and old_job.done:
                    self._jobs.pop(old_id, None)
            executor = self._get_executor()

        executor.submit(self._run_job, job, asset, str(wav_path))
        return job_id

    def get_job(self, job_id: str) -> JobState:
        with self._lock:
            job = self._jobs.get(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail=f"Job '{job_id}' not found")
        return job

    def cancel_job(self, job_id: str) -> bool:
        job = self.get_job(job_id)
        job.cancel_flag.set()
        if not job.done:
            # Worker will emit terminal cancelled if running; if still queued, mark if needed
            return True
        return False

    def shutdown(self) -> None:
        with self._lock:
            for j in self._jobs.values():
                j.cancel_flag.set()
            executor = self._executor
            self._executor = None
        if executor is not None:
            executor.shutdown(wait=False, cancel_futures=True)

    def _run_job(self, job: JobState, asset: Any, wav_path_str: str) -> None:
        from pathlib import Path

        try:
            if job.cancel_flag.is_set():
                job.emit("cancelled", "Transcription cancelled.", 1.0)
                return

            y_full, sr = load_stereo_or_mono_audio(Path(wav_path_str))
            if job.cancel_flag.is_set():
                job.emit("cancelled", "Transcription cancelled.", 1.0)
                return

            job.emit("analyzing", "Detecting tempo & key...", 0.22)

            # Analyze trimmed portion for best musical accuracy
            y_mono = y_full.mean(axis=1) if y_full.ndim > 1 else y_full
            trim_s = max(0.0, float(job.params.trim_start_sec))
            trim_e = (
                asset.duration_sec
                if job.params.trim_end_sec is None
                else min(asset.duration_sec, float(job.params.trim_end_sec))
            )
            s_idx = int(round(trim_s * sr))
            e_idx = int(round(trim_e * sr))
            y_slice_mono = y_mono[s_idx:e_idx]

            analysis = analyze_audio(y_slice_mono, sr)
            if job.cancel_flag.is_set():
                job.emit("cancelled", "Transcription cancelled.", 1.0)
                return

            bpm = float(job.params.bpm_override or analysis.bpm)
            time_sig = job.params.time_signature_override or analysis.time_signature
            key_str = job.params.key_override or analysis.key

            engine_status = get_engine_status()
            if job.params.mode == "full_mix":
                job.emit("separating", f"Separating stems ({engine_status.engine_tier})...", 0.35)
            else:
                job.emit("transcribing", "Transcribing notes...", 0.45)

            def _progress_cb(msg: str, prog: float) -> None:
                stage: ProgressStage = "separating" if "Separating" in msg else "transcribing"
                job.emit(stage, msg, prog)

            engine_tier, stems = run_transcription_pipeline(
                audio_id=job.audio_id,
                y_full=y_full,
                sr=sr,
                params=job.params,
                bpm=bpm,
                engine_tier_default=engine_status.engine_tier,
                cancel_check=job.cancel_flag.is_set,
                progress_cb=_progress_cb,
            )

            if job.cancel_flag.is_set():
                job.emit("cancelled", "Transcription cancelled.", 1.0)
                return

            job.emit("building_musicxml", "Building MusicXML...", 0.85)

            project = ProjectData(
                format_version="1.0",
                project_name=job.project_name,
                audio_id=asset.audio_id,
                source_filename=asset.filename,
                source_path=asset.source_path,
                sample_rate=asset.sample_rate,
                duration_sec=asset.duration_sec,
                bpm=bpm,
                detected_bpm=analysis.bpm,
                time_signature=time_sig,
                detected_time_signature=analysis.time_signature,
                key=key_str,
                detected_key=analysis.key,
                engine_tier=engine_tier,
                params=job.params,
                stems=stems,
                musicxml="",
            )
            project.musicxml = render_musicxml_string(project)

            if job.cancel_flag.is_set():
                job.emit("cancelled", "Transcription cancelled.", 1.0)
                return

            job.emit("completed", "Transcription complete.", 1.0, project=project)

        except InterruptedError:
            job.emit("cancelled", "Transcription cancelled.", 1.0)
        except Exception as exc:
            job.emit("failed", "Transcription failed.", 1.0, error=str(exc))


# Needed in _run_job without circular import
from pathlib import Path  # noqa: E402

job_manager = TranscriptionJobManager()
