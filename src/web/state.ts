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

// One-time migration for renamed settings: copy each old key's user value to
// the new key (per scope, unless the new key is already set there), then
// clear the old key. Idempotent; extend the table when keys are renamed.
const RENAMED_KEYS = [
  ["convertWebp", "webp.convert"],
  ["webpConvertible", "webp.extensions"],
  ["apiUrl", "api.url"],
  ["bucket", "bucket.default"],
  ["downloadDirectory", "download.directory"],
  ["useUuid", "filename.uuid"],
] as const;

type SettingScope = "globalValue" | "workspaceValue" | "workspaceFolderValue";

// Exported so the copy/clear behaviour can be unit-tested: VS Code rejects
// writing a value to an unregistered key, so a legacy value cannot be seeded
// through the real configuration API in tests.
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
    // Read-only settings or restricted write access: keep the old value;
    // it just stops taking effect.
  }
}

export async function migrateRenamedSettings(): Promise<void> {
  const root = vscode.workspace.getConfiguration("cube-oss");
  // Multi-root workspaces can keep the old key in a folder-level settings
  // file; those values need a resource-scoped configuration to be read and
  // written at ConfigurationTarget.WorkspaceFolder.
  const targets: {
    cfg: vscode.WorkspaceConfiguration;
    target: vscode.ConfigurationTarget;
    scope: SettingScope;
  }[] = [
    {
      cfg: root,
      target: vscode.ConfigurationTarget.Global,
      scope: "globalValue",
    },
    {
      cfg: root,
      target: vscode.ConfigurationTarget.Workspace,
      scope: "workspaceValue",
    },
    ...(vscode.workspace.workspaceFolders ?? []).map((folder) => ({
      cfg: vscode.workspace.getConfiguration("cube-oss", folder.uri),
      target: vscode.ConfigurationTarget.WorkspaceFolder,
      scope: "workspaceFolderValue" as const,
    })),
  ];

  for (const { cfg, target, scope } of targets)
    for (const [legacy, current] of RENAMED_KEYS)
      await migrateSettingScope(cfg, legacy, current, target, scope);
}

// Drive view-title toggles via `when` context keys.
export function syncToggleContextKeys(): void {
  const cfg = vscode.workspace.getConfiguration("cube-oss");
  const convertWebp = cfg.get<boolean>("webp.convert", true);
  const useUuid = cfg.get<boolean>("filename.uuid", false);
  void vscode.commands.executeCommand(
    "setContext",
    "cube-oss.filename.uuid",
    useUuid,
  );
  void vscode.commands.executeCommand(
    "setContext",
    "cube-oss.webp.convert",
    convertWebp,
  );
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
