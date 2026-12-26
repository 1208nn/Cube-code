import * as vscode from "vscode";

type Progress = vscode.Progress<{ message?: string; increment?: number }>;

export const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Directory part of an object key; "" when the key has no slash. */
export const parentLocation = (key: string): string => {
  const idx = key.lastIndexOf("/");
  return idx === -1 ? "" : key.slice(0, idx);
};

/** Object key of `name` inside `location`; `name` itself at bucket root. */
export const joinKey = (location: string, name: string): string =>
  location ? `${location}/${name}` : name;

/** Dir list cache key (tree + fs); backend id keeps same-named buckets apart. */
export const dirCacheKey = (
  backendId: string,
  bucket: string,
  location: string,
): string => `${backendId}::${bucket}::${location}`;

// #region Caches
// Dir-listing cache shared by tree + fs: cache hit wins, concurrent loads
// share one promise. Optional ttl expires cached values on read.
export class DirListCache<T> {
  private readonly cache = new Map<string, { at: number; value: T }>();
  private readonly inFlight = new Map<
    string,
    { at: number; promise: Promise<T> }
  >();

  // Bumped on invalidation: pre-bump listings must not write stale results back.
  private epoch = 0;

  constructor(private readonly ttl = Infinity) {}

  list(key: string, load: () => Promise<T>): Promise<T> {
    const cached = this.get(key);
    if (cached !== undefined) return Promise.resolve(cached);
    const entry = this.inFlight.get(key);
    if (entry && Date.now() - entry.at < this.ttl) return entry.promise;
    const { epoch } = this;
    const promise = load().then((v) => {
      if (epoch === this.epoch && this.inFlight.get(key)?.promise === promise)
        this.cache.set(key, { at: Date.now(), value: v });
      return v;
    });
    this.inFlight.set(key, { at: Date.now(), promise });
    const settle = () => {
      if (this.inFlight.get(key)?.promise === promise)
        this.inFlight.delete(key);
    };
    promise.then(settle, settle);
    return promise;
  }

  get(key: string): T | undefined {
    const hit = this.cache.get(key);
    return hit && Date.now() - hit.at < this.ttl ? hit.value : undefined;
  }

  // Drops the listing, its ancestors, and the bucket root: stale parents
  // would hide new files.
  invalidate(backendId: string, bucket: string, location: string): void {
    this.epoch++;
    for (let loc = location; ; loc = parentLocation(loc)) {
      this.cache.delete(dirCacheKey(backendId, bucket, loc));
      if (!loc) break;
    }
    this.inFlight.clear();
  }

  clear(): void {
    this.epoch++;
    this.cache.clear();
    this.inFlight.clear();
  }
}

// #endregion

// #region Progress & cancellation
export const isAbortError = (e: unknown): boolean =>
  e instanceof Error && e.name === "AbortError";

export function abortSignal(
  ...tokens: (vscode.CancellationToken | undefined)[]
): AbortSignal {
  const controller = new AbortController();
  const subs: vscode.Disposable[] = [];
  const abort = () => {
    controller.abort();
    for (const s of subs) s.dispose();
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
    (progress, token) =>
      fn(progress, token).catch((e: unknown) => {
        if (!isAbortError(e)) throw e;
        return false;
      }),
  );
}

/** withProgress increment is a delta, not an absolute percentage. */
function progressReporter(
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
  // Rounding can reach 1024.0; bump the unit so 1048575 B reads 1.0 MB.
  while (Number(value.toFixed(1)) >= 1024 && i < units.length - 1) {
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
// #endregion
