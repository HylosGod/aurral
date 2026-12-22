// Local Beets connector: BRING YOUR OWN BEETS.
//
// The fork does not bundle, pin, or install Beets. Each user points Aurral at
// their own Beets, in one of four modes:
//
//  - auto:       explicit beet path -> PATH -> ~/.local/bin -> venv (first that exists)
//  - executable: an explicit `beet` path. It may be a wrapper script, e.g. one
//                that runs `podman exec plex beet "$@"`; Aurral just executes it.
//  - container:  Aurral runs `<runtime> exec <container> beet ...` itself
//                (runtime = podman or docker). Paths Beets prints are container
//                paths; `containerPathMappings` turns them into host paths.
//  - mountOnly:  no `beet` is run at all. Aurral reads the Beets config folder
//                it can see on disk (config.yaml + library.db), read-only.
//
// Discovery runs only `beet version` and, when enabled, `beet config` (both
// read-only, through runner.ts). Installed-but-not-enabled plugins (e.g.
// discogs) come from two optional, read-only sources: a scan of the beetsplug
// folders in the user's venv, and `beet -p <candidates> version`, which loads
// extra plugins for that one invocation only and writes nothing.
//
// Self-contained: Node built-ins and sibling files only (see runner.ts).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KNOWN_BEETS_PLUGINS } from "./pluginCatalog.ts";
import { runReadOnlyBeet, type ExecFn } from "./runner.ts";

export type BeetsConnectorMode = "auto" | "executable" | "container" | "mountOnly";

export type ContainerPathMapping = { from: string; to: string };

export type BeetsConnectorSettings = {
  mode: BeetsConnectorMode;
  /** Explicit path to the user's `beet` executable or wrapper script. Empty = auto-detect. */
  beetPath: string;
  /** A Python venv the user keeps their Beets in, e.g. ~/venvs/my-beets. Empty = skip. */
  venvPath: string;
  /** Explicit path to the user's own Beets config (read-only for Aurral). Empty = let Beets find it. */
  userConfigPath: string;
  /** Read `beet config` too, to show the user's effective settings in the UI. */
  readEffectiveConfig: boolean;
  /** container mode: podman or docker (a bare name looked up on PATH, or a full path). */
  containerRuntime: string;
  /** container mode: the container that has Beets, e.g. "plex". */
  containerName: string;
  /** container mode / mountOnly: container path -> host path (e.g. /beets/config -> /mnt/big_d/Beets/config). */
  containerPathMappings: ContainerPathMapping[];
  /** mountOnly: the Beets config folder Aurral can read (holds config.yaml and usually library.db). */
  mountConfigDir: string;
  /** Also run `beet -p <known plugins> version` to find installed-but-disabled plugins. Read-only. */
  probeInstalledPlugins: boolean;
};

export const DEFAULT_BEETS_CONNECTOR_SETTINGS: BeetsConnectorSettings = {
  mode: "auto",
  beetPath: "",
  venvPath: "",
  userConfigPath: "",
  readEffectiveConfig: false,
  containerRuntime: "podman",
  containerName: "",
  containerPathMappings: [],
  mountConfigDir: "",
  probeInstalledPlugins: false,
};

export type BeetLocation = {
  /** The program that is executed (beet, a wrapper, or the container runtime). */
  path: string;
  foundVia: "setting" | "PATH" | "localBin" | "venv" | "container";
  /** Arguments placed before Beets' own argv, e.g. ["exec", "plex", "beet"]. */
  prefixArgs?: string[];
  /** Set for container mode, so the UI can say where Beets runs. */
  container?: string;
};

function isExecutableFile(candidate: string) {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const EXE = process.platform === "win32" ? "beet.exe" : "beet";

/** Candidate `beet` locations in priority order, without checking existence. */
export function beetCandidates(
  settings: BeetsConnectorSettings,
  env: NodeJS.ProcessEnv = process.env,
) {
  const candidates: BeetLocation[] = [];
  if (settings.beetPath.trim())
    candidates.push({ path: path.resolve(settings.beetPath.trim()), foundVia: "setting" });
  if (settings.mode === "executable") return candidates;
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (dir) candidates.push({ path: path.join(dir, EXE), foundVia: "PATH" });
  }
  candidates.push({ path: path.join(os.homedir(), ".local", "bin", EXE), foundVia: "localBin" });
  if (settings.venvPath.trim()) {
    const venv = path.resolve(settings.venvPath.trim());
    const binDir = process.platform === "win32" ? "Scripts" : "bin";
    candidates.push({ path: path.join(venv, binDir, EXE), foundVia: "venv" });
  }
  return candidates;
}

/** A program name on PATH, or an explicit path, if it is executable. */
export function resolveProgram(program: string, env: NodeJS.ProcessEnv = process.env) {
  const name = program.trim();
  if (!name) return null;
  if (name.includes("/") || name.includes("\\"))
    return isExecutableFile(path.resolve(name)) ? path.resolve(name) : null;
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (dir && isExecutableFile(path.join(dir, name))) return path.join(dir, name);
  }
  return null;
}

const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function containerLocation(settings: BeetsConnectorSettings, env: NodeJS.ProcessEnv) {
  const name = settings.containerName.trim();
  if (!CONTAINER_NAME.test(name)) return null;
  const runtime = resolveProgram(settings.containerRuntime || "podman", env);
  if (!runtime) return null;
  return {
    path: runtime,
    foundVia: "container" as const,
    prefixArgs: ["exec", name, "beet"],
    container: name,
  };
}

/** First reachable `beet` for the chosen mode, or null (mountOnly never runs one). */
export function detectBeetExecutable(
  settings: BeetsConnectorSettings,
  env: NodeJS.ProcessEnv = process.env,
): BeetLocation | null {
  if (settings.mode === "mountOnly") return null;
  if (settings.mode === "container") return containerLocation(settings, env);
  return (
    beetCandidates(settings, env).find((candidate) => isExecutableFile(candidate.path)) ?? null
  );
}

export type BeetsProbe = {
  /** e.g. "2.5.1"; null if the output could not be parsed. */
  version: string | null;
  /** Plugins Beets loaded, sorted as printed. */
  plugins: string[];
  pythonVersion: string | null;
  warnings: string[];
};

/** Parse `beet version` stdout (beets 2.x prints "beets version X", "Python version Y", "plugins: a, b" | "no plugins loaded"). */
export function parseBeetVersionOutput(stdout: string): BeetsProbe {
  const probe: BeetsProbe = { version: null, plugins: [], pythonVersion: null, warnings: [] };
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    const beetsMatch = /^beets version (\S+)/i.exec(line);
    const pythonMatch = /^Python version (\S+)/i.exec(line);
    const pluginsMatch = /^plugins:\s*(.*)$/i.exec(line);
    if (beetsMatch) probe.version = beetsMatch[1] ?? null;
    else if (pythonMatch) probe.pythonVersion = pythonMatch[1] ?? null;
    else if (pluginsMatch) {
      probe.plugins = (pluginsMatch[1] ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean);
    }
  }
  if (!probe.version)
    probe.warnings.push("Could not read the Beets version from `beet version` output.");
  return probe;
}

const unquote = (value: string) => value.trim().replace(/^["']|["']$/g, "");

/**
 * A top-level YAML list from `beet config` or a config file, e.g. `plugins`.
 * Handles inline `[a, b]`, a space-separated string (`plugins: a b`, which
 * Beets accepts), and block lists at any indent, including Beets' own
 * zero-indent dump style (`plugins:\n- musicbrainz`).
 */
export function parseBeetConfigList(yamlText: string, key: string): string[] {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lines = yamlText.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((line) => new RegExp(`^${escaped}:(\\s|$)`).test(line));
  if (start < 0) return [];
  const rest = (lines[start] ?? "")
    .slice(key.length + 1)
    .replace(/\s+#.*$/, "")
    .trim();
  if (rest.startsWith("[")) {
    return rest
      .replace(/^\[|\]$/g, "")
      .split(",")
      .map(unquote)
      .filter(Boolean);
  }
  if (rest) return rest.split(/\s+/).map(unquote).filter(Boolean);
  const items: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const item = /^\s*-\s+(.+?)\s*(?:#.*)?$/.exec(line);
    if (!item) break;
    items.push(unquote(item[1] ?? ""));
  }
  return items.filter(Boolean);
}

/** Read the top-level `plugins:` list from `beet config` YAML output, as a cross-check. */
export function parseBeetConfigPlugins(yamlText: string): string[] {
  return parseBeetConfigList(yamlText, "plugins");
}

/** A top-level scalar from `beet config` YAML (e.g. `library`, `directory`). */
export function parseBeetConfigScalar(yamlText: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^${escaped}:[ \\t]*(.+?)[ \\t]*$`, "m").exec(yamlText);
  const value = match?.[1]?.replace(/\s+#.*$/, "");
  const cleaned = value ? unquote(value) : "";
  return cleaned && !cleaned.startsWith("[") ? cleaned : null;
}

const expandHome = (value: string) =>
  value === "~" || value.startsWith("~/") ? path.join(os.homedir(), value.slice(1)) : value;

/** Container path -> host path through the longest matching mapping. */
export function toHostPath(value: string, mappings: readonly ContainerPathMapping[]) {
  const match = mappings
    .filter(
      ({ from }) => from && (value === from || value.startsWith(`${from.replace(/\/$/, "")}/`)),
    )
    .sort((a, b) => b.from.length - a.from.length)[0];
  if (!match) return value;
  return match.to.replace(/\/$/, "") + value.slice(match.from.replace(/\/$/, "").length);
}

/** Host path -> container path (reverse mapping), or null when no mapping covers it. */
export function toContainerPath(value: string, mappings: readonly ContainerPathMapping[]) {
  const match = mappings
    .filter(({ to }) => to && (value === to || value.startsWith(`${to.replace(/\/$/, "")}/`)))
    .sort((a, b) => b.to.length - a.to.length)[0];
  if (!match) return null;
  return match.from.replace(/\/$/, "") + value.slice(match.to.replace(/\/$/, "").length);
}

export type InstalledPlugins = {
  /** Plugins found installed (loaded ones included). */
  installed: string[];
  /** Installed but not enabled in the user's config. */
  notEnabled: string[];
  via: ("beetsplugFolder" | "pluginProbe")[];
  warnings: string[];
};

export type BeetsDiscovery = {
  mode: BeetsConnectorMode;
  location: BeetLocation | null;
  probe: BeetsProbe | null;
  /** Plugins listed in the user's own config (only when the config was read). */
  configuredPlugins: string[];
  /** `disabled_plugins` from the user's config. */
  disabledPlugins: string[];
  installed: InstalledPlugins | null;
  /** Beets library.db path as Aurral can open it (container paths mapped to host). */
  libraryDbPath: string | null;
  /** Beets music directory as Aurral sees it. */
  musicDirectory: string | null;
  /** Same, as Beets itself prints it (container path in container mode). */
  beetsLibraryDbPath: string | null;
  beetsMusicDirectory: string | null;
  checkedAt: number;
  error: string | null;
};

export type DiscoverOptions = {
  exec?: ExecFn;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Override the beetsplug scan (tests). */
  listDir?: (dir: string) => string[];
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

type ConfigFacts = {
  configuredPlugins: string[];
  disabledPlugins: string[];
  libraryDbPath: string | null;
  musicDirectory: string | null;
  beetsLibraryDbPath: string | null;
  beetsMusicDirectory: string | null;
};

const NO_CONFIG: ConfigFacts = {
  configuredPlugins: [],
  disabledPlugins: [],
  libraryDbPath: null,
  musicDirectory: null,
  beetsLibraryDbPath: null,
  beetsMusicDirectory: null,
};

/** Facts from config YAML text. `baseDir` resolves relative paths; mappings turn container paths into host paths. */
export function configFacts(
  yamlText: string,
  settings: BeetsConnectorSettings,
  baseDir: string | null,
): ConfigFacts {
  const text = yamlText.replace(/[ \t]+#.*$/gm, "");
  const library = parseBeetConfigScalar(text, "library");
  const directory = parseBeetConfigScalar(text, "directory");
  const resolve = (value: string | null) => {
    if (!value) return null;
    const expanded = expandHome(value);
    return path.isAbsolute(expanded) ? expanded : path.resolve(baseDir ?? process.cwd(), expanded);
  };
  const beetsLibrary = resolve(library);
  const beetsDirectory = resolve(directory);
  const host = (value: string | null) =>
    value ? toHostPath(value, settings.containerPathMappings) : null;
  return {
    configuredPlugins: parseBeetConfigPlugins(text),
    disabledPlugins: parseBeetConfigList(text, "disabled_plugins"),
    libraryDbPath: host(beetsLibrary),
    musicDirectory: host(beetsDirectory),
    beetsLibraryDbPath: beetsLibrary,
    beetsMusicDirectory: beetsDirectory,
  };
}

async function readConfig(
  location: BeetLocation,
  settings: BeetsConnectorSettings,
  options: DiscoverOptions,
) {
  const { stdout } = await runReadOnlyBeet(location, ["config"], {
    settings,
    exec: options.exec,
    env: options.env,
  });
  return configFacts(stdout, settings, null);
}

function readFileText(file: string) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * Read a Beets config file straight off disk, read-only (mountOnly mode, or no
 * `beet` reachable). In mountOnly mode a library path the host cannot see falls
 * back to <config dir>/library.db, Beets' default name.
 */
export function readConfigFromDisk(settings: BeetsConnectorSettings) {
  const dir = settings.mountConfigDir.trim();
  const userConfig = settings.userConfigPath.trim();
  const userFile = userConfig ? path.resolve(expandHome(userConfig)) : null;
  const file = dir ? path.join(path.resolve(expandHome(dir)), "config.yaml") : userFile;
  if (!file) return null;
  const yamlText = readFileText(file);
  if (yamlText === null) return null;
  const facts = configFacts(yamlText, settings, path.dirname(file));
  const fallbackDb = path.join(path.dirname(file), "library.db");
  if (
    dir &&
    (!facts.libraryDbPath || !fs.existsSync(facts.libraryDbPath)) &&
    fs.existsSync(fallbackDb)
  )
    facts.libraryDbPath = fallbackDb;
  return { file, facts };
}

function sitePackagesDirs(venv: string, listDir: (dir: string) => string[]) {
  const lib = path.join(venv, "lib");
  return listDir(lib)
    .filter((name) => /^python\d/.test(name))
    .map((name) => path.join(lib, name, "site-packages", "beetsplug"))
    .concat(path.join(venv, "Lib", "site-packages", "beetsplug"));
}

const defaultListDir = (dir: string) => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

/** Plugin module names in the venv's beetsplug folders (e.g. discogs.py, lastgenre/). */
export function scanBeetsplugFolders(venvPath: string, listDir = defaultListDir) {
  if (!venvPath.trim()) return [];
  const names = new Set<string>();
  for (const dir of sitePackagesDirs(path.resolve(venvPath.trim()), listDir)) {
    for (const entry of listDir(dir)) {
      const name = entry.replace(/\.py$/, "");
      if (/^[a-z][a-z0-9_]*$/.test(name) && !name.startsWith("_")) names.add(name);
    }
  }
  return [...names].sort();
}

/**
 * Ask Beets which candidate plugins load, without enabling them anywhere:
 * `beet -p a,b,c version` loads them for this one read-only run. Beets refuses
 * the whole run when one name is missing, so on failure each candidate is tried
 * alone (bounded by the catalog size).
 */
export async function probeInstalledPlugins(
  location: BeetLocation,
  settings: BeetsConnectorSettings,
  candidates: readonly string[],
  options: DiscoverOptions = {},
) {
  const run = async (names: readonly string[]) => {
    const { stdout } = await runReadOnlyBeet(location, ["-p", names.join(","), "version"], {
      settings,
      exec: options.exec,
      env: options.env,
    });
    return parseBeetVersionOutput(stdout).plugins;
  };
  if (candidates.length === 0) return [];
  try {
    return await run(candidates);
  } catch {
    const found: string[] = [];
    for (const name of candidates) {
      try {
        found.push(...(await run([name])).filter((plugin) => plugin === name));
      } catch {
        // Not installed.
      }
    }
    return found;
  }
}

async function findInstalledPlugins(
  location: BeetLocation | null,
  settings: BeetsConnectorSettings,
  loaded: readonly string[],
  options: DiscoverOptions,
): Promise<InstalledPlugins | null> {
  const fromFolder = scanBeetsplugFolders(settings.venvPath, options.listDir);
  const wantProbe = Boolean(location) && settings.probeInstalledPlugins;
  if (fromFolder.length === 0 && !wantProbe) return null;
  const via: InstalledPlugins["via"] = [];
  const warnings: string[] = [];
  const installed = new Set(loaded);
  if (fromFolder.length) {
    via.push("beetsplugFolder");
    fromFolder.forEach((name) => installed.add(name));
  }
  if (location && wantProbe) {
    const candidates = KNOWN_BEETS_PLUGINS.filter((name) => !loaded.includes(name));
    try {
      (await probeInstalledPlugins(location, settings, candidates, options)).forEach((name) =>
        installed.add(name),
      );
      via.push("pluginProbe");
    } catch (error) {
      warnings.push(`Plugin probe failed: ${errorText(error)}`);
    }
  }
  const list = [...installed].sort();
  return {
    installed: list,
    notEnabled: list.filter((name) => !loaded.includes(name)),
    via,
    warnings,
  };
}

function discoverFromDisk(settings: BeetsConnectorSettings, now: () => number): BeetsDiscovery {
  const base = { mode: settings.mode, location: null, installed: null, checkedAt: now() };
  const fromDisk = readConfigFromDisk(settings);
  if (!fromDisk) {
    const error =
      settings.mode === "mountOnly"
        ? "Mount-only mode: no config.yaml readable in the Beets config folder."
        : "No `beet` executable found.";
    return { ...base, ...NO_CONFIG, probe: null, error };
  }
  const plugins = fromDisk.facts.configuredPlugins.filter(
    (name) => !fromDisk.facts.disabledPlugins.includes(name),
  );
  return {
    ...base,
    ...fromDisk.facts,
    probe: {
      version: null,
      pythonVersion: null,
      plugins,
      warnings: [
        settings.mode === "mountOnly"
          ? "Mount-only mode: plugins come from your Beets config file and aren't confirmed loaded."
          : "No `beet` executable reachable; plugins come from your Beets config file and aren't confirmed loaded.",
      ],
    },
    error: null,
  };
}

/**
 * Find the user's Beets and read what it loaded. Runs only `beet version` and,
 * when enabled, `beet config` and `beet -p <plugins> version` (all read-only).
 * Never throws: failures land in `error` so the settings page can show them.
 */
export async function discoverBeets(
  settings: BeetsConnectorSettings,
  options: DiscoverOptions = {},
): Promise<BeetsDiscovery> {
  const now = options.now ?? Date.now;
  const location = detectBeetExecutable(settings, options.env);
  if (!location) {
    const result = discoverFromDisk(settings, now);
    if (settings.mode === "container" && result.error)
      result.error = "Container mode: set a container name and make sure podman/docker is on PATH.";
    return result;
  }
  try {
    const { stdout } = await runReadOnlyBeet(location, ["version"], {
      settings,
      exec: options.exec,
      env: options.env,
    });
    const probe = parseBeetVersionOutput(stdout);
    const config = settings.readEffectiveConfig
      ? await readConfig(location, settings, options)
      : NO_CONFIG;
    const installed = await findInstalledPlugins(location, settings, probe.plugins, options);
    return {
      mode: settings.mode,
      location,
      probe,
      ...config,
      installed,
      checkedAt: now(),
      error: null,
    };
  } catch (error) {
    return {
      mode: settings.mode,
      location,
      probe: null,
      ...NO_CONFIG,
      installed: null,
      checkedAt: now(),
      error: errorText(error),
    };
  }
}

/** Cache key so repeated settings-page loads don't respawn Beets: path + mtime + settings. */
export function discoveryCacheKey(settings: BeetsConnectorSettings, location: BeetLocation | null) {
  let mtime = 0;
  try {
    if (location) mtime = fs.statSync(location.path).mtimeMs;
  } catch {
    mtime = -1;
  }
  return JSON.stringify([settings, location?.path ?? null, location?.prefixArgs ?? null, mtime]);
}
