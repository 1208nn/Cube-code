import * as vscode from "vscode";
import {
  apiKeySecret,
  backendIdFromUrl,
  backendNameFromUrl,
  getBackends,
} from "./state";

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

/** Entry point called on activation: runs all migrations in order. */
export async function runMigrations(
  secrets: Pick<vscode.SecretStorage, "get" | "store" | "delete">,
): Promise<void> {
  await migrateRenamedSettings();
  try {
    await migrateLegacyBackend(
      vscode.workspace.getConfiguration("cube-oss"),
      secrets,
    );
  } catch {
    // Retry on next activation; migration is idempotent.
  }
}
