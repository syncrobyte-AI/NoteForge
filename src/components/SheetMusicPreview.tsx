import React, { useEffect, useRef, useState } from "react";
import { OpenSheetMusicDisplay } from "opensheetmusicdisplay";
import { FileText, ZoomIn, ZoomOut } from "lucide-react";
import { useProjectStore } from "../store/useProjectStore";

export const SheetMusicPreview: React.FC = () => {
  const { project, registerScoreSvgGetter } = useProjectStore();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const osmdRef = useRef<OpenSheetMusicDisplay | null>(null);
  const [zoom, setZoom] = useState<number>(0.85);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);

  // Register SVG serializer for Electron PDF export
  useEffect(() => {
    registerScoreSvgGetter(() => {
      const el = containerRef.current;
      if (!el) return [];
      const svgs = Array.from(el.querySelectorAll("svg"));
      return svgs.map((svg) => {
        const clone = svg.cloneNode(true) as SVGElement;
        if (!clone.getAttribute("xmlns")) {
          clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
        }
        return clone.outerHTML;
      });
    });
  }, [registerScoreSvgGetter]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !project?.musicxml) {
      if (el) el.innerHTML = "";
      return;
    }

    let cancelled = false;
    const renderScore = async () => {
      setRendering(true);
      setRenderError(null);
      try {
        if (!osmdRef.current) {
          osmdRef.current = new OpenSheetMusicDisplay(el, {
            autoResize: true,
            backend: "svg",
            drawTitle: true,
            drawSubtitle: false,
            drawComposer: false,
            drawCredits: false,
            drawingParameters: "default",
          });
        }
        await osmdRef.current.load(project.musicxml);
        if (cancelled) return;
        osmdRef.current.Zoom = zoom;
        osmdRef.current.render();
      } catch (err) {
        if (!cancelled) {
          setRenderError(
            err instanceof Error ? err.message : "Failed to render MusicXML score"
          );
        }
      } finally {
        if (!cancelled) {
          setRendering(false);
        }
      }
    };

    void renderScore();

    return () => {
      cancelled = true;
    };
  }, [project?.musicxml, zoom]);

  return (
    <div className="flex flex-col h-full bg-[#0B0D12] overflow-hidden">
      {/* Toolbar */}
      <div className="h-8 shrink-0 bg-[#141821] border-b border-[#1E2533] px-3 flex items-center justify-between text-[11px]">
        <div className="flex items-center gap-2.5">
          <span className="font-semibold text-[#F1F5F9] flex items-center gap-1.5">
            <FileText className="w-3.5 h-3.5 text-[#7C5CFC]" />
            Sheet Music Preview
          </span>
          {project && (
            <span className="text-[10px] font-mono text-[#94A3B8]">
              {project.key} • {project.time_signature} • {Math.round(project.bpm)} BPM
            </span>
          )}
          {rendering && (
            <span className="text-[10px] text-[#00D4FF] animate-pulse">Engraving...</span>
          )}
        </div>

        <div className="flex items-center gap-1 bg-[#0B0D12] border border-[#1E2533] rounded px-1.5 py-0.5">
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(0.45, Number((z - 0.1).toFixed(2))))}
            className="text-[#94A3B8] hover:text-[#F1F5F9]"
            title="Zoom Out Score"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="font-mono text-[10px] text-[#94A3B8] w-10 text-center">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(1.6, Number((z + 0.1).toFixed(2))))}
            className="text-[#94A3B8] hover:text-[#F1F5F9]"
            title="Zoom In Score"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Crisp White Score Card */}
      <div className="flex-1 overflow-auto p-4 bg-[#0B0D12]">
        {renderError ? (
          <div className="max-w-lg mx-auto mt-8 p-4 rounded-lg bg-[#141821] border border-[#EF4444]/50 text-xs text-[#EF4444]">
            {renderError}
          </div>
        ) : (
          <div className="mx-auto max-w-4xl bg-white text-slate-900 rounded-lg shadow-2xl border border-[#1E2533] p-5 min-h-[320px]">
            <div ref={containerRef} className="w-full" />
          </div>
        )}
      </div>
    </div>
  );
};
