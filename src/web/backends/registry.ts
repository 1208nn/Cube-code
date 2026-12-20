import type * as vscode from "vscode";
import type {
  BackendConfig,
  BackendType,
  BucketRef,
  StorageBackend,
} from "../types";
import { CubeClient } from "./cube";
import { S3Client } from "./s3";
import type { S3Credentials } from "./sigv4";
import {
  apiKeySecret,
  backendIdFromUrl,
  backendNameFromUrl,
  getBackends,
  getDefaultBackend,
  hasSettingValue,
  s3CredentialsSecret,
  updateSetting,
} from "../state";

/** Hands out a client per backend; clients read config and credentials via closures. */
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

  async hasApiKey(): Promise<boolean> {
    return this.anySecret(apiKeySecret);
  }

  async hasS3Credentials(): Promise<boolean> {
    return this.anySecret(s3CredentialsSecret);
  }

  async setS3Credentials(id: string, creds: S3Credentials): Promise<void> {
    await this.secrets.store(s3CredentialsSecret(id), JSON.stringify(creds));
  }

  async clearS3Credentials(id: string): Promise<void> {
    await this.secrets.delete(s3CredentialsSecret(id));
  }

  private async anySecret(keyOf: (id: string) => string): Promise<boolean> {
    for (const b of this.list())
      if ((await this.secrets.get(keyOf(b.id))) !== undefined) return true;
    return false;
  }

  private async readS3Credentials(
    id: string,
  ): Promise<S3Credentials | undefined> {
    const raw = await this.secrets.get(s3CredentialsSecret(id));
    return raw ? (JSON.parse(raw) as S3Credentials) : undefined;
  }

  /** Name is derived from the URL; duplicates get a numeric suffix. */
  async addBackend(
    url: string,
    type: BackendType = "cube",
    region?: string,
  ): Promise<BackendConfig> {
    const trimmed = url.trim();
    const taken = new Set(this.list().map((b) => b.name));
    const base = backendNameFromUrl(trimmed);
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base} (${n})`;
    const backend: BackendConfig = {
      id: backendIdFromUrl(trimmed),
      name,
      url: trimmed,
      type,
    };
    if (type === "s3" && region) backend.region = region;
    await this.write([...this.list(), backend]);
    return backend;
  }

  async updateBackend(id: string, url: string): Promise<void> {
    const trimmed = url.trim();
    const next = backendIdFromUrl(trimmed);
    await this.write(
      this.list().map((b) => (b.id === id ? { ...b, url: trimmed } : b)),
    );
    if (next !== id)
      // Both credential kinds follow the backend across its id change.
      for (const keyOf of [apiKeySecret, s3CredentialsSecret]) {
        const secret = await this.secrets.get(keyOf(id));
        if (secret !== undefined) {
          await this.secrets.store(keyOf(next), secret);
          await this.secrets.delete(keyOf(id));
        }
      }
  }

  async removeBackend(id: string): Promise<void> {
    await this.write(this.list().filter((b) => b.id !== id));
    for (const keyOf of [apiKeySecret, s3CredentialsSecret])
      await this.secrets.delete(keyOf(id));
  }

  async renameBackend(id: string, name: string): Promise<void> {
    // default.backend references the backend by name; keep it in sync.
    const isDefault = getDefaultBackend()?.id === id;
    await this.write(
      this.list().map((b) => (b.id === id ? { ...b, name } : b)),
    );
    if (isDefault) await updateSetting("default.backend", name);
  }

  /** Empty input clears the CDN so public URLs fall back to the backend URL. */
  async setCdnUrl(id: string, cdn: string): Promise<void> {
    await this.write(
      this.list().map((b) =>
        b.id === id ? { ...b, cdn: cdn.trim() || undefined } : b,
      ),
    );
  }

  /** An unqualified bucket uses the first backend; a named one must match exactly. */
  resolveBucketRef(
    ref: BucketRef,
  ): { backendId: string; bucket: string } | undefined {
    const backend = ref.backend ? this.pick(ref.backend) : this.pick();
    return backend && { backendId: backend.id, bucket: ref.bucket };
  }

  private client(id: string): StorageBackend {
    const backend = this.list().find((b) => b.id === id);
    if (backend?.type === "s3")
      return new S3Client(
        () => this.list().find((b) => b.id === id),
        async () => this.readS3Credentials(id),
        id,
      );
    return new CubeClient(
      () => this.list().find((b) => b.id === id),
      async () => this.secrets.get(apiKeySecret(id)),
      id,
    );
  }

  private async write(backends: BackendConfig[]): Promise<void> {
    await updateSetting(
      "backend.entries",
      Object.fromEntries(backends.map((b) => [b.name, b.url])),
    );
    const cdn = Object.fromEntries(
      // Already trimmed by getBackends/setCdnUrl.
      backends.filter((b) => b.cdn).map((b) => [b.url, b.cdn!]),
    );
    // Don't seed an empty map for users who never touch the CDN.
    if (Object.keys(cdn).length || hasSettingValue("backend.cdn"))
      await updateSetting("backend.cdn", cdn);
    const types = Object.fromEntries(backends.map((b) => [b.url, b.type]));
    if (Object.keys(types).length || hasSettingValue("backend.types"))
      await updateSetting("backend.types", types);
    const regions = Object.fromEntries(
      backends.filter((b) => b.region).map((b) => [b.url, b.region!]),
    );
    if (Object.keys(regions).length || hasSettingValue("backend.regions"))
      await updateSetting("backend.regions", regions);
  }
}
