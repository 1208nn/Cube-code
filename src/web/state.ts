import * as vscode from "vscode";

const API_KEY_SECRET = "cube.apiKey";

export const getApiKey = async (
  context: vscode.ExtensionContext,
): Promise<string | undefined> => context.secrets.get(API_KEY_SECRET);

export async function setApiKey(
  context: vscode.ExtensionContext,
  key: string,
): Promise<void> {
  await context.secrets.store(API_KEY_SECRET, key);
  await updateContextKeys(context);
}

export async function clearApiKey(
  context: vscode.ExtensionContext,
): Promise<void> {
  await context.secrets.delete(API_KEY_SECRET);
  await updateContextKeys(context);
}

export const getDefaultBucket = (): string =>
  vscode.workspace
    .getConfiguration("cube-oss")
    .get<string>("bucket.default", "")
    .trim();

// Session-only override: show every bucket even when a default is set.
// Lives in memory on purpose — resets when the window reloads.
let showAllBuckets = false;

export const shouldShowAllBuckets = (): boolean => showAllBuckets;
export const setShowAllBuckets = (value: boolean): void => {
  showAllBuckets = value;
};

export const getApiUrl = (): string =>
  vscode.workspace.getConfiguration("cube-oss").get<string>("api.url", "");

// Idempotent; extend the table when keys are renamed.
const RENAMED_KEYS = [
  ["convertWebp", "webp.convert"],
  ["webpConvertible", "webp.extensions"],
  ["apiUrl", "api.url"],
  ["bucket", "bucket.default"],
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
  for (const [cfg, target, scope] of scopes)
    for (const [legacy, current] of RENAMED_KEYS)
      await migrateSettingScope(cfg, legacy, current, target, scope);
}

// Drive view-title toggles via `when` context keys.
export function syncToggleContextKeys(): void {
  const cfg = vscode.workspace.getConfiguration("cube-oss");
  const toggles: [string, boolean][] = [
    ["cube-oss.filename.uuid", cfg.get("filename.uuid", false)],
    ["cube-oss.webp.convert", cfg.get("webp.convert", true)],
  ];
  for (const [key, value] of toggles)
    void vscode.commands.executeCommand("setContext", key, value);
}

export async function updateContextKeys(
  context: vscode.ExtensionContext,
): Promise<void> {
  const key = await context.secrets.get(API_KEY_SECRET);
  await vscode.commands.executeCommand(
    "setContext",
    "cube-oss.hasApiKey",
    !!key,
  );
}
