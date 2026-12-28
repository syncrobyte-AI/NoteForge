import { app, BrowserWindow, dialog, ipcMain, Menu } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getSidecarBaseUrl, startSidecar, stopSidecar, stopSidecarSync } from "./sidecar";

const IS_SMOKE_TEST =
  process.argv.includes("--smoke-test") || process.env.NOTEFORGE_SMOKE_TEST === "1";

const DEV_SERVER_URL = "http://127.0.0.1:5173";

let mainWindow: BrowserWindow | null = null;
let backendBaseUrl = "";
let quitRequested = false;

function getIconPath(): string {
  if (app.isPackaged) {
    const packagedIcon = path.join(process.resourcesPath, "icon.ico");
    if (fs.existsSync(packagedIcon)) return packagedIcon;
  }
  return path.resolve(__dirname, "..", "resources", "icon.ico");
}

function getDistIndexPath(): string {
  return path.resolve(__dirname, "..", "dist", "index.html");
}

async function isDevServerReachable(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: "HEAD",
      signal: AbortSignal.timeout(800),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildScorePrintHtml(title: string, subtitle: string, svgPages: string[]): string {
  const safeTitle = escapeHtml(title || "NoteForge Score");
  const safeSubtitle = escapeHtml(subtitle || "");
  const pagesMarkup = svgPages
    .map(
      (svg, idx) =>
        `<section class="score-page${idx > 0 ? " page-break" : ""}">${svg}</section>`
    )
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${safeTitle}</title>
<style>
  @page {
    size: letter portrait;
    margin: 0.45in;
  }
  * {
    box-sizing: border-box;
  }
  html, body {
    margin: 0;
    padding: 0;
    background: #ffffff;
    color: #0f172a;
    font-family: "Segoe UI", Arial, sans-serif;
  }
  .score-header {
    text-align: center;
    padding-bottom: 12px;
    margin-bottom: 14px;
    border-bottom: 1px solid #cbd5e1;
  }
  .score-title {
    margin: 0;
    font-size: 20px;
    font-weight: 700;
    letter-spacing: -0.01em;
  }
  .score-subtitle {
    margin: 4px 0 0;
    font-size: 12px;
    color: #475569;
  }
  .score-page {
    width: 100%;
    display: flex;
    justify-content: center;
  }
  .score-page svg {
    width: 100%;
    height: auto;
    max-width: 100%;
  }
  .page-break {
    page-break-before: always;
    margin-top: 16px;
  }
  .score-footer {
    margin-top: 18px;
    text-align: right;
    font-size: 9px;
    color: #64748b;
  }
</style>
</head>
<body>
  <header class="score-header">
    <h1 class="score-title">${safeTitle}</h1>
    ${safeSubtitle ? `<p class="score-subtitle">${safeSubtitle}</p>` : ""}
  </header>
  ${pagesMarkup}
  <footer class="score-footer">Engraved offline by NoteForge (SYNCROBYTE)</footer>
</body>
</html>`;
}

function registerIpcHandlers(): void {
  ipcMain.handle("noteforge:getBackendUrl", () => {
    return backendBaseUrl || getSidecarBaseUrl() || "";
  });

  ipcMain.handle("noteforge:openAudioFileDialog", async () => {
    const parent = mainWindow ?? undefined;
    const result = await dialog.showOpenDialog(parent as BrowserWindow, {
      title: "Import Audio or Video File",
      properties: ["openFile"],
      filters: [
        {
          name: "Audio & Video Files",
          extensions: ["wav", "mp3", "flac", "ogg", "m4a", "mp4"],
        },
        { name: "All Files", extensions: ["*"] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    const filePath = result.filePaths[0];
    return {
      filePath,
      name: path.basename(filePath),
    };
  });

  ipcMain.handle("noteforge:openProjectDialog", async () => {
    const parent = mainWindow ?? undefined;
    const result = await dialog.showOpenDialog(parent as BrowserWindow, {
      title: "Open NoteForge Project",
      properties: ["openFile"],
      filters: [
        { name: "NoteForge Project", extensions: ["noteforge", "json"] },
        { name: "All Files", extensions: ["*"] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    const filePath = result.filePaths[0];
    const content = await fs.promises.readFile(filePath, "utf8");
    return { filePath, content };
  });

  ipcMain.handle(
    "noteforge:saveFileDialog",
    async (
      _event,
      opts: {
        title: string;
        defaultPath: string;
        filters: { name: string; extensions: string[] }[];
      }
    ) => {
      const parent = mainWindow ?? undefined;
      const result = await dialog.showSaveDialog(parent as BrowserWindow, {
        title: opts.title,
        defaultPath: opts.defaultPath,
        filters: opts.filters,
      });
      if (result.canceled || !result.filePath) {
        return null;
      }
      return result.filePath;
    }
  );

  ipcMain.handle(
    "noteforge:writeBinaryFile",
    async (_event, filePath: string, base64Data: string) => {
      const buffer = Buffer.from(base64Data, "base64");
      await fs.promises.writeFile(filePath, buffer);
    }
  );

  ipcMain.handle(
    "noteforge:writeTextFile",
    async (_event, filePath: string, textData: string) => {
      await fs.promises.writeFile(filePath, textData, "utf8");
    }
  );

  ipcMain.handle(
    "noteforge:exportScorePdf",
    async (
      _event,
      opts: {
        filePath: string;
        title: string;
        subtitle: string;
        svgPages: string[];
      }
    ) => {
      const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "noteforge-pdf-"));
      const htmlPath = path.join(tmpDir, "score.html");
      const pdfWin = new BrowserWindow({
        show: false,
        width: 1024,
        height: 1320,
        backgroundColor: "#ffffff",
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });

      try {
        const html = buildScorePrintHtml(opts.title, opts.subtitle, opts.svgPages);
        await fs.promises.writeFile(htmlPath, html, "utf8");
        await pdfWin.loadFile(htmlPath);
        const pdfBuffer = await pdfWin.webContents.printToPDF({
          printBackground: false,
          pageSize: "Letter",
        });
        await fs.promises.writeFile(opts.filePath, pdfBuffer);
      } finally {
        if (!pdfWin.isDestroyed()) {
          pdfWin.destroy();
        }
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  );
}

async function createMainWindow(): Promise<BrowserWindow> {
  Menu.setApplicationMenu(null);

  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1100,
    minHeight: 720,
    title: "NoteForge",
    backgroundColor: "#0B0D12",
    icon: getIconPath(),
    show: !IS_SMOKE_TEST,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged,
    },
  });

  win.on("closed", () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  const rendererErrors: string[] = [];
  win.webContents.on("did-fail-load", (_e, code, desc) => {
    rendererErrors.push(`did-fail-load (${code}): ${desc}`);
  });
  win.webContents.on("render-process-gone", (_e, details) => {
    rendererErrors.push(`render-process-gone: ${details.reason}`);
  });
  win.webContents.on("console-message", (event) => {
    const level = (event as unknown as { level?: number }).level;
    const message = (event as unknown as { message?: string }).message ?? "";
    // level 3 = error in Electron console-message
    if (typeof level === "number" && level >= 3 && !message.includes("favicon.ico")) {
      rendererErrors.push(`console-error: ${message}`);
    }
  });

  if (app.isPackaged) {
    await win.loadFile(getDistIndexPath());
  } else if (process.env.VITE_DEV_SERVER_URL) {
    await win.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else if (IS_SMOKE_TEST) {
    await win.loadFile(getDistIndexPath());
  } else if (await isDevServerReachable(DEV_SERVER_URL)) {
    await win.loadURL(DEV_SERVER_URL);
  } else {
    await win.loadFile(getDistIndexPath());
  }

  if (IS_SMOKE_TEST) {
    const healthRes = await fetch(`${backendBaseUrl}/health`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!healthRes.ok) {
      throw new Error(`Smoke test /health failed with HTTP ${healthRes.status}`);
    }
    const healthJson = (await healthRes.json()) as { status?: string; engine_tier?: string };
    if (healthJson.status !== "ok") {
      throw new Error(`Unexpected /health payload: ${JSON.stringify(healthJson)}`);
    }

    const bridgeOk = await win.webContents.executeJavaScript(
      `(() => Boolean(
        window.noteforge &&
        typeof window.noteforge.getBackendUrl === "function" &&
        typeof window.noteforge.getDroppedFilePath === "function"
      ))()`
    );
    if (!bridgeOk) {
      throw new Error("Smoke test failed: window.noteforge preload bridge missing");
    }

    const rendererBackendUrl = (await win.webContents.executeJavaScript(
      `window.noteforge.getBackendUrl()`
    )) as string;
    if (rendererBackendUrl !== backendBaseUrl) {
      throw new Error(
        `Smoke test failed: expected backend URL ${backendBaseUrl}, got ${rendererBackendUrl}`
      );
    }

    if (rendererErrors.length > 0) {
      throw new Error(`Smoke test renderer errors:\n${rendererErrors.join("\n")}`);
    }

    console.log(
      `[smoke] PASS health=ok engine="${healthJson.engine_tier ?? "unknown"}" url=${backendBaseUrl}`
    );
  }

  return win;
}

async function handleGracefulShutdown(): Promise<void> {
  if (quitRequested) return;
  quitRequested = true;
  await stopSidecar();
}

process.on("SIGINT", () => {
  stopSidecarSync();
  app.exit(0);
});

process.on("SIGTERM", () => {
  stopSidecarSync();
  app.exit(0);
});

process.on("uncaughtException", (err) => {
  console.error("[main] uncaughtException:", err);
  stopSidecarSync();
  app.exit(1);
});

app.on("before-quit", (event) => {
  if (!quitRequested) {
    event.preventDefault();
    void handleGracefulShutdown().finally(() => {
      app.quit();
    });
  }
});

app.on("will-quit", () => {
  stopSidecarSync();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.whenReady().then(async () => {
  try {
    registerIpcHandlers();
    const sidecar = await startSidecar();
    backendBaseUrl = sidecar.baseUrl;
    mainWindow = await createMainWindow();

    if (IS_SMOKE_TEST) {
      await handleGracefulShutdown();
      app.quit();
    }
  } catch (err) {
    console.error("[main] Fatal startup error:", err);
    stopSidecarSync();
    if (!IS_SMOKE_TEST) {
      dialog.showErrorBox(
        "NoteForge Startup Error",
        err instanceof Error ? err.message : String(err)
      );
    }
    app.exit(1);
  }
});
