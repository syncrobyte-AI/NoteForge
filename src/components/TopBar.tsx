import React, { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  Download,
  FilePlus2,
  FolderOpen,
  Music,
  Redo2,
  Save,
  Undo2,
} from "lucide-react";
import { apiClient } from "../api/client";
import { useProjectStore } from "../store/useProjectStore";

async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function sanitizeFileBase(name: string): string {
  return (name || "NoteForge_Session").replace(/[<>:"/\\|?*]+/g, "_").trim() || "NoteForge_Session";
}

export const TopBar: React.FC = () => {
  const {
    project,
    projectName,
    setProjectName,
    newProject,
    loadHydratedProject,
    undo,
    redo,
    canUndo,
    canRedo,
    backendConnected,
    showToast,
    setError,
    getScoreSvgPages,
  } = useProjectStore();

  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const openProjectInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onDocClick = (ev: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(ev.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  const handleOpenProject = async () => {
    try {
      if (window.noteforge?.openProjectDialog) {
        const picked = await window.noteforge.openProjectDialog();
        if (!picked) return;
        setBusyAction("Opening...");
        const hydrated = await apiClient.loadProject(picked.content);
        loadHydratedProject(hydrated);
      } else {
        openProjectInputRef.current?.click();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to open project");
    } finally {
      setBusyAction(null);
    }
  };

  const handleBrowserProjectFile = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (!file) return;
    try {
      setBusyAction("Opening...");
      const text = await file.text();
      const hydrated = await apiClient.loadProject(text);
      loadHydratedProject(hydrated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to open .noteforge file");
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveProject = async () => {
    if (!project) {
      setError("Transcribe audio before saving a .noteforge project.");
      return;
    }
    try {
      setBusyAction("Saving...");
      const bundle = await apiClient.saveProject({ ...project, project_name: projectName });
      const text = JSON.stringify(bundle, null, 2);
      const defaultName = `${sanitizeFileBase(projectName)}.noteforge`;

      if (window.noteforge?.saveFileDialog && window.noteforge?.writeTextFile) {
        const targetPath = await window.noteforge.saveFileDialog({
          title: "Save NoteForge Project",
          defaultPath: defaultName,
          filters: [{ name: "NoteForge Project", extensions: ["noteforge"] }],
        });
        if (!targetPath) return;
        await window.noteforge.writeTextFile(targetPath, text);
        showToast(`Saved ${targetPath.split(/[\\/]/).pop()}`);
      } else {
        const blob = new Blob([text], { type: "application/json" });
        triggerBrowserDownload(blob, defaultName);
        showToast(`Downloaded ${defaultName}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save project");
    } finally {
      setBusyAction(null);
    }
  };

  const handleExport = async (
    kind: "midi_quantized" | "midi_unquantized" | "musicxml" | "mxl" | "pdf"
  ) => {
    setExportMenuOpen(false);
    if (!project) {
      setError("Transcribe audio before exporting.");
      return;
    }

    const base = sanitizeFileBase(projectName);
    try {
      setBusyAction("Exporting...");
      if (kind === "pdf") {
        const svgPages = getScoreSvgPages();
        if (
          window.noteforge?.saveFileDialog &&
          window.noteforge?.exportScorePdf &&
          svgPages.length > 0
        ) {
          const filePath = await window.noteforge.saveFileDialog({
            title: "Export Printable Score (PDF)",
            defaultPath: `${base}.pdf`,
            filters: [{ name: "PDF Document", extensions: ["pdf"] }],
          });
          if (!filePath) return;
          await window.noteforge.exportScorePdf({
            filePath,
            title: projectName,
            subtitle: `${project.key} • ${Math.round(project.bpm)} BPM • ${project.time_signature}`,
            svgPages,
          });
          showToast(`Exported ${base}.pdf`);
          return;
        }
        const pdfBlob = await apiClient.exportPdf({ ...project, project_name: projectName });
        await deliverExportBlob(pdfBlob, `${base}.pdf`, "PDF Document", ["pdf"]);
        return;
      }

      if (kind === "midi_quantized") {
        const blob = await apiClient.exportMidi(project, "quantized");
        await deliverExportBlob(blob, `${base}_quantized.mid`, "MIDI File", ["mid"]);
      } else if (kind === "midi_unquantized") {
        const blob = await apiClient.exportMidi(project, "unquantized");
        await deliverExportBlob(blob, `${base}_expressive.mid`, "MIDI File", ["mid"]);
      } else if (kind === "musicxml") {
        const blob = await apiClient.exportMusicXml(project, false);
        await deliverExportBlob(blob, `${base}.musicxml`, "MusicXML 4.0", ["musicxml"]);
      } else if (kind === "mxl") {
        const blob = await apiClient.exportMusicXml(project, true);
        await deliverExportBlob(blob, `${base}.mxl`, "Compressed MusicXML", ["mxl"]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Export failed");
    } finally {
      setBusyAction(null);
    }
  };

  const deliverExportBlob = async (
    blob: Blob,
    defaultName: string,
    filterName: string,
    extensions: string[]
  ) => {
    if (window.noteforge?.saveFileDialog && window.noteforge?.writeBinaryFile) {
      const filePath = await window.noteforge.saveFileDialog({
        title: `Export ${filterName}`,
        defaultPath: defaultName,
        filters: [{ name: filterName, extensions }],
      });
      if (!filePath) return;
      const b64 = await blobToBase64(blob);
      await window.noteforge.writeBinaryFile(filePath, b64);
      showToast(`Exported ${filePath.split(/[\\/]/).pop()}`);
    } else {
      triggerBrowserDownload(blob, defaultName);
      showToast(`Downloaded ${defaultName}`);
    }
  };

  return (
    <header className="h-12 shrink-0 bg-[#141821] border-b border-[#1E2533] px-3 flex items-center justify-between gap-3 select-none z-30">
      {/* Left: Brand Mark & Project Name */}
      <div className="flex items-center gap-3 min-w-0">
        <div className="flex items-center gap-2 shrink-0">
          <svg
            width="28"
            height="28"
            viewBox="0 0 32 32"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
            aria-label="NoteForge Logo"
          >
            <defs>
              <linearGradient id="nfGrad" x1="2" y1="2" x2="30" y2="30" gradientUnits="userSpaceOnUse">
                <stop stopColor="#00D4FF" />
                <stop offset="1" stopColor="#7C5CFC" />
              </linearGradient>
            </defs>
            <rect x="2" y="2" width="28" height="28" rx="7" fill="#0B0D12" stroke="url(#nfGrad)" strokeWidth="1.75" />
            <path
              d="M9 19V13M13 22V10M17 20V11L23 9V18"
              stroke="url(#nfGrad)"
              strokeWidth="2.1"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <circle cx="21.2" cy="19.5" r="2.2" fill="#00D4FF" />
          </svg>
          <div className="leading-tight">
            <div className="text-sm font-semibold tracking-tight text-[#F1F5F9]">
              Note<span className="text-[#00D4FF]">Forge</span>
            </div>
            <div className="text-[10px] text-[#94A3B8] tracking-wider uppercase">
              Offline Studio
            </div>
          </div>
        </div>

        <div className="h-5 w-px bg-[#1E2533]" />

        <input
          type="text"
          value={projectName}
          onChange={(e) => setProjectName(e.target.value)}
          aria-label="Project Name"
          className="bg-[#0B0D12]/80 border border-[#1E2533] focus:border-[#00D4FF] rounded px-2.5 py-1 text-xs font-medium text-[#F1F5F9] outline-none w-52 truncate transition-colors"
          placeholder="Project Name"
        />

        <div
          className="hidden md:flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[#0B0D12] border border-[#1E2533] text-[11px]"
          title={backendConnected ? "Local Python DSP engine online" : "Waiting for local Python backend..."}
        >
          <span
            className={`w-1.5 h-1.5 rounded-full ${
              backendConnected ? "bg-[#10B981] shadow-[0_0_6px_#10B981]" : "bg-[#EF4444]"
            }`}
          />
          <span className="text-[#94A3B8]">
            {backendConnected ? "Local Engine" : "Connecting..."}
          </span>
        </div>
      </div>

      {/* Right: Project Actions, Undo/Redo, Export */}
      <div className="flex items-center gap-1.5">
        {busyAction && (
          <span className="text-xs text-[#00D4FF] mr-2 font-mono animate-pulse">{busyAction}</span>
        )}

        <button
          type="button"
          onClick={newProject}
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-medium text-[#F1F5F9] hover:bg-[#1C2230] border border-transparent hover:border-[#1E2533] transition-colors"
          title="New Project"
        >
          <FilePlus2 className="w-3.5 h-3.5 text-[#94A3B8]" />
          <span className="hidden sm:inline">New</span>
        </button>

        <button
          type="button"
          onClick={handleOpenProject}
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-medium text-[#F1F5F9] hover:bg-[#1C2230] border border-transparent hover:border-[#1E2533] transition-colors"
          title="Open .noteforge Project"
        >
          <FolderOpen className="w-3.5 h-3.5 text-[#94A3B8]" />
          <span className="hidden sm:inline">Open</span>
        </button>

        <input
          ref={openProjectInputRef}
          type="file"
          accept=".noteforge,.json"
          className="hidden"
          onChange={handleBrowserProjectFile}
        />

        <button
          type="button"
          onClick={handleSaveProject}
          disabled={!project}
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-medium text-[#F1F5F9] hover:bg-[#1C2230] border border-transparent hover:border-[#1E2533] disabled:opacity-40 disabled:pointer-events-none transition-colors"
          title="Save .noteforge Project"
        >
          <Save className="w-3.5 h-3.5 text-[#94A3B8]" />
          <span className="hidden sm:inline">Save</span>
        </button>

        <div className="h-5 w-px bg-[#1E2533] mx-1" />

        <button
          type="button"
          onClick={undo}
          disabled={!canUndo}
          className="p-1.5 rounded text-[#F1F5F9] hover:bg-[#1C2230] disabled:opacity-35 disabled:pointer-events-none transition-colors"
          title="Undo (Ctrl+Z)"
          aria-label="Undo"
        >
          <Undo2 className="w-4 h-4" />
        </button>

        <button
          type="button"
          onClick={redo}
          disabled={!canRedo}
          className="p-1.5 rounded text-[#F1F5F9] hover:bg-[#1C2230] disabled:opacity-35 disabled:pointer-events-none transition-colors"
          title="Redo (Ctrl+Y)"
          aria-label="Redo"
        >
          <Redo2 className="w-4 h-4" />
        </button>

        <div className="h-5 w-px bg-[#1E2533] mx-1" />

        {/* Export Dropdown */}
        <div className="relative" ref={menuRef}>
          <button
            type="button"
            onClick={() => setExportMenuOpen((v) => !v)}
            disabled={!project}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-semibold bg-gradient-to-r from-[#00D4FF]/20 to-[#7C5CFC]/20 hover:from-[#00D4FF]/30 hover:to-[#7C5CFC]/30 border border-[#00D4FF]/50 text-[#F1F5F9] disabled:opacity-40 disabled:pointer-events-none transition-all"
          >
            <Download className="w-3.5 h-3.5 text-[#00D4FF]" />
            <span>Export</span>
            <ChevronDown className="w-3.5 h-3.5 text-[#94A3B8]" />
          </button>

          {exportMenuOpen && (
            <div className="absolute right-0 mt-1.5 w-60 rounded-lg bg-[#141821] border border-[#1E2533] shadow-2xl py-1.5 z-50">
              <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-[#94A3B8]">
                MIDI Export (SMF Type 1)
              </div>
              <button
                type="button"
                onClick={() => handleExport("midi_quantized")}
                className="w-full text-left px-3 py-1.5 text-xs text-[#F1F5F9] hover:bg-[#1C2230] flex items-center justify-between"
              >
                <span className="flex items-center gap-2">
                  <Music className="w-3.5 h-3.5 text-[#00D4FF]" />
                  Quantized MIDI
                </span>
                <span className="text-[10px] font-mono text-[#94A3B8]">.mid</span>
              </button>
              <button
                type="button"
                onClick={() => handleExport("midi_unquantized")}
                className="w-full text-left px-3 py-1.5 text-xs text-[#F1F5F9] hover:bg-[#1C2230] flex items-center justify-between"
              >
                <span className="flex items-center gap-2">
                  <Music className="w-3.5 h-3.5 text-[#7C5CFC]" />
                  Expressive / Unquantized
                </span>
                <span className="text-[10px] font-mono text-[#94A3B8]">.mid</span>
              </button>

              <div className="my-1 border-t border-[#1E2533]" />
              <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-[#94A3B8]">
                Notation &amp; Score
              </div>
              <button
                type="button"
                onClick={() => handleExport("musicxml")}
                className="w-full text-left px-3 py-1.5 text-xs text-[#F1F5F9] hover:bg-[#1C2230] flex items-center justify-between"
              >
                <span>MusicXML 4.0</span>
                <span className="text-[10px] font-mono text-[#94A3B8]">.musicxml</span>
              </button>
              <button
                type="button"
                onClick={() => handleExport("mxl")}
                className="w-full text-left px-3 py-1.5 text-xs text-[#F1F5F9] hover:bg-[#1C2230] flex items-center justify-between"
              >
                <span>Compressed MusicXML</span>
                <span className="text-[10px] font-mono text-[#94A3B8]">.mxl</span>
              </button>
              <button
                type="button"
                onClick={() => handleExport("pdf")}
                className="w-full text-left px-3 py-1.5 text-xs text-[#F1F5F9] hover:bg-[#1C2230] flex items-center justify-between"
              >
                <span>Printable Score</span>
                <span className="text-[10px] font-mono text-[#94A3B8]">.pdf</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
};
