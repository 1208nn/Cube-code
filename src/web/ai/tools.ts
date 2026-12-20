import * as vscode from "vscode";
import type { FileMeta, StorageBackend } from "../types";
import { AuthError, ConfigError } from "../backends/errors";
import type { BackendRegistry } from "../backends/registry";
import { formatBytes, parentLocation } from "../util";
import { getPrefs, webpConvertibleRegex } from "../upload";

const READ_LIMIT_DEFAULT = 128 * 1024;
const READ_LIMIT_MAX = 1024 * 1024;

type BackendInput = { backend?: string };
type BucketInput = BackendInput & { bucket: string };
type ListInput = BucketInput & { location?: string };
type UploadInput = ListInput & {
  fileUri?: string;
  text?: string;
  fileName?: string;
};
type KeyInput = BucketInput & { objectKey: string };

const { t } = vscode.l10n;
const textResult = (value: string) =>
  new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(value)]);

const dir = (bucket: string, location?: string) =>
  `${bucket}/${location ?? ""}`;

function errorText(e: unknown): string {
  if (e instanceof AuthError)
    return t(
      "Cube: API key is missing or invalid. Run 'Cube: Set API Key' first.",
    );
  if (e instanceof ConfigError)
    return t(
      "Cube: backend URL is not configured. Run 'Cube: Add Backend' first.",
    );
  return e instanceof Error ? e.message : String(e);
}

const noBackendText = (name: string | undefined): string =>
  name
    ? t("Cube: backend {0} was not found.", name)
    : t("Cube: no backend is configured. Run 'Cube: Add Backend' first.");

function formatMeta(meta: FileMeta): string {
  if (meta.type === "dir") return `${meta.name}/`;
  const parts = [meta.name, formatBytes(meta.size)];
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
      (m) => m.type !== "dir" && !known.has(m.object_key),
    );
    const named = fresh.find(
      (m) => m.object_key === expected || m.object_key.endsWith(`/${fileName}`),
    );
    if (named) return named.object_key;
    const newest = fresh.reduce<FileMeta | undefined>(
      (best, m) => (!best || m.last_modified > best.last_modified ? m : best),
      undefined,
    );
    if (newest) return newest.object_key;
  } catch {
    // Fall through to the predictable key below.
  }
  return expected;
}

type ToolRun<I> = (
  backend: StorageBackend,
  input: I,
) => string | Promise<string>;

export function registerAiTools(deps: {
  registry: BackendRegistry;
  invalidate: (backendId: string, bucket: string, location: string) => void;
}): vscode.Disposable[] {
  const { registry, invalidate } = deps;

  const withBackend = async <I extends BackendInput>(
    options: { input: I },
    fn: ToolRun<I>,
  ): Promise<vscode.LanguageModelToolResult> => {
    try {
      const backend = registry.get(options.input.backend);
      if (!backend) return textResult(noBackendText(options.input.backend));
      return textResult(await fn(backend, options.input));
    } catch (e) {
      return textResult(errorText(e));
    }
  };

  // Shared registration: message (static or per-input) plus the tool body;
  // withBackend supplies lookup and error wording for every tool.
  const register = <I extends BackendInput>(
    name: string,
    message: string | ((input: I) => string),
    run: ToolRun<I>,
    confirm?: (input: I) => vscode.LanguageModelToolConfirmationMessages,
  ) =>
    vscode.lm.registerTool<I>(name, {
      prepareInvocation: (options) => ({
        invocationMessage:
          typeof message === "string" ? message : message(options.input),
        ...(confirm && { confirmationMessages: confirm(options.input) }),
      }),
      invoke: (options) => withBackend(options, run),
    });

  return [
    register(
      "cube_listBuckets",
      t("Cube: Listing buckets"),
      async (backend) => {
        const buckets = await backend.listBuckets();
        return buckets.length ? buckets.join("\n") : t("No buckets found.");
      },
    ),

    register<ListInput>(
      "cube_listFiles",
      (input) =>
        t("Cube: Listing files in {0}", dir(input.bucket, input.location)),
      async (backend, input) => {
        const location = input.location ?? "";
        const metas = await backend.listFiles(input.bucket, location);
        if (!metas.length)
          return t("No files in {0}.", dir(input.bucket, location));
        return metas.map(formatMeta).join("\n");
      },
    ),

    register<UploadInput>(
      "cube_uploadFile",
      (input) =>
        t(
          "Cube: Uploading {0} to {1}",
          input.fileName ?? input.fileUri ?? "file",
          dir(input.bucket, input.location),
        ),
      async (backend, input) => {
        const { bucket, fileUri, text: body, fileName } = input;
        const location = (input.location ?? "").replace(/^\/+|\/+$/g, "");
        let name: string;
        let data: Uint8Array;
        if (fileUri !== undefined && body === undefined) {
          const uri = vscode.Uri.parse(fileUri, true);
          data = await vscode.workspace.fs.readFile(uri);
          name = fileName ?? uri.path.split("/").pop() ?? "file";
        } else if (body !== undefined && fileUri === undefined) {
          if (!fileName) return t("Cube: text upload requires fileName.");
          name = fileName;
          data = new TextEncoder().encode(body);
        } else return t("Cube: provide exactly one of fileUri or text.");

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
        return t(
          "Uploaded {0} to bucket {1} as {2}. File URL: {3}",
          name,
          bucket,
          key,
          backend.fileUrl(bucket, key),
        );
      },
    ),

    register<KeyInput>(
      "cube_getFileUrl",
      (input) => t("Cube: Fetching URL for {0}", input.objectKey),
      (backend, input) => backend.fileUrl(input.bucket, input.objectKey),
    ),

    register<KeyInput & { maxBytes?: number }>(
      "cube_readFile",
      (input) =>
        t("Cube: Reading {0} from bucket {1}", input.objectKey, input.bucket),
      async (backend, input) => {
        const { bucket, objectKey, maxBytes } = input;
        const limit =
          typeof maxBytes === "number" && Number.isFinite(maxBytes)
            ? Math.max(0, Math.min(maxBytes, READ_LIMIT_MAX))
            : READ_LIMIT_DEFAULT;
        // Stops past the limit; `truncated` says whether the body had more.
        const { bytes, truncated } = await backend.download(
          bucket,
          objectKey,
          undefined,
          undefined,
          0,
          limit,
        );
        // A NUL byte in the first 8 KB is a cheap binary marker.
        if (bytes.subarray(0, 8192).includes(0))
          return t(
            "File {0} is binary; fetch it from its public URL instead: {1}",
            objectKey,
            backend.fileUrl(bucket, objectKey),
          );
        const text = new TextDecoder().decode(bytes);
        return truncated
          ? t(
              "File {0} (truncated to {1}):\n\n{2}",
              objectKey,
              formatBytes(limit),
              text,
            )
          : t("File {0}:\n\n{1}", objectKey, text);
      },
    ),

    register<KeyInput>(
      "cube_deleteFile",
      (input) =>
        t("Cube: Deleting {0} from bucket {1}", input.objectKey, input.bucket),
      async (backend, input) => {
        await backend.delete(input.bucket, input.objectKey);
        invalidate(backend.id, input.bucket, parentLocation(input.objectKey));
        return t("Deleted {0} from bucket {1}.", input.objectKey, input.bucket);
      },
      (input) => ({
        title: t("Delete {0}", input.objectKey),
        message: t(
          "Delete file {0} from bucket {1}? This cannot be undone.",
          input.objectKey,
          input.bucket,
        ),
      }),
    ),
  ];
}
