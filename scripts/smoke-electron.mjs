import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const customBinary = process.argv[2] ? path.resolve(repoRoot, process.argv[2]) : null;
const isPackagedSmoke = Boolean(customBinary);

const distHtml = path.join(repoRoot, "dist", "index.html");
const mainJs = path.join(repoRoot, "dist-electron", "main.js");

if (!isPackagedSmoke) {
  if (!fs.existsSync(distHtml)) {
    throw new Error(`Missing ${distHtml}. Run "npm run build" first.`);
  }
  if (!fs.existsSync(mainJs)) {
    throw new Error(`Missing ${mainJs}. Run "npm run build" first.`);
  }
} else if (!fs.existsSync(customBinary)) {
  throw new Error(`Packaged executable not found: ${customBinary}`);
}

const executable = customBinary ?? require("electron");
const args = isPackagedSmoke ? ["--smoke-test"] : [repoRoot, "--smoke-test"];

function listNoteForgeProcesses() {
  if (process.platform !== "win32") return [];
  const psScript = `
    Get-CimInstance Win32_Process | Where-Object {
      if ($_.ProcessId -eq $PID) { return $false }
      $cmd = [string]$_.CommandLine;
      $name = [string]$_.Name;
      ($name -ieq 'noteforge-backend.exe') -or
      ($name -ieq 'NoteForge.exe' -and $cmd.ToLower().Contains('--smoke-test')) -or
      ($name -ieq 'python.exe' -and $cmd.ToLower().Contains('noteforge_backend.main:app')) -or
      ($name -ieq 'electron.exe' -and $cmd.ToLower().Contains('--smoke-test'))
    } | Select-Object ProcessId, Name, CommandLine | ConvertTo-Json -Compress
  `;
  const raw = execFileSync("powershell.exe", ["-NoProfile", "-Command", psScript], {
    encoding: "utf8",
    windowsHide: true,
  }).trim();

  if (!raw) return [];
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run() {
  console.log(`[smoke-electron] Launching: ${executable} ${args.join(" ")}`);

  const child = spawn(executable, args, {
    cwd: repoRoot,
    env: {
      ...process.env,
      NOTEFORGE_SMOKE_TEST: "1",
    },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (d) => {
    const text = d.toString("utf8");
    stdout += text;
    process.stdout.write(text);
  });
  child.stderr?.on("data", (d) => {
    const text = d.toString("utf8");
    stderr += text;
    process.stderr.write(text);
  });

  const timeoutMs = 40000;
  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        // ignore
      }
      reject(new Error(`Electron smoke test timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
  });

  if (exitCode !== 0) {
    throw new Error(`Electron exited with non-zero code ${exitCode}\n${stderr}`);
  }

  if (!stdout.includes("[smoke] PASS")) {
    throw new Error(`Expected "[smoke] PASS" marker in stdout.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
  }

  // Wait briefly for OS process table teardown and verify zero orphan processes remain
  await sleep(600);
  const leftovers = listNoteForgeProcesses();
  if (leftovers.length > 0) {
    throw new Error(
      `Orphaned NoteForge processes detected after exit: ${JSON.stringify(leftovers)}`
    );
  }

  console.log("[smoke-electron] Zero orphaned Python/Uvicorn/Backend/Electron processes verified.");
}

run().catch((err) => {
  console.error("[smoke-electron] FAILED:", err);
  process.exit(1);
});
