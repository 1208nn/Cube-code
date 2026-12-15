import * as vscode from "vscode";
import type { FileMeta, StorageBackend } from "../api";
import { AuthError, ConfigError } from "../api";
import type { BackendRegistry } from "../backends";
import { formatBytes, parentLocation } from "../util";
import { getPrefs, webpConvertibleRegex } from "../upload";

const READ_LIMIT_DEFAULT = 128 * 1024;
const READ_LIMIT_MAX = 1024 * 1024;

interface BackendInput {
  /** Optional backend id or display name; defaults to the first backend. */
  backend?: string;
}

interface ListFilesInput extends BackendInput {
  bucket: string;
  location?: string;
}

interface UploadInput extends BackendInput {
  bucket: string;
  location?: string;
  /** Workspace file to upload, e.g. a path from the agent's file context. */
  fileUri?: string;
  /** Text content to upload instead of a workspace file. */
  text?: string;
  /** Required when uploading `text`; optional override when uploading `fileUri`. */
  fileName?: string;
}

interface KeyInput extends BackendInput {
  bucket: string;
  objectKey: string;
}

const textResult = (value: string) =>
  new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(value)]);

const dir = (bucket: string, location?: string) =>
  `${bucket}/${location ?? ""}`;

function errorText(e: unknown): string {
  if (e instanceof AuthError)
    return vscode.l10n.t(
      "Cube: API key is missing or invalid. Run 'Cube: Set API Key' first.",
    );
  if (e instanceof ConfigError)
    return vscode.l10n.t(
      "Cube: backend URL is not configured. Run 'Cube: Add Backend' first.",
    );
  return e instanceof Error ? e.message : String(e);
}

const noBackendText = (name: string | undefined): string =>
  name
    ? vscode.l10n.t("Cube: backend {0} was not found.", name)
    : vscode.l10n.t(
        "Cube: no backend is configured. Run 'Cube: Add Backend' first.",
      );

function formatMeta(meta: FileMeta): string {
  if (meta.type === "dir") return `${meta.name}/`;
  const parts = [meta.name];
  if (meta.size !== undefined) parts.push(formatBytes(meta.size));
  if (meta.last_modified) parts.push(meta.last_modified);
  if (meta.object_key) parts.push(meta.object_key);
  return parts.join("\t");
}

/**
 * Best-effort final object key after upload: the server may rename to UUID
 * or to .webp, so prefer a key that was not in `known` (the pre-upload
 * snapshot), then the predictable key.
 */
async function findUploadedKey(
  client: StorageBackend,
  bucket: string,
  location: string,
  fileName: string,
  known: ReadonlySet<string>,
): Promise<string> {
  const expected = location ? `${location}/${fileName}` : fileName;
  try {
    const fresh = (await client.listFiles(bucket, location)).filter(
      (m) => m.type !== "dir" && m.object_key && !known.has(m.object_key),
    );
    const named = fresh.find(
      (m) =>
        m.object_key === expected || m.object_key?.endsWith(`/${fileName}`),
    );
    if (named?.object_key) return named.object_key;
    // fresh may be empty
    const newest = [...fresh].sort((a, b) =>
      (b.last_modified ?? "").localeCompare(a.last_modified ?? ""),
    )[0] as FileMeta | undefined;
    if (newest?.object_key) return newest.object_key;
  } catch {
    // Fall through to the predictable key below.
  }
  return expected;
}

export function registerAiTools(deps: {
  registry: BackendRegistry;
  invalidate: (backendId: string, bucket: string, location: string) => void;
}): vscode.Disposable[] {
  const { registry, invalidate } = deps;

  const withBackend = async <I extends BackendInput>(
    options: { input: I },
    fn: (backend: StorageBackend, input: I) => string | Promise<string>,
  ): Promise<vscode.LanguageModelToolResult> => {
    try {
      const backend = registry.get(options.input.backend);
      if (!backend) return textResult(noBackendText(options.input.backend));
      return textResult(await fn(backend, options.input));
    } catch (e) {
      return textResult(errorText(e));
    }
  };

  return [
    vscode.lm.registerTool<BackendInput>("cube_listBuckets", {
      prepareInvocation: () => ({
        invocationMessage: vscode.l10n.t("Cube: Listing buckets"),
      }),
      invoke: (options) =>
        withBackend(options, async (backend) => {
          const buckets = await backend.listBuckets();
          return buckets.length
            ? buckets.join("\n")
            : vscode.l10n.t("No buckets found.");
        }),
    }),

    vscode.lm.registerTool<ListFilesInput>("cube_listFiles", {
      prepareInvocation: (options) => ({
        invocationMessage: vscode.l10n.t(
          "Cube: Listing files in {0}",
          `${dir(options.input.bucket, options.input.location)}`,
        ),
      }),
      invoke: (options) =>
        withBackend(options, async (backend, input) => {
          const location = input.location ?? "";
          const metas = await backend.listFiles(input.bucket, location);
          if (!metas.length)
            return vscode.l10n.t(
              "No files in {0}.",
              dir(input.bucket, location),
            );
          return metas.map(formatMeta).join("\n");
        }),
    }),

    vscode.lm.registerTool<UploadInput>("cube_uploadFile", {
      prepareInvocation: (options) => ({
        invocationMessage: vscode.l10n.t(
          "Cube: Uploading {0} to {1}",
          options.input.fileName ?? options.input.fileUri ?? "file",
          dir(options.input.bucket, options.input.location),
        ),
      }),
      invoke: (options) =>
        withBackend(options, async (backend, input) => {
          const { bucket, fileUri, text, fileName } = input;
          const location = (input.location ?? "").replace(/^\/+|\/+$/g, "");
          let name: string;
          let data: Uint8Array;
          if (fileUri !== undefined && text === undefined) {
            const uri = vscode.Uri.parse(fileUri, true);
            data = await vscode.workspace.fs.readFile(uri);
            name = fileName ?? uri.path.split("/").pop() ?? "file";
          } else if (text !== undefined && fileUri === undefined) {
            if (!fileName)
              return vscode.l10n.t("Cube: text upload requires fileName.");
            name = fileName;
            data = new TextEncoder().encode(text);
          } else
            return vscode.l10n.t(
              "Cube: provide exactly one of fileUri or text.",
            );

          const prefs = getPrefs();
          const convertWebp =
            prefs.convertWebp && webpConvertibleRegex().test(name);
          // Snapshot first: a UUID/WebP rename makes the final key new.
          const known = new Set(
            (await backend.listFiles(bucket, location).catch(() => []))
              .map((m) => m.object_key)
              .filter((k): k is string => Boolean(k)),
          );
          await backend.upload(bucket, location, name, data, {
            convertWebp,
            useUuid: prefs.useUuid,
          });
          invalidate(backend.id, bucket, location);

          const key = await findUploadedKey(
            backend,
            bucket,
            location,
            name,
            known,
          );
          return vscode.l10n.t(
            "Uploaded {0} to bucket {1} as {2}. File URL: {3}",
            name,
            bucket,
            key,
            backend.fileUrl(bucket, key),
          );
        }),
    }),

    vscode.lm.registerTool<KeyInput>("cube_getFileUrl", {
      prepareInvocation: (options) => ({
        invocationMessage: vscode.l10n.t(
          "Cube: Fetching URL for {0}",
          options.input.objectKey,
        ),
      }),
      invoke: (options) =>
        withBackend(options, (backend, input) =>
          backend.fileUrl(input.bucket, input.objectKey),
        ),
    }),

    vscode.lm.registerTool<KeyInput & { maxBytes?: number }>("cube_readFile", {
      prepareInvocation: (options) => ({
        invocationMessage: vscode.l10n.t(
          "Cube: Reading {0} from bucket {1}",
          options.input.objectKey,
          options.input.bucket,
        ),
      }),
      invoke: (options) =>
        withBackend(options, async (backend, input) => {
          const { bucket, objectKey, maxBytes } = input;
          const limit =
            typeof maxBytes === "number" && Number.isFinite(maxBytes)
              ? Math.max(0, Math.min(maxBytes, READ_LIMIT_MAX))
              : READ_LIMIT_DEFAULT;
          // download returns up to limit+1 bytes, so the length check below
          // detects truncation.
          const bytes = await backend.download(
            bucket,
            objectKey,
            undefined,
            undefined,
            0,
            limit,
          );
          // A NUL byte in the first 8 KB is a cheap binary marker.
          if (bytes.subarray(0, 8192).includes(0))
            return vscode.l10n.t(
              "File {0} is binary; fetch it from its public URL instead: {1}",
              objectKey,
              backend.fileUrl(bucket, objectKey),
            );
          const truncated = bytes.length > limit;
          const text = new TextDecoder().decode(
            truncated ? bytes.slice(0, limit) : bytes,
          );
          return truncated
            ? vscode.l10n.t(
                "File {0} (truncated to {1}):\n\n{2}",
                objectKey,
                formatBytes(limit),
                text,
              )
            : vscode.l10n.t("File {0}:\n\n{1}", objectKey, text);
        }),
    }),

    vscode.lm.registerTool<KeyInput>("cube_deleteFile", {
      prepareInvocation: (options) => ({
        invocationMessage: vscode.l10n.t(
          "Cube: Deleting {0} from bucket {1}",
          options.input.objectKey,
          options.input.bucket,
        ),
        confirmationMessages: {
          title: vscode.l10n.t("Delete {0}", options.input.objectKey),
          message: vscode.l10n.t(
            "Delete file {0} from bucket {1}? This cannot be undone.",
            options.input.objectKey,
            options.input.bucket,
          ),
        },
      }),
      invoke: (options) =>
        withBackend(options, async (backend, input) => {
          await backend.delete(input.bucket, input.objectKey);
          invalidate(backend.id, input.bucket, parentLocation(input.objectKey));
          return vscode.l10n.t(
            "Deleted {0} from bucket {1}.",
            input.objectKey,
            input.bucket,
          );
        }),
    }),
  ];
}
