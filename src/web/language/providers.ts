import * as vscode from "vscode";
import type { StorageBackend } from "../api";
import { ConfigError } from "../api";
import type { BackendRegistry } from "../backends";
import { formatBytes } from "../util";
import type { CubeRef } from "./scanner";
import { buildMatchers, decode, extractRefs } from "./scanner";

export interface LanguageDeps {
  registry: BackendRegistry;
  secrets: vscode.SecretStorage;
}

// A full-text regex scan per request would make hover/links sluggish on huge documents.
export const MAX_DOCUMENT_CHARS = 500_000;

// Uri.from encodes `#`, `?` and `/` in keys; Uri.parse would misread them as syntax.
export const cubeUri = (
  backendId: string,
  bucket: string,
  key: string,
): vscode.Uri =>
  vscode.Uri.from({
    scheme: "cube",
    authority: backendId,
    path: `/${bucket}/${key}`,
  });

// #region Ref scanning
function getMatchers(deps: LanguageDeps) {
  const config = vscode.workspace.getConfiguration("cube-oss");
  return buildMatchers(
    deps.registry.list().map((b) => ({ id: b.id, url: b.url })),
    config.get("references.patterns", []),
  );
}

function refAt(
  deps: LanguageDeps,
  document: vscode.TextDocument,
  position: vscode.Position,
): CubeRef | undefined {
  const text = document.getText();
  if (text.length > MAX_DOCUMENT_CHARS) return undefined;
  const offset = document.offsetAt(position);
  return extractRefs(text, getMatchers(deps)).find(
    (ref) => ref.index <= offset && offset < ref.index + ref.length,
  );
}

interface RefPrefix {
  bucket: string;
  dir: string;
  partial: string;
}

// E.g. "...files/photos/a%20b/im" -> bucket "photos", dir "a b", partial "im".
function refPrefix(lineText: string): RefPrefix | undefined {
  const idx = lineText.lastIndexOf("files/");
  if (idx === -1) return undefined;
  // Require "/" or line start before "files/" so "profiles/" doesn't trigger.
  if (idx > 0 && lineText[idx - 1] !== "/") return undefined;
  const rest = lineText.slice(idx + "files/".length);
  if (/[\s"'()<>]/.test(rest)) return undefined;
  const slash = rest.indexOf("/");
  if (slash === -1) return { bucket: "", dir: "", partial: rest };
  const remainder = rest.slice(slash + 1);
  const lastSlash = remainder.lastIndexOf("/");
  return {
    bucket: decode(rest.slice(0, slash)),
    dir: lastSlash === -1 ? "" : decode(remainder.slice(0, lastSlash)),
    partial: remainder.slice(lastSlash + 1),
  };
}

// #endregion

// #region Backend resolution
type StatResult = { backend: StorageBackend; stat: vscode.FileStat };

/** Owned refs try only their backend; ownerless (custom pattern) ones try each.
 * Throws the last error; no candidate at all = unconfigured (ConfigError). */
async function statRef(deps: LanguageDeps, ref: CubeRef): Promise<StatResult> {
  let lastError: Error | undefined;
  const ids = ref.backendId
    ? [ref.backendId]
    : deps.registry.list().map((b) => b.id);
  for (const id of ids) {
    // List was read before the first await; a backend may have been removed since.
    const backend = deps.registry.get(id);
    if (!backend) continue;
    try {
      return {
        backend,
        stat: await vscode.workspace.fs.stat(
          cubeUri(backend.id, ref.bucket, ref.key),
        ),
      };
    } catch (e) {
      lastError = e instanceof Error ? e : new Error(String(e));
    }
  }
  throw lastError ?? new ConfigError();
}

// #endregion
// Short-lived stat memo: hover/links/definition/validation would otherwise
// re-stat the same reference many times per minute.
const STAT_TTL = 30_000;
interface StatCacheEntry {
  at: number;
  value: Promise<StatResult>;
}
const statCache = new Map<string, StatCacheEntry>();

export function invalidateStatCache(): void {
  statCache.clear();
}

function statRefCached(deps: LanguageDeps, ref: CubeRef): Promise<StatResult> {
  const cacheKey = `${ref.backendId ?? ""}|${ref.bucket}|${ref.key}`;
  const now = Date.now();
  const hit = statCache.get(cacheKey);
  if (hit && now - hit.at < STAT_TTL) return hit.value;
  // Sweep expired entries too; nothing else evicts them between reads.
  for (const [key, entry] of statCache)
    if (now - entry.at >= STAT_TTL) statCache.delete(key);
  // Only cache successes; a cached rejection would poison hover/diagnostics
  // for the whole TTL.
  const value = statRef(deps, ref).catch((e) => {
    statCache.delete(cacheKey);
    throw e;
  });
  statCache.set(cacheKey, { at: now, value });
  return value;
}

/** Owned refs link directly; ownerless ones resolve to the backend that has the file. */
async function refUri(
  deps: LanguageDeps,
  ref: CubeRef,
): Promise<vscode.Uri | undefined> {
  if (ref.backendId) return cubeUri(ref.backendId, ref.bucket, ref.key);
  try {
    const { backend } = await statRefCached(deps, ref);
    return cubeUri(backend.id, ref.bucket, ref.key);
  } catch {
    return undefined;
  }
}

// #region Providers
export function registerProviders(
  deps: LanguageDeps,
  selector: vscode.DocumentSelector,
): vscode.Disposable[] {
  return [
    vscode.languages.registerCompletionItemProvider(
      selector,
      {
        async provideCompletionItems(document, position) {
          const lineStart = new vscode.Position(position.line, 0);
          const lineText = document.getText(
            new vscode.Range(lineStart, position),
          );
          const parsed = refPrefix(lineText);
          if (!parsed) return undefined;
          try {
            let results: { name: string; isDir: boolean }[] = [];
            if (parsed.bucket) {
              // The ref nearest the cursor names its backend; ownerless
              // (custom pattern) refs try each backend.
              const refs = extractRefs(lineText, getMatchers(deps));
              const backendId = refs[refs.length - 1]?.backendId;
              const matched = backendId
                ? deps.registry.get(backendId)
                : undefined;
              const candidates = matched ? [matched] : deps.registry.list();
              for (const b of candidates)
                try {
                  const entries = await vscode.workspace.fs.readDirectory(
                    cubeUri(b.id, parsed.bucket, parsed.dir),
                  );
                  if (!entries.length) continue;
                  results = entries.map(([name, type]) => ({
                    name,
                    isDir: type === vscode.FileType.Directory,
                  }));
                  break;
                } catch {
                  results = [];
                }
            } else {
              const buckets = new Set<string>();
              for (const b of deps.registry.list()) {
                const backend = deps.registry.get(b.id);
                if (!backend) continue;
                try {
                  for (const bucket of await backend.listBuckets())
                    buckets.add(bucket);
                } catch {
                  // Skip unreachable backends.
                }
              }
              results = [...buckets].map((name) => ({ name, isDir: true }));
            }
            const range = new vscode.Range(
              position.line,
              position.character - parsed.partial.length,
              position.line,
              position.character,
            );
            return results.map(({ name, isDir }) => {
              const item = new vscode.CompletionItem(
                name,
                isDir
                  ? vscode.CompletionItemKind.Folder
                  : vscode.CompletionItemKind.File,
              );
              item.insertText = isDir ? `${name}/` : name;
              item.range = range;
              return item;
            });
          } catch {
            return undefined;
          }
        },
      },
      "/",
      ".",
    ),

    // Ctrl+Click must open the cube editor, not the public URL in a browser.
    // Built-in URL detection wins over DefinitionProvider, but a more-specific
    // DocumentLinkProvider replaces overlapping built-in links (LinksList._union).
    vscode.languages.registerDocumentLinkProvider(selector, {
      async provideDocumentLinks(document) {
        if (document.getText().length > MAX_DOCUMENT_CHARS) return undefined;
        const refs = extractRefs(document.getText(), getMatchers(deps));
        const links = await Promise.all(
          refs.map(async (ref) => {
            const uri = await refUri(deps, ref);
            return (
              uri &&
              new vscode.DocumentLink(
                new vscode.Range(
                  document.positionAt(ref.index),
                  document.positionAt(ref.index + ref.length),
                ),
                uri,
              )
            );
          }),
        );
        return links.filter((l): l is vscode.DocumentLink => Boolean(l));
      },
    }),

    vscode.languages.registerDefinitionProvider(selector, {
      async provideDefinition(document, position) {
        const ref = refAt(deps, document, position);
        if (!ref) return undefined;
        const uri = await refUri(deps, ref);
        return uri && new vscode.Location(uri, new vscode.Position(0, 0));
      },
    }),

    vscode.languages.registerHoverProvider(selector, {
      async provideHover(document, position) {
        const ref = refAt(deps, document, position);
        if (!ref) return undefined;
        const md = new vscode.MarkdownString();
        md.appendMarkdown("**");
        md.appendText(ref.key.split("/").pop()!);
        md.appendMarkdown("**\n\n");
        // Keep the owning backend even when stat fails: fileUrl still works.
        let backend = ref.backendId
          ? deps.registry.get(ref.backendId)
          : undefined;
        let stat: vscode.FileStat | undefined;
        try {
          ({ backend, stat } = await statRefCached(deps, ref));
        } catch {
          // Ownerless and found nowhere: degrade to a name-only hover.
        }
        let url: string | undefined;
        try {
          url = backend?.fileUrl(ref.bucket, ref.key);
        } catch {
          // Empty apiUrl makes fileUrl throw; degrade to name-only hover.
        }
        // Angle brackets: a key with ")" would otherwise end the link early.
        if (url) md.appendMarkdown(`[${url}](<${url}>)\n\n`);
        if (stat?.size !== undefined)
          md.appendMarkdown(
            `${vscode.l10n.t("Size: {0}", formatBytes(stat.size))}\n\n`,
          );

        if (stat?.mtime)
          md.appendMarkdown(
            vscode.l10n.t(
              "Modified: {0}",
              new Date(stat.mtime).toLocaleString(),
            ),
          );

        return { contents: [md] };
      },
    }),
  ];
}

// #endregion

// #region Validation
// Only a definite miss is a missing reference: auth, config, network and server
// errors say nothing about the file, so they must not cry wolf. Exported for
// unit tests — this rule decides whether a diagnostic is shown at all.
export const isMissingFile = (e: unknown): boolean =>
  e instanceof vscode.FileSystemError && e.code === "FileNotFound";

const VALIDATE_BATCH = 4;

export async function validateDocument(
  deps: LanguageDeps,
  collection: vscode.DiagnosticCollection,
  document: vscode.TextDocument,
): Promise<void> {
  const { version } = document;
  const refs = extractRefs(document.getText(), getMatchers(deps));
  const tasks = refs.map((ref) => async () => {
    try {
      await statRefCached(deps, ref);
      return undefined;
    } catch (e) {
      // Offline, 5xx or unconfigured must not nag on every file: stay silent.
      if (!isMissingFile(e)) return "silent" as const;
      const diag = new vscode.Diagnostic(
        new vscode.Range(
          document.positionAt(ref.index),
          document.positionAt(ref.index + ref.length),
        ),
        vscode.l10n.t(
          "Cube reference points to a missing file: {0}/{1}",
          ref.bucket,
          ref.key,
        ),
        vscode.DiagnosticSeverity.Warning,
      );
      diag.source = "cube-oss";
      return diag;
    }
  });
  const results: (vscode.Diagnostic | "silent" | undefined)[] = [];
  for (let i = 0; i < tasks.length; i += VALIDATE_BATCH) {
    if (document.isClosed || document.version !== version) return;
    results.push(
      ...(await Promise.all(
        tasks.slice(i, i + VALIDATE_BATCH).map((task) => task()),
      )),
    );
  }
  if (document.isClosed || document.version !== version) return;
  // Clear only when every ref is on an unconfigured/unreachable backend;
  // otherwise one silent backend would hide real warnings on the others.
  if (results.every((r) => r === "silent")) {
    collection.set(document.uri, []);
    return;
  }
  collection.set(
    document.uri,
    results.filter(
      (r): r is vscode.Diagnostic => r instanceof vscode.Diagnostic,
    ),
  );
}
// #endregion
