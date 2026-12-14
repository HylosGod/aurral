// Runs the user's own `beet` (bring-your-own-Beets).
//
// Self-contained: imports only Node built-ins and sibling files in this folder
// (type-only imports from ../metadata/types.ts are erased at build time), so the
// same code can be bundled into a stock Aurral API-1 plugin later.
//
// Two layers:
//  1. runReadOnlyBeet(): execFile (no shell) with a timeout, an output cap and a
//     hard allowlist of read-only Beets commands (version, config, ls, export,
//     stats). Discovery and the library-sync fallback only ever use this layer.
//  2. runBeetsJob(): tag-writing jobs (import, mbsync, fetchart...), limited to
//     the allowlist in jobs.ts, streamed to a per-run log. The fork service
//     runs one only after the user approved its dry-run preview.
//
// Command shape:  <beet> [-c <user config>] [-c <overlay.yaml>] <command> [args...]
//  - The user's own Beets config is never written.
//  - Dry run = Beets' --pretend flags; nothing moves or retags.

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { BeetLocation, BeetsConnectorSettings } from "./beetsConnector.ts";
import { assertJobArgs, buildBeetArgs, type BeetsJob } from "./jobs.ts";

export type ExecResult = { stdout: string; stderr: string };
export type ExecOptions = { env: NodeJS.ProcessEnv; timeoutMs: number; maxBuffer: number };
/** Injectable process runner, so tests never spawn a real `beet`. */
export type ExecFn = (
  file: string,
  args: readonly string[],
  options: ExecOptions,
) => Promise<ExecResult>;

export class BeetCommandError extends Error {
  readonly stderr: string;
  constructor(message: string, stderr = "") {
    super(message);
    this.name = "BeetCommandError";
    this.stderr = stderr;
  }
}

export const defaultExec: ExecFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer,
        windowsHide: true,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new BeetCommandError(`beet ${args.join(" ")} failed: ${error.message}`, stderr));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });

/** Beets commands that never write tags, files, config or library.db. */
export const READ_ONLY_BEET_COMMANDS: ReadonlySet<string> = new Set([
  "version",
  "config",
  "ls",
  "list",
  "export",
  "stats",
]);

// Global options that take a value and come before the command.
const GLOBAL_OPTIONS_WITH_VALUE = new Set([
  "-c",
  "--config",
  "-l",
  "--library",
  "-d",
  "--directory",
  "-p",
  "--plugins",
]);
// Options that would make an otherwise read-only command write something
// (`config -e` opens an editor, `export -o/--output/--append` writes a file).
// `-a` is --album for ls/export, so it is allowed.
const WRITING_OPTIONS = new Set(["-e", "--edit", "-o", "--output", "--append"]);

/** The Beets subcommand in argv (first positional after global options). */
export function beetCommandOf(args: readonly string[]) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (GLOBAL_OPTIONS_WITH_VALUE.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return null;
}

/** Throws unless argv runs a read-only Beets command with no writing options. */
export function assertReadOnlyBeetArgs(args: readonly string[]) {
  const command = beetCommandOf(args);
  if (!command || !READ_ONLY_BEET_COMMANDS.has(command)) {
    throw new BeetCommandError(
      `Refusing to run non-read-only Beets command: ${command ?? "(none)"}`,
    );
  }
  const writing = args.find(
    (arg) => WRITING_OPTIONS.has(arg) || /^--(edit|output|append)=/.test(arg),
  );
  if (writing) throw new BeetCommandError(`Refusing Beets option that writes: ${writing}`);
}

/** Environment for the user's Beets: their venv first on PATH, their config dir if set. */
export function beetsEnv(
  settings: BeetsConnectorSettings,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  const env: NodeJS.ProcessEnv = { ...baseEnv, PYTHONIOENCODING: "utf-8" };
  delete env.PYTHONHOME;
  // Container mode: Beets runs with the container's own environment.
  if (settings.mode === "container") return env;
  const venv = settings.venvPath.trim();
  if (venv) {
    const binDir = path.join(path.resolve(venv), process.platform === "win32" ? "Scripts" : "bin");
    env.VIRTUAL_ENV = path.resolve(venv);
    env.PATH = [binDir, baseEnv.PATH ?? ""].filter(Boolean).join(path.delimiter);
  }
  const userConfig = settings.userConfigPath.trim();
  if (userConfig && path.basename(userConfig) === "config.yaml") {
    env.BEETSDIR = path.dirname(path.resolve(userConfig));
  }
  return env;
}

/** `-c <user config>` when the user's config has a non-default file name (never in container mode). */
export function userConfigArgs(settings: BeetsConnectorSettings) {
  const userConfig = settings.userConfigPath.trim();
  if (settings.mode === "container") return [];
  if (!userConfig || path.basename(userConfig) === "config.yaml") return [];
  return ["-c", path.resolve(userConfig)];
}

export type ReadOnlyRunOptions = {
  settings: BeetsConnectorSettings;
  exec?: ExecFn;
  timeoutMs?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
};

/** Run a read-only Beets command. Anything else is refused before a process starts. */
export async function runReadOnlyBeet(
  location: BeetLocation,
  args: readonly string[],
  {
    settings,
    exec = defaultExec,
    timeoutMs = 20_000,
    maxBuffer = 8 * 1024 ** 2,
    env,
  }: ReadOnlyRunOptions,
) {
  const argv = [...userConfigArgs(settings), ...args];
  assertReadOnlyBeetArgs(argv);
  return exec(location.path, [...(location.prefixArgs ?? []), ...argv], {
    env: beetsEnv(settings, env),
    timeoutMs,
    maxBuffer,
  });
}

// ---------------------------------------------------------------------------
// Tag-writing jobs. Only the jobs in jobs.ts can run, each with its own fixed
// flags; queries and paths are checked so they can't smuggle options in. The
// caller (the fork service) only runs a job the user approved after a preview.

export type SpawnResult = { exitCode: number | null; signal: string | null };
/** Injectable streaming process runner, so tests never spawn a real `beet`. */
export type SpawnFn = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number; onOutput: (chunk: string) => void },
) => Promise<SpawnResult>;

export const defaultSpawn: SpawnFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, [...args], {
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => child.kill("SIGTERM"), options.timeoutMs);
    child.stdout.setEncoding("utf8").on("data", options.onOutput);
    child.stderr.setEncoding("utf8").on("data", options.onOutput);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      resolve({ exitCode, signal });
    });
  });

export type BeetsRunResult = {
  status: "ok" | "failed";
  exitCode: number | null;
  logPath: string;
  /** Last lines of output, for the UI. */
  tail: string[];
  argv: string[];
};

export type RunJobOptions = {
  settings: BeetsConnectorSettings;
  /** The overlay file as Aurral sees it (written by writeOverlayFile). */
  overlayPath: string;
  /** The overlay path as Beets sees it (container path in container mode). */
  overlayPathForBeets?: string;
  logPath: string;
  spawnFn?: SpawnFn;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

const SECRET_LINE = /(token|secret|api[_-]?key|password)\s*[:=]\s*\S+/gi;

/**
 * Run one allowlisted Beets job (dry run or real) and stream its output to a
 * per-run log (mode 0600). Throws before spawning anything if argv fails the
 * job allowlist.
 */
export async function runBeetsJob(
  location: BeetLocation,
  job: BeetsJob,
  {
    settings,
    overlayPath,
    overlayPathForBeets = overlayPath,
    logPath,
    spawnFn = defaultSpawn,
    env,
    timeoutMs = 6 * 3600_000,
  }: RunJobOptions,
): Promise<BeetsRunResult> {
  const jobArgs = buildBeetArgs(overlayPathForBeets, job);
  const argv = [...userConfigArgs(settings), ...jobArgs];
  assertJobArgs(job, jobArgs);
  fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(logPath, "a", 0o600);
  const tail: string[] = [];
  const write = (text: string) => {
    const clean = text.replace(SECRET_LINE, "$1: ***");
    fs.writeSync(fd, clean);
    tail.push(...clean.split(/\r?\n/).filter(Boolean));
    tail.splice(0, Math.max(0, tail.length - 40));
  };
  write(`$ beet ${argv.join(" ")}\n(overlay: ${overlayPath})\n`);
  try {
    const result = await spawnFn(location.path, [...(location.prefixArgs ?? []), ...argv], {
      env: beetsEnv(settings, env),
      timeoutMs,
      onOutput: write,
    });
    write(`\n[exit ${result.exitCode ?? result.signal ?? "?"}]\n`);
    return {
      status: result.exitCode === 0 ? "ok" : "failed",
      exitCode: result.exitCode,
      logPath,
      tail,
      argv,
    };
  } catch (error) {
    write(`\n[failed to start: ${error instanceof Error ? error.message : String(error)}]\n`);
    return { status: "failed", exitCode: null, logPath, tail, argv };
  } finally {
    fs.closeSync(fd);
  }
}
