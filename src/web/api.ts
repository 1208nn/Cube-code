import * as vscode from "vscode";
import { isAbortError } from "./util";

/** Entry kind in the file list; mirrors Cube-go's classifyMIME/getLocalFileType. */
export type FileMetaType = "dir" | "text" | "json" | "image" | "binary";

/** One entry of GET api/files (backend FileListElement; fields are always present). */
export interface FileMeta {
  name: string;
  type: FileMetaType;
  size: number;
  last_modified: string;
  object_key: string;
}

interface CommonRespWrap<T> {
  code: number;
  msg: string;
  data: T;
}

/** Payload of POST api/upload. */
interface UploadResp {
  object_key: string;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly code: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export class AuthError extends Error {
  constructor(message = vscode.l10n.t("Invalid or missing API key")) {
    super(message);
    this.name = "AuthError";
  }
}

// Cube-go reports auth failures as HTTP 200 + this code (apiException.NoPermission).
const NO_PERMISSION_CODE = 200506;

export class ConfigError extends Error {
  constructor(
    message = vscode.l10n.t("Cube OSS backend URL is not configured"),
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

const abortError = () => new DOMException("Aborted", "AbortError");

/** One configured storage connection; 0.7.0 adds non-Cube implementations. */
export interface StorageBackend {
  readonly id: string;
  listBuckets(): Promise<string[]>;
  listFiles(bucket: string, location: string): Promise<FileMeta[]>;
  upload(
    bucket: string,
    location: string,
    fileName: string,
    data: Uint8Array,
    opts?: { convertWebp?: boolean; useUuid?: boolean },
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  delete(bucket: string, objectKey: string): Promise<void>;
  /** Public (unauthenticated) file URL. */
  fileUrl(bucket: string, objectKey: string): string;
  /** Public (unauthenticated) image thumbnail URL. */
  thumbnailUrl(bucket: string, objectKey: string): string;
  download(
    bucket: string,
    objectKey: string,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
    fallbackTotal?: number,
    /** Stop at this many bytes; `truncated` reports whether the body had more. */
    limitBytes?: number,
  ): Promise<{ bytes: Uint8Array; truncated: boolean }>;
}

export class CubeClient implements StorageBackend {
  constructor(
    private readonly getBackend: () =>
      { url: string; cdn?: string } | undefined,
    private readonly getKey: () => Promise<string | undefined>,
    readonly id = "",
  ) {}

  private normalized(origin: string | undefined): string {
    const base = origin?.trim();
    if (!base) throw new ConfigError();
    return base.endsWith("/") ? base : `${base}/`;
  }

  private baseUrl(): string {
    return this.normalized(this.getBackend()?.url);
  }

  private publicBase(): string {
    // cdn is trimmed non-empty or undefined by construction (state.ts).
    const backend = this.getBackend();
    return this.normalized(backend?.cdn ?? backend?.url);
  }

  // XHR is the only browser API that reports upload progress; fetch cannot.
  private requestXhr(
    url: URL,
    init: RequestInit | undefined,
    headers: Headers,
    signal: AbortSignal | undefined,
    onProgress: (loaded: number, total: number) => void,
  ): Promise<Response> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      // Stall watchdog instead of a hard total timeout: slow-but-flowing
      // uploads survive, a connection that stops sending bytes doesn't.
      const STALL_MS = 60_000;
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      let stalled = false;
      const arm = () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          stalled = true;
          xhr.abort();
        }, STALL_MS);
      };
      xhr.open(init?.method ?? "POST", url.toString());
      headers.forEach((value, name) => xhr.setRequestHeader(name, value));
      if (signal?.aborted) return reject(abortError());
      arm();
      xhr.upload.onprogress = (e) => {
        arm();
        if (e.lengthComputable) onProgress(e.loaded, e.total);
      };
      xhr.upload.onloadend = () => arm();
      const onAbort = () => xhr.abort();
      xhr.onloadend = () => {
        signal?.removeEventListener("abort", onAbort);
        clearTimeout(watchdog);
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      // The watchdog aborts through the same path as user cancellation,
      // but must surface as a plain failure, not a cancel.
      xhr.onabort = () =>
        reject(stalled ? new Error("Request timed out") : abortError());
      xhr.onerror = () => reject(new Error("Network error"));
      xhr.onload = () => {
        if (!xhr.status) return reject(new Error("Network error"));
        resolve(new Response(xhr.responseText || null, { status: xhr.status }));
      };
      xhr.send((init?.body ?? null) as XMLHttpRequestBodyInit | null);
    });
  }

  private async request<T>(
    path: string,
    init?: RequestInit,
    onUploadProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    const key = await this.getKey();
    if (!key) throw new AuthError();

    const url = new URL(path, this.baseUrl());
    const headers = new Headers(init?.headers);
    headers.set("Key", key);
    let resp: Response;
    try {
      resp = onUploadProgress
        ? await this.requestXhr(url, init, headers, signal, onUploadProgress)
        : await fetch(url, { ...init, headers, signal });
    } catch (e) {
      if (isAbortError(e)) throw e;
      throw new Error(
        vscode.l10n.t(
          "Network error: {0}",
          e instanceof Error ? e.message : String(e),
        ),
      );
    }
    if (resp.status === 401 || resp.status === 403) throw new AuthError();
    const fail = (code: number) =>
      new ApiError(vscode.l10n.t("Request failed (code {0})", code), code);
    const text = await resp.text();
    let wrap: CommonRespWrap<T> | undefined;
    if (text)
      try {
        wrap = JSON.parse(text) as CommonRespWrap<T>;
      } catch {
        throw fail(resp.status);
      }

    // Any JSON that isn't the server's wrap is not success — HTTP 200 from a
    // proxy/gateway error page would otherwise read as a fake upload.
    if (wrap && wrap.code !== 200) {
      if (wrap.code === NO_PERMISSION_CODE) throw new AuthError();
      throw wrap.msg ? new ApiError(wrap.msg, wrap.code) : fail(wrap.code);
    }

    if (!resp.ok) throw fail(resp.status);

    return wrap?.data;
  }

  async listBuckets(): Promise<string[]> {
    const data = await this.request<{ bucket_list: string[] }>("api/buckets");
    return data?.bucket_list ?? [];
  }

  async listFiles(bucket: string, location: string): Promise<FileMeta[]> {
    const params = new URLSearchParams({ bucket, location });
    const data = await this.request<{ file_list: FileMeta[] }>(
      `api/files?${params}`,
    );
    return data?.file_list ?? [];
  }

  async upload(
    bucket: string,
    location: string,
    fileName: string,
    data: Uint8Array,
    opts: { convertWebp?: boolean; useUuid?: boolean } = {},
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const form = new FormData();
    form.append("file", new Blob([data as BlobPart]), fileName);
    form.append("bucket", bucket);
    form.append("location", location);
    form.append("convert_webp", opts.convertWebp ? "true" : "false");
    form.append("use_uuid", opts.useUuid ? "true" : "false");
    await this.request<UploadResp>(
      "api/upload",
      { method: "POST", body: form },
      onProgress,
      signal,
    );
  }

  async delete(bucket: string, objectKey: string): Promise<void> {
    const form = new FormData();
    form.append("bucket", bucket);
    form.append("object_key", objectKey);
    await this.request<null>("api/delete", { method: "DELETE", body: form });
  }

  private encodedPath(objectKey: string): string {
    return objectKey.split("/").map(encodeURIComponent).join("/");
  }

  /** Public (unauthenticated) file URL. */
  fileUrl(bucket: string, objectKey: string): string {
    return `${this.publicBase()}files/${encodeURIComponent(bucket)}/${this.encodedPath(objectKey)}`;
  }

  /** Public (unauthenticated) image thumbnail URL. */
  thumbnailUrl(bucket: string, objectKey: string): string {
    return `${this.publicBase()}thumbnails/${encodeURIComponent(bucket)}/${this.encodedPath(objectKey)}`;
  }

  async download(
    bucket: string,
    objectKey: string,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
    fallbackTotal = 0,
    limitBytes?: number,
  ): Promise<{ bytes: Uint8Array; truncated: boolean }> {
    const url = this.fileUrl(bucket, objectKey);
    let resp: Response;
    try {
      resp = await fetch(url, { signal });
    } catch (e) {
      if (isAbortError(e)) throw e;
      throw new Error(
        vscode.l10n.t(
          "Network error while downloading: {0}",
          e instanceof Error ? e.message : String(e),
        ),
      );
    }
    if (!resp.ok)
      throw new ApiError(
        vscode.l10n.t("Download failed (HTTP {0})", resp.status),
        resp.status,
      );

    // Stream when progress is wanted or the read is capped; arrayBuffer would
    // load the whole file into memory before the limit is applied.
    if (!resp.body || (!onProgress && limitBytes === undefined)) {
      const buf = new Uint8Array(await resp.arrayBuffer());
      const truncated = limitBytes !== undefined && buf.length > limitBytes;
      return { bytes: truncated ? buf.slice(0, limitBytes) : buf, truncated };
    }

    // total 0 = unknown size; onProgress still reports received bytes.
    const total = Number(resp.headers.get("content-length")) || fallbackTotal;
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    let truncated = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress?.(loaded, total);
      // A chunk that crosses the cap proves the body has more; a chunk that
      // ends exactly on it must not — keep reading for the done verdict.
      if (limitBytes !== undefined && loaded > limitBytes) {
        truncated = true;
        break;
      }
    }
    if (truncated) await reader.cancel().catch(() => {});
    const bytes = new Uint8Array(truncated ? limitBytes! : loaded);
    let offset = 0;
    for (const chunk of chunks) {
      if (offset >= bytes.length) break;
      const part = chunk.subarray(0, bytes.length - offset);
      bytes.set(part, offset);
      offset += part.byteLength;
    }
    return { bytes, truncated };
  }
}
