// Public surface of the reusable Beets core (bring-your-own-Beets).
//
// Everything exported here imports only Node built-ins and files in this folder
// (plus erased type-only imports from ../metadata/types.ts), so it can be
// bundled as-is into a stock Aurral API-1 plugin (plugins/<id>/index.js). The
// import boundary is enforced by .tests/fork-beets-core.test.ts.

export {
  DEFAULT_BEETS_CONNECTOR_SETTINGS,
  beetCandidates,
  detectBeetExecutable,
  discoverBeets,
  discoveryCacheKey,
  configFacts,
  parseBeetConfigList,
  parseBeetConfigPlugins,
  parseBeetConfigScalar,
  parseBeetVersionOutput,
  probeInstalledPlugins,
  readConfigFromDisk,
  scanBeetsplugFolders,
  toContainerPath,
  toHostPath,
  type BeetLocation,
  type BeetsConnectorMode,
  type BeetsConnectorSettings,
  type ContainerPathMapping,
  type InstalledPlugins,
  type BeetsDiscovery,
  type BeetsProbe,
} from "./beetsConnector.ts";
export {
  KNOWN_BEETS_PLUGINS,
  describeBeetsPlugin,
  groupBeetsPlugins,
  providerPlugins,
  type BeetsPluginInfo,
  type BeetsPluginKind,
} from "./pluginCatalog.ts";
export {
  readBeetsLibraryDb,
  readBeetsLibraryViaCli,
  BEETS_ALBUM_FIELDS,
  BEETS_EXTRA_ITEM_FIELDS,
  type BeetsItem,
  type LibraryReadResult,
} from "./libraryReader.ts";
export {
  READ_ONLY_BEET_COMMANDS,
  assertReadOnlyBeetArgs,
  runBeetsJob,
  runReadOnlyBeet,
  type BeetsRunResult,
  type ExecFn,
  type SpawnFn,
} from "./runner.ts";
export {
  BEETS_JOBS,
  BEETS_JOB_KINDS,
  BeetsJobError,
  MAINTENANCE_STEPS,
  assertJobArgs,
  buildBeetArgs,
  isBeetsJobKind,
  jobPlugin,
  maintenanceStepKinds,
  previewArgs,
  type BeetsJob,
  type BeetsJobKind,
} from "./jobs.ts";
export {
  buildBeetsOverlay,
  redactBeetsConfig,
  toYaml,
  writeOverlayFile,
  type BeetsConfig,
  type CleanupSelections,
} from "./beetsConfig.ts";
export { DEFAULT_BEETS_SCHEDULE, isInRunWindow, type BeetsSchedule } from "./scheduler.ts";
export {
  mapPath,
  planOutsideIndexSync,
  type PathMapping,
  type SyncPlan,
  type SyncSummary,
} from "./syncPlan.ts";
