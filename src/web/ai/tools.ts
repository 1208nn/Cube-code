import * as vscode from "vscode";
import { AuthError, ConfigError, CubeClient, FileMeta } from "../api";
import { formatBytes } from "../util";
import { getPrefs, webpConvertibleRegex } from "../upload";

const READ_LIMIT_DEFAULT = 128 * 1024;
const READ_LIMIT_MAX = 1024 * 1024;

interface EmptyInput {}

interface ListFilesInput {
  bucket: string;
  location?: string;
}

interface UploadInput {
  bucket: string;
  location?: string;
  /** Workspace file to upload, e.g. a path from the agent's file context. */
  fileUri?: string;
  /** Text content to upload instead of a workspace file. */
  text?: string;
  /** Required when uploading `text`; ignored when uploading `fileUri`. */
  fileName?: string;
}

interface KeyInput {
  bucket: string;
  objectKey: string;
}

interface ReadInput extends KeyInput {
  maxBytes?: number;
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
      "Cube: backend URL is not configured. Run 'Cube: Set API URL' first.",
    );
  return e instanceof Error ? e.message : String(e);
}

async function safe(
  fn: () => Promise<string>,
): Promise<vscode.LanguageModelToolResult> {
  try {
    return textResult(await fn());
  } catch (e) {
    return textResult(errorText(e));
  }
}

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
 * or to .webp, so prefer a matching key, then the newest file in the folder.
 */
async function findUploadedKey(
  client: CubeClient,
  bucket: string,
  location: string,
  fileName: string,
): Promise<string> {
  try {
    const metas = await client.listFiles(bucket, location);
    const files = metas.filter((m) => m.type !== "dir" && m.object_key);
    const named = files.find((m) => m.object_key?.endsWith(fileName));
    if (named?.object_key) return named.object_key;
    const newest = [...files].sort((a, b) =>
      (b.last_modified ?? "").localeCompare(a.last_modified ?? ""),
    )[0];
    if (newest?.object_key) return newest.object_key;
  } catch {
    // Fall through to the predictable key below.
  }
  return location ? `${location}/${fileName}` : fileName;
}

/** True when the byte range contains a NUL byte, a cheap binary marker. */
const looksBinary = (bytes: Uint8Array) => bytes.subarray(0, 8192).includes(0);

export function registerAiTools(deps: {
  client: CubeClient;
}): vscode.Disposable[] {
  const { client } = deps;

  return [
    vscode.lm.registerTool<EmptyInput>("cube_listBuckets", {
      prepareInvocation: () => ({
        invocationMessage: vscode.l10n.t("Cube: Listing buckets"),
      }),
      invoke: () =>
        safe(async () => {
          const buckets = await client.listBuckets();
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
        safe(async () => {
          const location = options.input.location ?? "";
          const metas = await client.listFiles(options.input.bucket, location);
          if (!metas.length)
            return vscode.l10n.t(
              "No files in {0}.",
              dir(options.input.bucket, location),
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
        safe(async () => {
          const { bucket, fileUri, text, fileName } = options.input;
          const location = options.input.location ?? "";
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
          await client.upload(bucket, location, name, data, {
            convertWebp,
            useUuid: prefs.useUuid,
          });

          const key = await findUploadedKey(client, bucket, location, name);
          return vscode.l10n.t(
            "Uploaded {0} to bucket {1} as {2}. File URL: {3}",
            name,
            bucket,
            key,
            client.fileUrl(bucket, key),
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
        safe(async () =>
          client.fileUrl(options.input.bucket, options.input.objectKey),
        ),
    }),

    vscode.lm.registerTool<ReadInput>("cube_readFile", {
      prepareInvocation: (options) => ({
        invocationMessage: vscode.l10n.t(
          "Cube: Reading {0} from bucket {1}",
          options.input.objectKey,
          options.input.bucket,
        ),
      }),
      invoke: (options) =>
        safe(async () => {
          const { bucket, objectKey, maxBytes } = options.input;
          const limit = Math.max(
            0,
            Math.min(maxBytes ?? READ_LIMIT_DEFAULT, READ_LIMIT_MAX),
          );
          const bytes = await client.download(bucket, objectKey);
          if (looksBinary(bytes))
            return vscode.l10n.t(
              "File {0} is binary; fetch it from its public URL instead: {1}",
              objectKey,
              client.fileUrl(bucket, objectKey),
            );
          const truncated = bytes.length > limit;
          const text = new TextDecoder().decode(
            truncated ? bytes.slice(0, limit) : bytes,
          );
          return truncated
            ? vscode.l10n.t(
                "File {0} (truncated to {1} of {2}):\n\n{3}",
                objectKey,
                formatBytes(limit),
                formatBytes(bytes.length),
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
        safe(async () => {
          await client.delete(options.input.bucket, options.input.objectKey);
          return vscode.l10n.t(
            "Deleted {0} from bucket {1}.",
            options.input.objectKey,
            options.input.bucket,
          );
        }),
    }),
  ];
}
