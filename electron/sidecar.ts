import { app } from "electron";
import { ChildProcess, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export interface SidecarHandle {
  port: number;
  baseUrl: string;
  pid: number;
}

const HEALTH_POLL_INTERVAL_MS = 150;
const HEALTH_TIMEOUT_MS = 25000;
const MAX_LOG_LINES = 80;

let activeChild: ChildProcess | null = null;
let activePort: number | null = null;
let isShuttingDown = false;
const logBuffer: string[] = [];

function appendLog(chunk: Buffer | string): void {
  const lines = chunk
    .toString("utf8")
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  for (const line of lines) {
    logBuffer.push(line);
    if (logBuffer.length > MAX_LOG_LINES) {
      logBuffer.shift();
    }
  }
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to bind ephemeral localhost port")));
        return;
      }
      const port = address.port;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollHealth(
  baseUrl: string,
  child: ChildProcess,
  exitState: { exited: boolean; code: number | null; signal: NodeJS.Signals | null }
): Promise<void> {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  const healthUrl = `${baseUrl}/health`;

  while (Date.now() < deadline) {
    if (exitState.exited) {
      const tail = logBuffer.slice(-20).join("\n");
      throw new Error(
        `Backend process exited prematurely (code=${exitState.code}, signal=${exitState.signal}).\n${tail}`
      );
    }

    try {
      const res = await fetch(healthUrl, {
        method: "GET",
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) {
        return;
      }
    } catch {
      // Backend still starting up
    }

    await sleep(HEALTH_POLL_INTERVAL_MS);
  }

  const tail = logBuffer.slice(-20).join("\n");
  throw new Error(`Timed out after ${HEALTH_TIMEOUT_MS}ms waiting for ${healthUrl}\n${tail}`);
}

function forceKillTreeSync(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;

  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      // Process may already have exited
    }
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Ignore if already dead
    }
  }
}

export async function startSidecar(): Promise<SidecarHandle> {
  if (activeChild && activePort !== null && !activeChild.killed) {
    return {
      port: activePort,
      baseUrl: `http://127.0.0.1:${activePort}`,
      pid: activeChild.pid ?? 0,
    };
  }

  isShuttingDown = false;
  logBuffer.length = 0;

  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  let command: string;
  let args: string[];
  let cwd: string;
  let ffmpegPath: string;

  if (app.isPackaged) {
    command = path.join(process.resourcesPath, "backend", "noteforge-backend.exe");
    args = ["--host", "127.0.0.1", "--port", String(port)];
    cwd = path.dirname(command);
    ffmpegPath = path.join(process.resourcesPath, "bin", "ffmpeg.exe");
  } else {
    const repoRoot = path.resolve(__dirname, "..");
    command = path.join(repoRoot, ".venv", "Scripts", "python.exe");
    args = [
      "-m",
      "uvicorn",
      "noteforge_backend.main:app",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
    ];
    cwd = path.join(repoRoot, "backend");
    ffmpegPath = path.join(repoRoot, "resources", "bin", "ffmpeg.exe");
  }

  if (!fs.existsSync(command)) {
    throw new Error(`NoteForge backend executable not found at: ${command}`);
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONUNBUFFERED: "1",
  };
  if (fs.existsSync(ffmpegPath)) {
    env.NOTEFORGE_FFMPEG_PATH = ffmpegPath;
  }

  const child = spawn(command, args, {
    cwd,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (!child.pid) {
    throw new Error(`Failed to spawn backend process: ${command}`);
  }

  activeChild = child;
  activePort = port;

  const exitState = {
    exited: false,
    code: null as number | null,
    signal: null as NodeJS.Signals | null,
  };

  child.stdout?.on("data", appendLog);
  child.stderr?.on("data", appendLog);
  child.on("exit", (code, signal) => {
    exitState.exited = true;
    exitState.code = code;
    exitState.signal = signal;
    if (activeChild === child) {
      activeChild = null;
      activePort = null;
    }
  });

  try {
    await pollHealth(baseUrl, child, exitState);
  } catch (err) {
    stopSidecarSync();
    throw err;
  }

  return {
    port,
    baseUrl,
    pid: child.pid,
  };
}

export async function stopSidecar(): Promise<void> {
  const child = activeChild;
  const port = activePort;
  if (!child || isShuttingDown) {
    return;
  }

  isShuttingDown = true;
  const pid = child.pid;

  if (port !== null) {
    try {
      await fetch(`http://127.0.0.1:${port}/internal/shutdown`, {
        method: "POST",
        signal: AbortSignal.timeout(500),
      });
    } catch {
      // Fall through to guaranteed taskkill
    }
    await sleep(120);
  }

  if (pid) {
    forceKillTreeSync(pid);
  }

  activeChild = null;
  activePort = null;
}

export function stopSidecarSync(): void {
  const child = activeChild;
  if (!child) return;

  isShuttingDown = true;
  const pid = child.pid;
  if (pid) {
    forceKillTreeSync(pid);
  }
  activeChild = null;
  activePort = null;
}

export function getSidecarBaseUrl(): string | null {
  return activePort !== null ? `http://127.0.0.1:${activePort}` : null;
}
