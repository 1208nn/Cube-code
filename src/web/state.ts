import * as vscode from "vscode";
import type { BackendConfig, BucketRef } from "./types";

// #region Multi-backend configuration

/** Stable, URL-safe backend id derived from the URL (name-independent). */
export const backendIdFromUrl = (url: string): string => {
  const normalized = url.trim().replace(/\/+$/, "");
  let fnv = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++)
    fnv = Math.imul(fnv ^ normalized.charCodeAt(i), 0x01000193);
  return (fnv >>> 0).toString(16).padStart(8, "0");
};

export const backendNameFromUrl = (url: string): string => {
  try {
    return new URL(url).hostname || "Cube";
  } catch {
    return "Cube";
  }
};

export const getBackends = (): BackendConfig[] => {
  const cfg = vscode.workspace.getConfiguration("cube-oss");
  const raw = cfg.get<unknown>("backend.entries");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const cdnMap =
    cfg.get<Record<string, string | undefined>>("backend.cdn") ?? {};
  return Object.entries(raw as Record<string, unknown>)
    .filter(
      (e): e is [string, string] =>
        Boolean(e[0].trim()) && typeof e[1] === "string",
    )
    .map(([name, url]) => {
      const cdn = cdnMap[url];
      return {
        id: backendIdFromUrl(url),
        name,
        url,
        // Settings JSON may hold anything; tolerate garbage like entries do.
        cdn: typeof cdn === "string" && cdn.trim() ? cdn.trim() : undefined,
      };
    });
};

export const apiKeySecret = (id: string): string => `cube.apiKey.${id}`;

export const getDefaultBucketRef = (): BucketRef | undefined => {
  const cfg = vscode.workspace.getConfiguration("cube-oss");
  const bucket = cfg.get<string>("default.bucket")?.trim();
  if (!bucket) return undefined;
  const backend = cfg.get<string>("default.backend")?.trim();
  return backend ? { backend, bucket } : { bucket };
};

export const getDefaultBackend = (): BackendConfig | undefined => {
  const name = vscode.workspace
    .getConfiguration("cube-oss")
    .get<string>("default.backend")
    ?.trim();
  return name ? getBackends().find((b) => b.name === name) : undefined;
};

/** Update a setting at workspace scope when it is defined there, else defaultTarget. */
export async function updateSetting<T>(
  key: string,
  value: T,
  defaultTarget = vscode.ConfigurationTarget.Global,
): Promise<void> {
  const cfg = vscode.workspace.getConfiguration("cube-oss");
  const target =
    cfg.inspect<unknown>(key)?.workspaceValue !== undefined
      ? vscode.ConfigurationTarget.Workspace
      : defaultTarget;
  await cfg.update(key, value, target);
}

export const hasSettingValue = (key: string): boolean => {
  const i = vscode.workspace.getConfiguration("cube-oss").inspect<unknown>(key);
  return [i?.globalValue, i?.workspaceValue, i?.workspaceFolderValue].some(
    (v) => v !== undefined,
  );
};

export const workspaceTarget = (): vscode.ConfigurationTarget =>
  vscode.workspace.workspaceFolders
    ? vscode.ConfigurationTarget.Workspace
    : vscode.ConfigurationTarget.Global;

export const setDefaultBucketRef = async (
  ref: BucketRef | undefined,
): Promise<void> => {
  await updateSetting("default.bucket", ref?.bucket, workspaceTarget());
  await updateSetting("default.backend", ref?.backend, workspaceTarget());
};
// #endregion

// Session-only override: show every bucket even when a default is set.
// Lives in memory on purpose — resets when the window reloads.
let showAllBuckets = false;

export const shouldShowAllBuckets = (): boolean => showAllBuckets;
export const setShowAllBuckets = (value: boolean): void => {
  showAllBuckets = value;
};

// Idempotent; extend the table when keys are renamed.
const RENAMED_KEYS = [
  ["convertWebp", "webp.convert"],
  ["webpConvertible", "webp.extensions"],
  ["apiUrl", "api.url"],
  ["bucket", "default.bucket"],
  ["bucket.default", "default.bucket"],
  ["downloadDirectory", "download.directory"],
  ["useUuid", "filename.uuid"],
] as const;

type SettingScope = "globalValue" | "workspaceValue" | "workspaceFolderValue";

// Exported for unit tests: VS Code rejects writes to unregistered keys, so
// legacy values cannot be seeded through the real configuration API.
export async function migrateSettingScope(
  cfg: vscode.WorkspaceConfiguration,
  legacy: string,
  current: string,
  target: vscode.ConfigurationTarget,
  scope: SettingScope,
): Promise<void> {
  const oldVal = cfg.inspect<unknown>(legacy)?.[scope];
  if (oldVal === undefined) return;
  try {
    if (cfg.inspect<unknown>(current)?.[scope] === undefined)
      await cfg.update(current, oldVal, target);
    await cfg.update(legacy, undefined, target);
  } catch {
    // Read-only/restricted: keep the old value; it just stops taking effect.
  }
}

// Re-key legacy name-keyed CDN entries by URL; idempotent.
export async function migrateCdnKeys(
  cfg: vscode.WorkspaceConfiguration,
  target: vscode.ConfigurationTarget,
  scope: SettingScope,
): Promise<void> {
  const entries = cfg.inspect<unknown>("backend.entries")?.[scope];
  const cdn = cfg.inspect<unknown>("backend.cdn")?.[scope];
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) return;
  if (!cdn || typeof cdn !== "object" || Array.isArray(cdn)) return;
  const next: Record<string, unknown> = { ...cdn };
  let changed = false;
  for (const [name, url] of Object.entries(entries)) {
    if (typeof url !== "string" || name === url) continue;
    const value = next[name];
    if (typeof value !== "string") continue;
    delete next[name];
    if (next[url] === undefined) next[url] = value;
    changed = true;
  }
  if (changed) await cfg.update("backend.cdn", next, target);
}

export async function migrateRenamedSettings(): Promise<void> {
  const root = vscode.workspace.getConfiguration("cube-oss");
  type Scope = [
    cfg: vscode.WorkspaceConfiguration,
    target: vscode.ConfigurationTarget,
    key: SettingScope,
  ];
  // Folder-level legacy values need a resource-scoped configuration.
  const scopes: Scope[] = [
    [root, vscode.ConfigurationTarget.Global, "globalValue"],
    [root, vscode.ConfigurationTarget.Workspace, "workspaceValue"],
    ...(vscode.workspace.workspaceFolders ?? []).map((folder): Scope => [
      vscode.workspace.getConfiguration("cube-oss", folder.uri),
      vscode.ConfigurationTarget.WorkspaceFolder,
      "workspaceFolderValue",
    ]),
  ];
  for (const [cfg, target, scope] of scopes) {
    for (const [legacy, current] of RENAMED_KEYS)
      await migrateSettingScope(cfg, legacy, current, target, scope);
    await migrateCdnKeys(cfg, target, scope);
  }
}

/** One-time migration: v0.5.2's `api.url` + plain `cube.apiKey` secret → first backend entry. No-op once backends exist. */
export async function migrateLegacyBackend(
  cfg: vscode.WorkspaceConfiguration,
  secrets: Pick<vscode.SecretStorage, "get" | "store" | "delete">,
): Promise<void> {
  if (getBackends().length) return;
  const inspected = cfg.inspect<string>("api.url");
  const url = (inspected?.workspaceValue ?? inspected?.globalValue)?.trim();
  if (!url) return;
  const target =
    inspected?.workspaceValue !== undefined
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
  // Secret first: a failure here leaves everything untouched for the retry.
  const legacyKey = await secrets.get("cube.apiKey");
  if (legacyKey !== undefined) {
    await secrets.store(apiKeySecret(backendIdFromUrl(url)), legacyKey);
    await secrets.delete("cube.apiKey");
  }
  // Write where the legacy value lived, so a workspace-only api.url
  // doesn't leak into global settings.
  await cfg.update(
    "backend.entries",
    { [backendNameFromUrl(url)]: url },
    target,
  );
  try {
    await cfg.update("api.url", undefined, target);
  } catch {
    // Restricted scope: the deprecated value simply stops taking effect.
  }
}

const setContext = (key: string, value: unknown) =>
  void vscode.commands.executeCommand("setContext", key, value);

export function syncToggleContextKeys(): void {
  const cfg = vscode.workspace.getConfiguration("cube-oss");
  setContext("cube-oss.filename.uuid", cfg.get("filename.uuid", false));
  setContext("cube-oss.webp.convert", cfg.get("webp.convert", true));
}
