import * as vscode from "vscode";

type Progress = vscode.Progress<{ message?: string; increment?: number }>;

export const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Directory part of an object key; "" when the key has no slash. */
export const parentLocation = (key: string): string => {
  const idx = key.lastIndexOf("/");
  return idx === -1 ? "" : key.slice(0, idx);
};

/** Dir list cache key (tree + fs); backend id keeps same-named buckets apart. */
export const dirCacheKey = (
  backendId: string,
  bucket: string,
  location: string,
): string => `${backendId}::${bucket}::${location}`;

/** Drop a dir listing plus its ancestors and the bucket root from a cache. */
export function invalidateDirCache<T>(
  cache: Map<string, T>,
  backendId: string,
  bucket: string,
  location: string,
): void {
  const key = (loc: string) => dirCacheKey(backendId, bucket, loc);
  cache.delete(key(location));
  let ancestor = location;
  while (ancestor.includes("/")) {
    ancestor = ancestor.slice(0, ancestor.lastIndexOf("/"));
    cache.delete(key(ancestor));
  }
  cache.delete(key(""));
}

// Shared dir-listing dedupe (tree + fs): cache hit wins, concurrent loads share
// one promise, and a pre-bump listing is returned but kept out of the cache.
export function cachedListing<T>(
  cache: Map<string, T>,
  inFlight: Map<string, Promise<T>>,
  key: string,
  epoch: () => number,
  load: () => Promise<T>,
): Promise<T> {
  const cached = cache.get(key);
  if (cached) return Promise.resolve(cached);
  let pending = inFlight.get(key);
  if (!pending) {
    const at = epoch();
    inFlight.set(
      key,
      (pending = load().then((v) => {
        if (at === epoch()) cache.set(key, v);
        return v;
      })),
    );
    const settle = () => {
      if (inFlight.get(key) === pending) inFlight.delete(key);
    };
    pending.then(settle, settle);
  }
  return pending;
}

export const isAbortError = (e: unknown): boolean =>
  e instanceof Error && e.name === "AbortError";

export function abortSignal(
  ...tokens: (vscode.CancellationToken | undefined)[]
): AbortSignal {
  const controller = new AbortController();
  const subs: vscode.Disposable[] = [];
  const abort = () => {
    controller.abort();
    subs.forEach((s) => {
      s.dispose();
    });
  };
  for (const token of tokens) {
    if (!token) continue;
    if (token.isCancellationRequested) {
      abort();
      break;
    }
    subs.push(token.onCancellationRequested(abort));
  }
  return controller.signal;
}

/** Cancellable notification progress; resolves true only if fn completed. */
export async function withTransfer(
  title: string,
  fn: (progress: Progress, token: vscode.CancellationToken) => Promise<boolean>,
): Promise<boolean> {
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title,
      cancellable: true,
    },
    async (progress, token) => {
      try {
        return await fn(progress, token);
      } catch (e) {
        if (!isAbortError(e)) throw e;
        return false;
      }
    },
  );
}

/** withProgress increment is a delta, not an absolute percentage. */
export function progressReporter(
  progress: Progress,
): (ratio: number, message?: string) => void {
  let reported = 0;
  let lastMessage: string | undefined;
  return (ratio, message) => {
    const pct = Math.min(100, Math.max(0, Math.round(ratio * 100)));
    if (message !== undefined) lastMessage = message;
    const increment = Math.max(0, pct - reported);
    reported = pct;
    progress.report(
      increment > 0
        ? { increment, message: lastMessage }
        : { message: lastMessage },
    );
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  // Rounding can reach 1024.0; bump the unit so 1048575 B reads 1.0 MB.
  if (Number(value.toFixed(1)) >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toFixed(1)} ${units[i]}`;
}

/** Weighted per-file progress; resolves false when run returns false (cancel). */
export async function withFileProgress<T>(
  progress: Progress,
  items: readonly T[],
  name: (item: T) => string,
  run: (
    item: T,
    label: string,
    onProgress: (loaded: number, total: number) => void,
  ) => Promise<boolean>,
): Promise<boolean> {
  const report = progressReporter(progress);
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const label = name(item);
    report(i / items.length, label);
    let lastPct = -1;
    let lastMessage: string | undefined;
    const keepGoing = await run(item, label, (loaded, bytes) => {
      // Decoded bytes can exceed content-length; cap each file's share.
      const fraction = bytes ? Math.min(loaded / bytes, 0.999) : 0;
      const ratio = (i + fraction) / items.length;
      const pct = Math.round(ratio * 100);
      lastMessage = bytes
        ? `${label} ${formatBytes(loaded)} / ${formatBytes(bytes)}`
        : `${label} ${formatBytes(loaded)}`;
      // Unknown total has no advancing percentage: keep reporting bytes.
      if (pct === lastPct && bytes) return;
      lastPct = pct;
      report(ratio, lastMessage);
    });
    if (!keepGoing) return false;
    report((i + 1) / items.length, lastMessage);
  }
  return true;
}
