import React, { useCallback, useEffect, useRef } from "react";
import { AlertCircle, CheckCircle2, X } from "lucide-react";
import { PlaybackEngine } from "./audio/playbackEngine";
import { CenterWorkspace } from "./components/CenterWorkspace";
import { LeftSidebar } from "./components/LeftSidebar";
import { TopBar } from "./components/TopBar";
import { TransportBar } from "./components/TransportBar";
import { ProjectStoreProvider, useProjectStore } from "./store/useProjectStore";

const StudioShell: React.FC = () => {
  const {
    asset,
    project,
    playback,
    setPlayback,
    undo,
    redo,
    errorBanner,
    clearError,
    statusToast,
  } = useProjectStore();

  const engineRef = useRef<PlaybackEngine | null>(null);
  const playbackRef = useRef(playback);
  playbackRef.current = playback;

  useEffect(() => {
    const engine = new PlaybackEngine();
    engine.setCallbacks({
      onTimeUpdate: (timeSec) => {
        setPlayback({ currentTimeSec: timeSec });
      },
      onEnded: () => {
        setPlayback({
          isPlaying: false,
          currentTimeSec: project?.params.trim_start_sec ?? 0,
        });
      },
    });
    engineRef.current = engine;
    return () => {
      engine.dispose();
      engineRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    void engine.updateConfig({
      asset,
      project,
      speed: playback.speed,
      audioMix: playback.audioMix,
      midiMix: playback.midiMix,
      metronomeEnabled: playback.metronomeEnabled,
      loopEnabled: playback.loopEnabled,
    });
  }, [
    asset,
    project,
    playback.speed,
    playback.audioMix,
    playback.midiMix,
    playback.metronomeEnabled,
    playback.loopEnabled,
  ]);

  const handleTogglePlay = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine || (!asset && !project)) return;
    if (playbackRef.current.isPlaying) {
      engine.pause();
      setPlayback({ isPlaying: false });
    } else {
      await engine.play();
      setPlayback({ isPlaying: true });
    }
  }, [asset, project, setPlayback]);

  const handleStop = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.stop();
    setPlayback({
      isPlaying: false,
      currentTimeSec: project?.params.trim_start_sec ?? 0,
    });
  }, [project?.params.trim_start_sec, setPlayback]);

  const handleSeek = useCallback(
    (timeSec: number) => {
      const engine = engineRef.current;
      if (!engine) return;
      engine.seek(timeSec);
      setPlayback({ currentTimeSec: timeSec });
    },
    [setPlayback]
  );

  // Global keyboard shortcuts (Ctrl+Z, Ctrl+Y, Space)
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      const tag = target?.tagName ?? "";
      const isEditingText =
        tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable;

      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z") {
        if (isEditingText) return;
        ev.preventDefault();
        if (ev.shiftKey) {
          redo();
        } else {
          undo();
        }
        return;
      }

      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "y") {
        if (isEditingText) return;
        ev.preventDefault();
        redo();
        return;
      }

      if (ev.code === "Space" && !isEditingText) {
        ev.preventDefault();
        void handleTogglePlay();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [undo, redo, handleTogglePlay]);

  return (
    <div className="h-screen w-screen flex flex-col bg-[#0B0D12] text-[#F1F5F9] overflow-hidden">
      <TopBar />

      {errorBanner && (
        <div className="bg-[#EF4444]/15 border-b border-[#EF4444]/50 px-4 py-1.5 flex items-center justify-between text-xs text-[#FCA5A5] shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 text-[#EF4444] shrink-0" />
            <span className="truncate">{errorBanner}</span>
          </div>
          <button
            type="button"
            onClick={clearError}
            className="text-[#FCA5A5] hover:text-white ml-2"
            aria-label="Dismiss Error"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <div className="flex-1 flex min-h-0 overflow-hidden relative">
        <LeftSidebar />
        <CenterWorkspace onSeek={handleSeek} />

        {statusToast && (
          <div className="absolute bottom-4 right-4 z-40 bg-[#141821] border border-[#10B981]/50 text-[#F1F5F9] px-3 py-2 rounded-lg shadow-2xl flex items-center gap-2 text-xs pointer-events-none">
            <CheckCircle2 className="w-4 h-4 text-[#10B981] shrink-0" />
            <span>{statusToast}</span>
          </div>
        )}
      </div>

      <TransportBar onTogglePlay={() => void handleTogglePlay()} onStop={handleStop} />
    </div>
  );
};

export const App: React.FC = () => {
  return (
    <ProjectStoreProvider>
      <StudioShell />
    </ProjectStoreProvider>
  );
};

export default App;
