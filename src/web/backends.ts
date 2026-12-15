import type * as vscode from "vscode";
import type { StorageBackend } from "./api";
import { CubeClient } from "./api";
import type { BackendConfig, BucketRef } from "./state";
import {
  apiKeySecret,
  backendNameFromUrl,
  getBackends,
  updateSetting,
} from "./state";

/** Hands out a client per backend; clients read url/key via closures. */
export class BackendRegistry {
  constructor(private readonly secrets: vscode.SecretStorage) {}

  list(): BackendConfig[] {
    return getBackends();
  }

  /** The one rule: exact id, then name, never guessed; omitted = first. */
  private pick(idOrName?: string): BackendConfig | undefined {
    const list = this.list();
    return idOrName === undefined
      ? list[0]
      : (list.find((b) => b.id === idOrName) ??
          list.find((b) => b.name === idOrName));
  }

  get(idOrName?: string): StorageBackend | undefined {
    const backend = this.pick(idOrName);
    return backend && this.client(backend.id);
  }

  async setApiKey(id: string, key: string): Promise<void> {
    await this.secrets.store(apiKeySecret(id), key);
  }

  async clearApiKey(id: string): Promise<void> {
    await this.secrets.delete(apiKeySecret(id));
  }

  async addBackend(name: string, url: string): Promise<BackendConfig> {
    const backend: BackendConfig = {
      id: crypto.randomUUID(),
      name: name.trim() || backendNameFromUrl(url.trim()),
      url: url.trim(),
    };
    await this.write([...this.list(), backend]);
    return backend;
  }

  async updateBackend(id: string, url: string): Promise<void> {
    await this.write(this.list().map((b) => (b.id === id ? { ...b, url } : b)));
  }

  async removeBackend(id: string): Promise<void> {
    await this.write(this.list().filter((b) => b.id !== id));
    await this.secrets.delete(apiKeySecret(id));
  }

  /** Dead backend yields undefined so callers re-ask, never guess. */
  resolveBucketRef(
    ref: BucketRef,
  ): { backendId: string; bucket: string } | undefined {
    const backend = this.pick(ref.backend);
    return backend && { backendId: backend.id, bucket: ref.bucket };
  }

  private client(id: string): CubeClient {
    return new CubeClient(
      () => this.list().find((b) => b.id === id)?.url ?? "",
      async () => this.secrets.get(apiKeySecret(id)),
      id,
    );
  }

  private async write(backends: BackendConfig[]): Promise<void> {
    await updateSetting("backends", backends);
  }
}
