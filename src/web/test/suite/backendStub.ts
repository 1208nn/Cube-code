import * as assert from "assert";
import type { FileMeta, StorageBackend } from "../../types";

export const eq: typeof assert.strictEqual = assert.strictEqual;
export const deq: typeof assert.deepStrictEqual = assert.deepStrictEqual;

/** Restore a global after each test in the current suite. */
export const restoreGlobal = <K extends keyof typeof globalThis>(key: K) => {
  const original = globalThis[key];
  teardown(() => {
    globalThis[key] = original;
  });
};

/** Fills a FileMeta with defaults so stubs only state what a test reads. */
export const file = (name: string, over: Partial<FileMeta> = {}): FileMeta => ({
  name,
  type: "text",
  size: 0,
  last_modified: "",
  object_key: name,
  ...over,
});

/** All-noop StorageBackend stub; pass overrides for the methods under test. */
export const fakeBackend = (
  overrides: Partial<StorageBackend> = {},
): StorageBackend => ({
  id: "b",
  listBuckets: async () => [],
  listFiles: async () => [],
  upload: async () => undefined,
  delete: async () => {},
  fileUrl: () => "",
  thumbnailUrl: () => "",
  download: async () => ({ bytes: new Uint8Array(), truncated: false }),
  ...overrides,
});

/** In-memory secrets stub recording `store:`/`delete:` calls. */
export const fakeSecrets = (initial: Record<string, string> = {}) => {
  const values: Record<string, string> = { ...initial };
  const calls: string[] = [];
  return {
    calls,
    clear: () => {
      for (const key of Object.keys(values)) delete values[key];
    },
    get: async (key: string) => values[key],
    store: async (key: string, value: string) => {
      values[key] = value;
      calls.push(`store:${key}`);
    },
    delete: async (key: string) => {
      delete values[key];
      calls.push(`delete:${key}`);
    },
  };
};
