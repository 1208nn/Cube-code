import * as vscode from "vscode";
import { isAbortError } from "./util";

export interface FileMeta {
  name: string;
  type?: "dir" | "image";
  size?: number;
  last_modified?: string;
  object_key?: string;
}

interface CommonRespWrap<T> {
  code: number;
  msg: string;
  data: T;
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

export class ConfigError extends Error {
  constructor(
    message = vscode.l10n.t("Cube OSS backend URL is not configured"),
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

const OK_CODE = 200;

const abortError = () => new DOMException("Aborted", "AbortError");

export class CubeClient {
  constructor(
    private readonly getApiUrl: () => string,
    private readonly getKey: () => Promise<string | undefined>,
  ) {}

  private baseUrl(): string {
    const url = this.getApiUrl().trim();
    if (!url) throw new ConfigError();
    return url.endsWith("/") ? url : url + "/";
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
      xhr.open(init?.method ?? "POST", url.toString());
      headers.forEach((value, name) => xhr.setRequestHeader(name, value));
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(e.loaded, e.total);
      };
      const onAbort = () => xhr.abort();
      xhr.onloadend = () => signal?.removeEventListener("abort", onAbort);
      if (signal) {
        if (signal.aborted) return reject(abortError());
        signal.addEventListener("abort", onAbort, { once: true });
      }
      xhr.onabort = () => reject(abortError());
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
  ): Promise<T> {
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
      throw new ConfigError(
        vscode.l10n.t(
          "Network error: {0}",
          e instanceof Error ? e.message : String(e),
        ),
      );
    }
    if (resp.status === 401 || resp.status === 403) throw new AuthError();
    const text = await resp.text();
    let wrap: CommonRespWrap<T> | undefined;
    if (text)
      try {
        wrap = JSON.parse(text) as CommonRespWrap<T>;
      } catch {
        throw new ApiError(
          vscode.l10n.t("Request failed (code {0})", resp.status),
          resp.status,
        );
      }

    if (wrap && wrap.code !== OK_CODE)
      throw new ApiError(
        wrap.msg || vscode.l10n.t("Request failed (code {0})", wrap.code),
        wrap.code,
      );

    if (!resp.ok)
      throw new ApiError(
        vscode.l10n.t("Request failed (code {0})", resp.status),
        resp.status,
      );

    return wrap?.data as T;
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
    await this.request<unknown>(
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
    await this.request<unknown>("api/delete", { method: "DELETE", body: form });
  }

  private encodedPath(objectKey: string): string {
    return objectKey.split("/").map(encodeURIComponent).join("/");
  }

  /** Public (unauthenticated) file URL. */
  fileUrl(bucket: string, objectKey: string): string {
    return `${this.baseUrl()}files/${encodeURIComponent(bucket)}/${this.encodedPath(objectKey)}`;
  }

  /** Public (unauthenticated) image thumbnail URL. */
  thumbnailUrl(bucket: string, objectKey: string): string {
    return `${this.baseUrl()}thumbnails/${encodeURIComponent(bucket)}/${this.encodedPath(objectKey)}`;
  }

  async download(
    bucket: string,
    objectKey: string,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
    fallbackTotal = 0,
  ): Promise<Uint8Array> {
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

    if (!onProgress || !resp.body)
      return new Uint8Array(await resp.arrayBuffer());

    // total 0 = unknown size; onProgress still reports received bytes.
    const total = Number(resp.headers.get("content-length")) || fallbackTotal;
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress(loaded, total);
    }
    const bytes = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }
}
