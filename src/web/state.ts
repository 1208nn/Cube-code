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
  const typeMap = cfg.get<Record<string, unknown>>("backend.types") ?? {};
  const regionMap = cfg.get<Record<string, unknown>>("backend.regions") ?? {};
  return Object.entries(raw as Record<string, unknown>)
    .filter(
      (e): e is [string, string] =>
        Boolean(e[0].trim()) && typeof e[1] === "string",
    )
    .map(([name, url]) => {
      const cdn = cdnMap[url];
      const region = regionMap[url];
      return {
        id: backendIdFromUrl(url),
        name,
        url,
        // Missing type is the schema-documented default (a Cube backend).
        type: typeMap[url] === "s3" ? "s3" : "cube",
        // Settings JSON may hold anything; tolerate garbage like entries do.
        region:
          typeof region === "string" && region.trim()
            ? region.trim()
            : undefined,
        cdn: typeof cdn === "string" && cdn.trim() ? cdn.trim() : undefined,
      };
    });
};

export const apiKeySecret = (id: string): string => `cube.apiKey.${id}`;

export const s3CredentialsSecret = (id: string): string =>
  `backend.credentials.${id}`;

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

export const setContext = (key: string, value: unknown) =>
  vscode.commands.executeCommand("setContext", key, value);

export function syncToggleContextKeys(): void {
  const cfg = vscode.workspace.getConfiguration("cube-oss");
  setContext("cube-oss.filename.uuid", cfg.get("filename.uuid", false));
  setContext("cube-oss.webp.convert", cfg.get("webp.convert", true));
}
