# NoteForge

[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-00D4FF?style=flat-square)](https://github.com/syncrobyte-AI/NoteForge/releases/latest)
[![Offline-First](https://img.shields.io/badge/Offline--First-100%25%20Local-7C5CFC?style=flat-square)](#features)
[![Free](https://img.shields.io/badge/Price-Free%20Community%20Build-22C55E?style=flat-square)](#download--install-windows-x64)
[![Stack](https://img.shields.io/badge/Stack-Electron%20%2B%20React%20%2B%20Python%20FastAPI-141821?style=flat-square)](#architecture-overview)

**Local-First Audio-to-MIDI & MusicXML Desktop Studio**  
Created by **SYNCROBYTE / Lanre Adagba** (`syncrobyte@outlook.com`)

NoteForge records live audio or imports audio/video files and converts them into clean, editable, notation-ready **MIDI (`.mid`)** and **MusicXML 4.0 (`.musicxml` / `.mxl`)** scores—running **100% offline** on Windows 10/11 x64 with zero cloud API keys, zero telemetry, zero licensing/activation keys, and zero GPU/CUDA or TensorFlow dependencies.

---

## Download & Install (Windows x64)

No Python, Node.js, or FFmpeg installation is required for end users — everything is bundled in the standalone installer.

1. Download **`NoteForge Setup 1.0.0.exe`** from the [**Latest GitHub Release**](https://github.com/syncrobyte-AI/NoteForge/releases/latest).
2. Double-click the installer to run it.
3. **Windows SmartScreen Notice:** Because NoteForge is a free, unsigned community build, Windows Defender SmartScreen may display *"Windows protected your PC"* (*Unknown publisher*).
   - Click **More info**.
   - Click **Run anyway**.
4. Follow the installer prompts and launch **NoteForge** from the Start Menu or Desktop shortcut.

### 30-Second Quick Start

1. **Load Audio:** Click **Load Demo Audio** in the left sidebar (or drag & drop a `WAV`, `MP3`, `FLAC`, `OGG`, `M4A`, or `MP4` file, or record live from a mic/USB audio interface).
2. **Choose a Mode:** Select **Monophonic Vocal / Lead**, **Solo Instrument (Polyphonic)**, **Bassline**, or **Full Mix / Multi-Stem**.
3. **Transcribe:** Click **Transcribe** — NoteForge detects BPM, time signature, and key automatically (all manually overridable before or after).
4. **Edit & Verify:** Refine notes in the **Piano Roll** (toggle the **Spectrogram Overlay** to compare against the audio; `Ctrl+Z` / `Ctrl+Y` to undo/redo), inspect the **Live Sheet Music Preview**, and A/B compare **Original Audio vs. Synthesized MIDI** at `0.5x`, `0.75x`, or `1.0x`.
5. **Export:** Use the **Export** menu to save **Quantized `.mid`**, **Expressive/Unquantized `.mid`**, **`.musicxml` / `.mxl`** (compatible with MuseScore Studio, Sibelius, Finale, Dorico, and PartWeave), **Printable `.pdf`**, or save your session as a **`.noteforge`** project file.

---

## Architecture Overview

| Layer | Technologies | Responsibilities |
| :--- | :--- | :--- |
| **Desktop Shell** | Electron (Windows x64, NSIS) | Native window lifecycle, file dialogs, bundled backend sidecar & clean shutdown (`taskkill /T /F`) |
| **Studio UI** | React 18, TypeScript, Vite, Tailwind CSS, Tone.js, OpenSheetMusicDisplay (OSMD) | Live recorder, waveform & trim strip, Piano Roll + spectrogram overlay, sheet music engraving, synced A/B transport |
| **Local Engine** | Python 3.12, FastAPI, Uvicorn, Basic Pitch (ONNX Runtime CPU), `librosa`, `music21`, `mido`, `pretty_midi`, bundled `ffmpeg` | Audio decoding, tempo/beat/key detection, monophonic/polyphonic/multi-stem transcription, quantization, MIDI/MusicXML 4.0/PDF export, SSE/WebSocket progress |

---

## Features

- **100% Offline Audio Input & Live Recording**
  - Drag-and-drop or browse `WAV`, `MP3`, `FLAC`, `OGG`, `M4A`, and `MP4` (audio extracted via bundled static `ffmpeg.exe`).
  - Live in-app recording with USB audio interface / microphone selector (e.g., PreSonus AudioBox USB 96), real-time dBFS meter with peak-hold & `CLIP` indicator, scrolling waveform, and optional 1- or 2-bar count-in metronome.
  - Built-in deterministic **Demo Audio Generator** (*Melody*, *Bassline*, *Chords*) for instant offline testing.
  - Interactive waveform strip with draggable Trim In/Out handles and one-click **Auto-Trim Silence**.
- **Four Transcription Modes & Two-Tier Multi-Stem Engine**
  - **Monophonic Vocal / Lead:** Fast `librosa` pYIN tracking with breath/rest detection and optional lyric placeholders.
  - **Solo Instrument (Polyphonic):** Spotify Basic Pitch via ONNX Runtime (CPU).
  - **Bassline:** Low-pass tuned tracking with bass clef default.
  - **Full Mix / Multi-Stem:** Automatically uses `librosa` HPSS + frequency-band separation (**`Fast DSP Fallback`**) by default, and automatically unlocks 4-stem neural separation (**`Demucs Neural Separation`** — Vocals, Bass, Other, Drums) if `demucs` + `torch` are installed locally.
  - Auto-detection + pre/post overrides for BPM, Beat Grid, Time Signature (`4/4`, `3/4`, `6/8`, `12/8`, `2/4`), Key Signature, Quantize Grid (`1/4`–`1/32` & triplets), Confidence Threshold, Min Note Duration, and Pitch Range.
- **Dual-View Studio Editor & A/B Playback**
  - Interactive **Piano Roll Editor** (add, drag pitch/time, resize edges, delete, velocity lane, snap-to-grid, `Ctrl+Z` / `Ctrl+Y` undo/redo) with toggleable **STFT Spectrogram Overlay**.
  - Live **Sheet Music Preview** engraved in-app via OpenSheetMusicDisplay (OSMD).
  - Synced bottom transport bar with `0.5x` / `0.75x` / `1.0x` pitch-preserved playback speed, **Original Audio vs. Synthesized MIDI (Tone.js)** mix faders, per-stem Mute/Solo, loop region, and metronome.
- **Complete Export & Local Persistence**
  - **Quantized MIDI (`.mid`)** & **Expressive/Unquantized MIDI (`.mid`)** with micro-timing, velocity, and pitch bends.
  - **MusicXML 4.0 (`.musicxml` & `.mxl`)** via `music21` (barlines, rests, tied notes across barlines, key-aware enharmonic spelling, treble/bass/grand staff).
  - **Printable Score (`.pdf`)** vector export.
  - **`.noteforge` Project Save/Load** preserving audio, note edits, overrides, and stem state locally.

---

## Development Setup & Running (`start.bat` / `npm run dev`)

NoteForge isolates its Python dependencies in a local **Python 3.12** `.venv` (leaving any global Python installation untouched).

### Prerequisites
- Windows 10/11 x64
- Node.js 20+ & npm
- Static `ffmpeg.exe` (automatically discovered from WinGet `Gyan.FFmpeg` or `PATH` by `scripts/prepare-ffmpeg.ps1`)
- Python 3.12 or `uv` (automatically handled by `scripts/setup-venv.ps1`)

### Quick Start
Double-click **`start.bat`** or run in PowerShell:
```powershell
.\start.bat
```
`start.bat` will automatically:
1. Provision `.venv` (Python 3.12) and install `backend/requirements.txt` + `basic-pitch==0.4.0 --no-deps` (ONNX Runtime CPU, zero TensorFlow).
2. Stage static `ffmpeg.exe` into `resources/bin/ffmpeg.exe`.
3. Install `node_modules` if needed.
4. Launch Vite + Electron + the local FastAPI Uvicorn sidecar (`npm run dev`).

---

## Building the Standalone Windows Installer (`build-installer.bat`)

To freeze the Python backend with PyInstaller and bundle the Electron + `ffmpeg.exe` app into an unsigned `win-x64` NSIS `.exe` installer:

```powershell
.\build-installer.bat
```

Output artifacts appear in `release/`:
- `release\NoteForge Setup 1.0.0.exe` — Self-contained offline installer (no Python, Node, or FFmpeg install required by end users).
- `release\win-unpacked\` — Portable unpacked application directory.

---

## Windows SmartScreen Note (Free Unsigned Community Build)

NoteForge is distributed as a free, 100% offline, unsigned community build without a commercial EV code-signing certificate. When launching the installer or application for the first time, Windows Defender SmartScreen may show **"Windows protected your PC"** (*Unknown publisher*).

To run NoteForge:
1. Click **More info**.
2. Click **Run anyway**.

---

## Verification & Testing Commands

```powershell
# Backend unit & end-to-end round-trip tests (WAV/MP3/FLAC/OGG/M4A/MP4, DSP, MusicXML 4.0, MIDI, PDF, .noteforge)
.venv\Scripts\python.exe -m pytest tests -v

# Frontend TypeScript + Vite build
npm run build:web

# Electron TypeScript build
npx tsc -p tsconfig.electron.json

# Automated Electron + sidecar smoke check (health check + zero orphaned processes)
node scripts/smoke-electron.mjs
```

---

## Optional: Unlocking Demucs Neural Separation

By default, NoteForge uses **`Fast DSP Fallback`** (`librosa` HPSS + frequency-band filtering) so the app stays fast and compact on any CPU. Advanced users who want 4-stem neural separation in development mode can install `demucs` and CPU `torch` into `.venv`:

```powershell
.venv\Scripts\python.exe -m pip install torch torchaudio demucs
```

NoteForge detects `demucs` automatically at startup and switches the UI badge to **`Demucs Neural Separation`**.

---

## Troubleshooting

- **USB Audio Interface / Microphone Not Listed or Silent**
  - Ensure Windows **Settings -> Privacy & security -> Microphone -> Let desktop apps access your microphone** is enabled.
  - Connect your USB audio interface (e.g., PreSonus AudioBox USB 96) before opening the **Record** tab, or toggle tabs to refresh device enumeration.
  - Match your interface's sample rate in Windows Sound Control Panel (`44100 Hz` or `48000 Hz`, 24-bit/16-bit) if you hear crackles or buffer underruns.
- **Monitoring Latency During Live Recording**
  - Use direct hardware monitoring on your audio interface (e.g., the AudioBox *Mixer* knob toward *Inputs*) when recording vocals or acoustic instruments.
- **No Audio Extracted from `.mp4`**
  - Video-only `.mp4` files without an audio stream are rejected with a clear error message. Confirm the file contains an AAC/PCM/MP3 audio track.
- **Runtime Logs & Cache Location**
  - Runtime logs, session WAVs, and Numba/Matplotlib caches are stored under `%LOCALAPPDATA%\NoteForge\`. Check `%LOCALAPPDATA%\NoteForge\logs\backend.log` for backend diagnostics.
