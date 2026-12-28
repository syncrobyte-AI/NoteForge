# -*- mode: python ; coding: utf-8 -*-
from __future__ import annotations

import os
from pathlib import Path
from PyInstaller.utils.hooks import (
    collect_data_files,
    collect_dynamic_libs,
    collect_submodules,
)

# SPECPATH is <repo>/backend
BACKEND_DIR = Path(SPECPATH).resolve()
REPO_ROOT = BACKEND_DIR.parent
BUILD_DIR = REPO_ROOT / "build"
BUILD_DIR.mkdir(parents=True, exist_ok=True)

# Generate a clean top-level wrapper so relative imports inside `noteforge_backend`
# resolve cleanly under PyInstaller frozen execution.
ENTRY_SCRIPT = BUILD_DIR / "pyinstaller_entry.py"
ENTRY_SCRIPT.write_text(
    "import multiprocessing\n"
    "from noteforge_backend.main import main\n\n"
    "if __name__ == '__main__':\n"
    "    multiprocessing.freeze_support()\n"
    "    main()\n",
    encoding="utf-8",
)

datas = []
binaries = []
hiddenimports = []

# NoteForge backend package
hiddenimports += collect_submodules("noteforge_backend")

# Basic Pitch (ONNX model assets; exclude TensorFlow)
datas += collect_data_files("basic_pitch")
hiddenimports += collect_submodules("basic_pitch")

# SoundFile native libsndfile binaries & data
datas += collect_data_files("_soundfile_data")
binaries += collect_dynamic_libs("_soundfile_data")

# ONNX Runtime native DLLs & providers
binaries += collect_dynamic_libs("onnxruntime")
hiddenimports += collect_submodules("onnxruntime")

# DSP / Numba / Librosa / Resampy / SciPy / Scikit-learn / MirEval
datas += collect_data_files("librosa")
datas += collect_data_files("resampy")
binaries += collect_dynamic_libs("llvmlite")
hiddenimports += [
    "numba",
    "numba.core",
    "numba.np.ufunc",
    "llvmlite",
    "llvmlite.binding",
    "resampy",
    "soundfile",
    "scipy.signal",
    "scipy.ndimage",
    "scipy.sparse.csgraph._validation",
    "sklearn.utils._typedefs",
    "sklearn.neighbors._partition_nodes",
    "mir_eval",
]

# Music21 (exclude huge sample corpus & tests, keep musicxml schemas/metadata)
m21_datas = collect_data_files("music21")
datas += [
    (src, dst)
    for (src, dst) in m21_datas
    if f"{os.sep}corpus" not in dst and f"{os.sep}test" not in dst and not dst.endswith("corpus")
]
hiddenimports += [
    "music21",
    "music21.musicxml",
    "music21.musicxml.m21ToXml",
    "music21.stream",
    "music21.note",
    "music21.chord",
    "music21.meter",
    "music21.key",
    "music21.clef",
    "music21.tempo",
    "music21.layout",
    "music21.metadata",
]

# MIDI, PDF, Plotting
datas += collect_data_files("pretty_midi")
datas += collect_data_files("matplotlib")
hiddenimports += [
    "mido",
    "mido.backends.rtmidi",
    "pretty_midi",
    "matplotlib",
    "matplotlib.backends.backend_pdf",
    "pypdf",
]

# FastAPI / Uvicorn / WebSockets / Pydantic
hiddenimports += [
    "uvicorn",
    "uvicorn.logging",
    "uvicorn.loops",
    "uvicorn.loops.auto",
    "uvicorn.loops.asyncio",
    "uvicorn.protocols",
    "uvicorn.protocols.http",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.http.h11_impl",
    "uvicorn.protocols.websockets",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.protocols.websockets.websockets_impl",
    "uvicorn.lifespan",
    "uvicorn.lifespan.on",
    "websockets",
    "multipart",
    "python_multipart",
    "email.mime.multipart",
]

a = Analysis(
    [str(ENTRY_SCRIPT)],
    pathex=[str(BACKEND_DIR)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        "tensorflow",
        "tensorboard",
        "keras",
        "torch",
        "torchaudio",
        "torchvision",
        "demucs",
        "tkinter",
        "PyQt5",
        "PyQt6",
        "PySide6",
        "IPython",
    ],
    noarchive=False,
    optimize=0,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="noteforge-backend",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="noteforge-backend",
)
