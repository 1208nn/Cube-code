import * as vscode from "vscode";

const LEGACY_API_KEY = "cube.apiKey";

// #region Multi-backend configuration
export interface BackendConfig {
  id: string;
  name: string;
  url: string;
}

export const getBackends = (): BackendConfig[] => {
  const list = vscode.workspace
    .getConfiguration("cube-oss")
    .get<unknown>("backends");
  // Hand-edited settings can hold anything; a non-array would break callers.
  const isBackend = (b: unknown): b is BackendConfig => {
    if (typeof b !== "object" || b === null) return false;
    const { id, name, url } = b as Record<string, unknown>;
    return (
      typeof id === "string" &&
      typeof name === "string" &&
      typeof url === "string"
    );
  };
  return Array.isArray(list) ? list.filter(isBackend) : [];
};

export const apiKeySecret = (id: string): string => `cube.apiKey.${id}`;

export const backendNameFromUrl = (url: string): string => {
  try {
    return new URL(url).hostname || "Cube";
  } catch {
    // Unparsable/empty URL: keep the generic name.
    return "Cube";
  }
};

/** Default-bucket pin; `backend` is a backend id (name accepted for hand-edited settings). */
export interface BucketRef {
  backend?: string;
  bucket: string;
}

export const getDefaultBucketRef = (): BucketRef | undefined => {
  const raw = vscode.workspace
    .getConfiguration("cube-oss")
    .get<unknown>("bucket.default");
  if (typeof raw === "string" && raw.trim()) return { bucket: raw.trim() };
  if (raw && typeof raw === "object") {
    // Hand-edited settings can hold anything; a non-string would break callers.
    const { backend, bucket } = raw as Partial<BucketRef>;
    if (typeof bucket === "string" && bucket.trim())
      return {
        backend: typeof backend === "string" ? backend.trim() : undefined,
        bucket: bucket.trim(),
      };
  }
  return undefined;
};

/** Update a setting in the narrowest scope that currently defines it, or defaultTarget. */
export async function updateSetting<T>(
  key: string,
  value: T,
  defaultTarget = vscode.ConfigurationTarget.Global,
): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.find(
    (f) =>
      vscode.workspace.getConfiguration("cube-oss", f.uri).inspect<unknown>(key)
        ?.workspaceFolderValue !== undefined,
  );
  const cfg = vscode.workspace.getConfiguration("cube-oss", folder?.uri);
  const target = folder
    ? vscode.ConfigurationTarget.WorkspaceFolder
    : cfg.inspect<unknown>(key)?.workspaceValue !== undefined
      ? vscode.ConfigurationTarget.Workspace
      : defaultTarget;
  await cfg.update(key, value, target);
}

/** Folder → workspace → global walk over one setting's scopes. */
async function updateSettingScopes(
  key: string,
  inspectFrom: vscode.WorkspaceConfiguration,
  visit: (
    current: unknown,
    cfg: vscode.WorkspaceConfiguration,
    target: vscode.ConfigurationTarget,
  ) => Thenable<void>,
): Promise<void> {
  const root = vscode.workspace.getConfiguration("cube-oss");
  for (const f of vscode.workspace.workspaceFolders ?? []) {
    const cfg = vscode.workspace.getConfiguration("cube-oss", f.uri);
    await visit(
      cfg.inspect<unknown>(key)?.workspaceFolderValue,
      cfg,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
  }
  await visit(
    inspectFrom.inspect<unknown>(key)?.workspaceValue,
    root,
    vscode.ConfigurationTarget.Workspace,
  );
  await visit(
    inspectFrom.inspect<unknown>(key)?.globalValue,
    root,
    vscode.ConfigurationTarget.Global,
  );
}

export const setDefaultBucketRef = async (
  ref: BucketRef | undefined,
): Promise<void> => {
  if (ref === undefined) {
    await updateSettingScopes(
      "bucket.default",
      vscode.workspace.getConfiguration("cube-oss"),
      (current, cfg, target) =>
        current !== undefined
          ? cfg.update("bucket.default", undefined, target)
          : Promise.resolve(),
    );
    return;
  }
  const defaultTarget = vscode.workspace.workspaceFolders?.length
    ? vscode.ConfigurationTarget.Workspace
    : vscode.ConfigurationTarget.Global;
  await updateSetting("bucket.default", ref, defaultTarget);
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

/** One-time migration: legacy `api.url` + `cube.apiKey` secret → first backend entry. No-op once `backends` is populated. */
export async function migrateLegacyBackend(
  cfg: vscode.WorkspaceConfiguration,
  secrets: Pick<vscode.SecretStorage, "get" | "store" | "delete">,
): Promise<void> {
  let backendId = getBackends()[0]?.id;
  // Write the migrated backend where the legacy value lived, so a
  // workspace-only api.url doesn't leak into global settings.
  const inspected = cfg.inspect<unknown>("api.url");
  const legacy =
    inspected?.workspaceValue !== undefined
      ? inspected.workspaceValue
      : inspected?.globalValue;
  const target =
    inspected?.workspaceValue !== undefined
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
  const legacyUrl =
    !backendId && typeof legacy === "string" ? legacy.trim() : "";
  if (legacyUrl) {
    backendId = crypto.randomUUID();
    await cfg.update(
      "backends",
      [{ id: backendId, name: backendNameFromUrl(legacyUrl), url: legacyUrl }],
      target,
    );
    const legacyKey = await secrets.get(LEGACY_API_KEY);
    if (legacyKey) {
      await secrets.store(apiKeySecret(backendId), legacyKey);
      await secrets.delete(LEGACY_API_KEY);
    }
    try {
      await cfg.update("api.url", undefined, target);
    } catch {
      // Restricted scope: the deprecated value simply stops taking effect.
    }
  }
  if (backendId)
    await updateSettingScopes(
      "bucket.default",
      cfg,
      async (current, scopeCfg, target) => {
        if (typeof current !== "string" || !current.trim()) return;
        const id = backendId;
        await scopeCfg.update(
          "bucket.default",
          { backend: id, bucket: current.trim() },
          target,
        );
      },
    );
}

const setContext = (key: string, value: unknown) =>
  void vscode.commands.executeCommand("setContext", key, value);

// Drive view-title toggles via `when` context keys.
export function syncToggleContextKeys(): void {
  const cfg = vscode.workspace.getConfiguration("cube-oss");
  setContext("cube-oss.filename.uuid", cfg.get("filename.uuid", false));
  setContext("cube-oss.webp.convert", cfg.get("webp.convert", true));
}

export const syncBackendContext = (hasBackend: boolean): void =>
  setContext("cube-oss.hasBackend", hasBackend);
