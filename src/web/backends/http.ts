import * as vscode from "vscode";
import { isAbortError } from "../util";

const { t } = vscode.l10n;

const abortError = () => new DOMException("Aborted", "AbortError");

// Shared transport-error wording; abort errors pass through for cancellation.
function failNetwork(e: unknown, downloading: boolean): never {
  if (isAbortError(e)) throw e;
  const message = e instanceof Error ? e.message : String(e);
  throw new Error(
    downloading
      ? vscode.l10n.t("Network error while downloading: {0}", message)
      : vscode.l10n.t("Network error: {0}", message),
  );
}

// XHR is the only browser API that reports upload progress; fetch cannot.
export function requestXhr(
  url: URL,
  init: RequestInit | undefined,
  headers: Headers,
  signal: AbortSignal | undefined,
  onProgress?: (loaded: number, total: number) => void,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    // Stall watchdog, not a hard timeout: slow-but-flowing uploads survive.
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
      if (e.lengthComputable) onProgress?.(e.loaded, e.total);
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
      reject(stalled ? new Error(t("Request timed out")) : abortError());
    xhr.onerror = () => reject(new Error(t("The connection failed")));
    xhr.onload = () => {
      if (!xhr.status) return reject(new Error(t("The connection failed")));
      resolve(new Response(xhr.responseText || null, { status: xhr.status }));
    };
    xhr.send((init?.body ?? null) as XMLHttpRequestBodyInit | null);
  }).catch((e) => failNetwork(e, false));
}

export async function readBody(
  resp: Response,
  onProgress?: (loaded: number, total: number) => void,
  fallbackTotal = 0,
  limitBytes?: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  // Stream for progress/caps; arrayBuffer loads the whole file before capping.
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
    // Only a chunk crossing the cap proves truncation; exact-boundary needs the done verdict.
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

export function networkFetch(
  url: URL | string,
  init: RequestInit,
  downloading: boolean,
): Promise<Response> {
  return fetch(url, init).catch((e) => failNetwork(e, downloading));
}
