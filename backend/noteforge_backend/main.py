from __future__ import annotations

# Import config first to set NUMBA_CACHE_DIR / MPLCONFIGDIR before DSP/matplotlib imports
from . import config  # noqa: F401

import argparse
import asyncio
import binascii
from contextlib import asynccontextmanager
import json
import multiprocessing
import os
from pathlib import Path
import signal
import threading

from fastapi import FastAPI, File, HTTPException, Query, Request, Response, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
import uvicorn

from .audio_io import (
    AudioDecodeError,
    auto_trim_silence,
    compute_spectrogram,
    create_demo_asset,
    get_audio_asset,
    get_canonical_wav_path,
    get_stem_wav_path,
    import_audio_bytes,
    import_audio_file,
    persist_project_audio,
    restore_project_audio,
    stream_wav_response,
)
from .exporters import (
    export_midi_bytes,
    export_mxl_bytes,
    export_pdf_bytes,
    render_musicxml_string,
)
from .jobs import job_manager
from .schemas import (
    AudioAsset,
    AutoTrimRequest,
    AutoTrimResponse,
    CancelResponse,
    DemoRequest,
    DemoResponse,
    EngineStatus,
    ExportMidiRequest,
    ExportMusicXmlRequest,
    ExportPdfRequest,
    ImportPathRequest,
    MusicXmlRenderRequest,
    MusicXmlRenderResponse,
    ProgressEvent,
    ProjectData,
    ProjectLoadRequest,
    ProjectSaveRequest,
    SpectrogramResponse,
    TranscribeEnqueueResponse,
    TranscribeRequest,
)
from .separation import get_engine_status
from .transcription import quantize_notes

_TERMINAL_STAGES = {"completed", "failed", "cancelled"}
_UVICORN_SERVER: uvicorn.Server | None = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    config.ensure_runtime_env()
    job_manager.ensure_started()
    yield
    job_manager.shutdown()


app = FastAPI(
    title="NoteForge Local Backend",
    version=config.APP_VERSION,
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition", "Content-Range", "Accept-Ranges"],
)


@app.get("/health", response_model=EngineStatus)
def health() -> EngineStatus:
    return get_engine_status()


@app.get("/api/engine/status", response_model=EngineStatus)
def engine_status() -> EngineStatus:
    return get_engine_status()


@app.post("/api/audio/upload", response_model=AudioAsset)
async def upload_audio(file: UploadFile = File(...)) -> AudioAsset:
    filename = file.filename or "upload.wav"
    ext = Path(filename).suffix.lower()
    if ext not in config.SUPPORTED_AUDIO_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported file format '{ext}'. Supported: {', '.join(sorted(config.SUPPORTED_AUDIO_EXTENSIONS))}",
        )
    content = await file.read()
    try:
        return import_audio_bytes(content, filename=filename, source_path=None)
    except AudioDecodeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/audio/import-path", response_model=AudioAsset)
def import_audio_path(req: ImportPathRequest) -> AudioAsset:
    path = Path(req.file_path)
    if not path.exists() or not path.is_file():
        raise HTTPException(status_code=404, detail=f"Audio file not found: {req.file_path}")
    if path.suffix.lower() not in config.SUPPORTED_AUDIO_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported file format '{path.suffix.lower()}'.",
        )
    try:
        return import_audio_file(path, filename=path.name, source_path=str(path.resolve()))
    except AudioDecodeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/audio/record", response_model=AudioAsset)
async def record_audio(file: UploadFile = File(...)) -> AudioAsset:
    filename = file.filename or "recording.wav"
    content = await file.read()
    try:
        return import_audio_bytes(content, filename=filename, source_path=None, default_ext=".wav")
    except AudioDecodeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/audio/demo", response_model=DemoResponse)
def load_demo_audio(req: DemoRequest) -> DemoResponse:
    asset, meta = create_demo_asset(req.preset)
    return DemoResponse(asset=asset, metadata=meta)


@app.post("/api/audio/{audio_id}/auto-trim", response_model=AutoTrimResponse)
def auto_trim(audio_id: str, req: AutoTrimRequest | None = None) -> AutoTrimResponse:
    threshold = req.threshold_db if req is not None else -45.0
    start_sec, end_sec = auto_trim_silence(audio_id, threshold_db=threshold)
    return AutoTrimResponse(trim_start_sec=start_sec, trim_end_sec=end_sec)


@app.get("/api/audio/{audio_id}/stream")
def stream_audio(audio_id: str, request: Request) -> Response:
    wav_path = get_canonical_wav_path(audio_id)
    return stream_wav_response(wav_path, request)


@app.get("/api/audio/{audio_id}/stem/{stem_id}/stream")
def stream_stem_audio(audio_id: str, stem_id: str, request: Request) -> Response:
    wav_path = get_stem_wav_path(audio_id, stem_id)
    return stream_wav_response(wav_path, request)


@app.get("/api/audio/{audio_id}/spectrogram", response_model=SpectrogramResponse)
def spectrogram(
    audio_id: str,
    start_sec: float = Query(default=0.0, ge=0.0),
    end_sec: float | None = Query(default=None),
    max_frames: int = Query(default=600, ge=32, le=2000),
    n_bins: int = Query(default=96, ge=24, le=256),
) -> SpectrogramResponse:
    return compute_spectrogram(
        audio_id=audio_id,
        start_sec=start_sec,
        end_sec=end_sec,
        max_frames=max_frames,
        n_bins=n_bins,
    )


@app.post("/api/transcribe", status_code=202, response_model=TranscribeEnqueueResponse)
def transcribe(req: TranscribeRequest) -> TranscribeEnqueueResponse:
    asset = get_audio_asset(req.audio_id)
    p = req.params
    if p.trim_start_sec < 0 or p.trim_start_sec >= asset.duration_sec:
        raise HTTPException(
            status_code=422,
            detail=f"trim_start_sec ({p.trim_start_sec}) must be >= 0 and < audio duration ({asset.duration_sec})",
        )
    if p.trim_end_sec is not None and p.trim_end_sec <= p.trim_start_sec:
        raise HTTPException(
            status_code=422,
            detail=f"trim_end_sec ({p.trim_end_sec}) must be > trim_start_sec ({p.trim_start_sec})",
        )
    job_id = job_manager.enqueue(
        audio_id=req.audio_id,
        params=p,
        project_name=req.project_name,
    )
    return TranscribeEnqueueResponse(job_id=job_id)


@app.get("/api/transcribe/{job_id}", response_model=ProgressEvent)
def get_transcribe_status(job_id: str) -> ProgressEvent:
    job = job_manager.get_job(job_id)
    return job.latest_event()


@app.get("/api/transcribe/{job_id}/events")
async def stream_transcribe_events(job_id: str) -> StreamingResponse:
    job = job_manager.get_job(job_id)
    loop = asyncio.get_running_loop()
    backlog, queue, already_done = job.subscribe(loop)

    async def event_generator():
        last_seq = -1
        try:
            for ev in backlog:
                if ev.seq > last_seq:
                    last_seq = ev.seq
                    yield f"data: {ev.model_dump_json()}\n\n"
                    if ev.stage in _TERMINAL_STAGES:
                        return

            if already_done:
                return

            while True:
                ev = await queue.get()
                if ev.seq > last_seq:
                    last_seq = ev.seq
                    yield f"data: {ev.model_dump_json()}\n\n"
                    if ev.stage in _TERMINAL_STAGES:
                        return
        finally:
            job.unsubscribe(queue)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.websocket("/ws/transcribe/{job_id}")
async def ws_transcribe_events(websocket: WebSocket, job_id: str) -> None:
    try:
        job = job_manager.get_job(job_id)
    except HTTPException:
        await websocket.close(code=4404)
        return

    await websocket.accept()
    loop = asyncio.get_running_loop()
    backlog, queue, already_done = job.subscribe(loop)
    last_seq = -1

    try:
        for ev in backlog:
            if ev.seq > last_seq:
                last_seq = ev.seq
                await websocket.send_text(ev.model_dump_json())
                if ev.stage in _TERMINAL_STAGES:
                    await websocket.close(code=1000)
                    return

        if already_done:
            await websocket.close(code=1000)
            return

        while True:
            ev = await queue.get()
            if ev.seq > last_seq:
                last_seq = ev.seq
                await websocket.send_text(ev.model_dump_json())
                if ev.stage in _TERMINAL_STAGES:
                    await websocket.close(code=1000)
                    return
    except WebSocketDisconnect:
        pass
    finally:
        job.unsubscribe(queue)


@app.post("/api/transcribe/{job_id}/cancel", response_model=CancelResponse)
def cancel_transcribe(job_id: str) -> CancelResponse:
    cancelled = job_manager.cancel_job(job_id)
    return CancelResponse(cancelled=cancelled)


@app.post("/api/musicxml/render", response_model=MusicXmlRenderResponse)
def render_musicxml(req: MusicXmlRenderRequest) -> MusicXmlRenderResponse:
    project = req.project.model_copy(deep=True)
    if req.reapply_quantize:
        trim_s = float(project.params.trim_start_sec or 0.0)
        for stem in project.stems:
            stem.notes = quantize_notes(
                stem.notes,
                bpm=project.bpm,
                quantize_grid=project.params.quantize_grid,
                trim_start_sec=trim_s,
                only_unmodified=True,
            )

    xml_str = render_musicxml_string(project)
    project.musicxml = xml_str
    return MusicXmlRenderResponse(musicxml=xml_str, project=project)


def _safe_filename(name: str, fallback: str) -> str:
    cleaned = "".join(c for c in (name or "").strip() if c.isalnum() or c in (" ", "-", "_")).strip()
    return cleaned or fallback


@app.post("/api/export/midi")
def export_midi(req: ExportMidiRequest) -> Response:
    midi_bytes = export_midi_bytes(req.project, variant=req.variant)
    base = _safe_filename(req.project.project_name, "noteforge_score")
    suffix = "quantized" if req.variant == "quantized" else "expressive"
    return Response(
        content=midi_bytes,
        media_type="audio/midi",
        headers={"Content-Disposition": f'attachment; filename="{base}_{suffix}.mid"'},
    )


@app.post("/api/export/musicxml")
def export_musicxml(req: ExportMusicXmlRequest) -> Response:
    base = _safe_filename(req.project.project_name, "noteforge_score")
    if req.compressed:
        mxl_bytes = export_mxl_bytes(req.project)
        return Response(
            content=mxl_bytes,
            media_type="application/vnd.recordare.musicxml",
            headers={"Content-Disposition": f'attachment; filename="{base}.mxl"'},
        )
    xml_str = render_musicxml_string(req.project)
    return Response(
        content=xml_str.encode("utf-8"),
        media_type="application/vnd.recordare.musicxml+xml",
        headers={"Content-Disposition": f'attachment; filename="{base}.musicxml"'},
    )


@app.post("/api/export/pdf")
def export_pdf(req: ExportPdfRequest) -> Response:
    pdf_bytes = export_pdf_bytes(req.project)
    base = _safe_filename(req.project.project_name, "noteforge_score")
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{base}.pdf"'},
    )


@app.post("/api/projects/save", response_model=ProjectData)
def save_project(req: ProjectSaveRequest) -> ProjectData:
    saved = persist_project_audio(req.project)
    if not saved.musicxml:
        saved.musicxml = render_musicxml_string(saved)
    return saved


@app.post("/api/projects/load", response_model=ProjectData)
def load_project(req: ProjectLoadRequest) -> ProjectData:
    raw = req.noteforge_json
    if isinstance(raw, str):
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise HTTPException(status_code=400, detail=f"Invalid .noteforge JSON: {exc}") from exc
    else:
        data = raw

    try:
        project = ProjectData.model_validate(data)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid .noteforge schema: {exc}") from exc

    try:
        restored = restore_project_audio(project)
    except HTTPException:
        raise
    except (binascii.Error, ValueError, AudioDecodeError) as exc:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid or corrupted project audio payload: {exc}",
        ) from exc

    if not restored.musicxml:
        restored.musicxml = render_musicxml_string(restored)
    return restored


@app.post("/internal/shutdown")
def internal_shutdown() -> dict[str, bool]:
    job_manager.shutdown()
    if _UVICORN_SERVER is not None:
        _UVICORN_SERVER.should_exit = True
    else:
        def _delayed_exit():
            os.kill(os.getpid(), signal.SIGTERM)

        threading.Timer(0.1, _delayed_exit).start()
    return {"shutting_down": True}


def main() -> None:
    global _UVICORN_SERVER
    config.ensure_runtime_env()
    config.setup_stdio_guard()

    parser = argparse.ArgumentParser(description="NoteForge Local Backend")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()

    uv_config = uvicorn.Config(
        app,
        host=args.host,
        port=args.port,
        log_level="info",
        loop="asyncio",
    )
    server = uvicorn.Server(uv_config)
    _UVICORN_SERVER = server
    server.run()


if __name__ == "__main__":
    multiprocessing.freeze_support()
    main()
