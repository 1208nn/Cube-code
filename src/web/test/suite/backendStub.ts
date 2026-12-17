import type { StorageBackend } from "../../api";

/** All-noop StorageBackend stub; pass overrides for the methods under test. */
export const fakeBackend = (
  overrides: Partial<StorageBackend> = {},
): StorageBackend => ({
  id: "b",
  listBuckets: async () => [],
  listFiles: async () => [],
  upload: async () => {},
  delete: async () => {},
  fileUrl: () => "",
  thumbnailUrl: () => "",
  download: async () => ({ bytes: new Uint8Array(), truncated: false }),
  ...overrides,
});
