import * as vscode from "vscode";
import type { StorageBackend } from "../types";
import { ConfigError } from "../backends/errors";
import type { BackendRegistry } from "../backends/registry";
import { formatBytes, TtlMemo } from "../util";
import type { CubeRef, RefMatcher } from "./scanner";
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
let cachedKey = "";
let cachedMatchers: RefMatcher[] = [];

function getMatchers(deps: LanguageDeps) {
  const config = vscode.workspace.getConfiguration("cube-oss");
  const backends = deps.registry.list();
  const patterns = config.get<string[]>("references.patterns", []);
  const key = JSON.stringify([backends, patterns]);
  if (key !== cachedKey) {
    cachedKey = key;
    cachedMatchers = buildMatchers(backends, patterns);
  }
  return cachedMatchers;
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
// Exported for unit tests. The split point comes from the matcher's prefix,
// so Cube's `files/` and S3's endpoint-less path need no separate parsing.
export function refPrefix(
  lineText: string,
  matchers: RefMatcher[],
): RefPrefix | undefined {
  // The matcher prefix ending nearest the cursor names the ref being typed.
  let best: { prefix: string; end: number } | undefined;
  for (const m of matchers) {
    if (!m.prefix) continue;
    const at = lineText.lastIndexOf(m.prefix);
    if (at === -1) continue;
    const end = at + m.prefix.length;
    if (!best || end > best.end) best = { prefix: m.prefix, end };
  }
  if (!best) return undefined;
  const rest = lineText.slice(best.end);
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
// re-stat the same reference many times per minute. invalidateStatCache
// clears it wholesale, so individual entries only need the TTL expiry.
const STAT_TTL = 30_000;
const statMemo = new TtlMemo<StatResult>(STAT_TTL);

export function invalidateStatCache(): void {
  statMemo.clear();
}

function statRefCached(deps: LanguageDeps, ref: CubeRef): Promise<StatResult> {
  const cacheKey = JSON.stringify([ref.backendId ?? "", ref.bucket, ref.key]);
  return statMemo.get(cacheKey, () => statRef(deps, ref));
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
          const matchers = getMatchers(deps);
          const parsed = refPrefix(lineText, matchers);
          if (!parsed) return undefined;
          let results: { name: string; isDir: boolean }[] = [];
          if (parsed.bucket) {
            // The ref nearest the cursor names its backend; ownerless
            // (custom pattern) refs try each backend.
            const refs = extractRefs(lineText, matchers);
            const backendId = refs[refs.length - 1]?.backendId;
            const candidates = backendId
              ? [backendId]
              : deps.registry.list().map((b) => b.id);
            for (const id of candidates)
              try {
                const entries = await vscode.workspace.fs.readDirectory(
                  cubeUri(id, parsed.bucket, parsed.dir),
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
            for (const { id } of deps.registry.list())
              try {
                // list() and get() are both synchronous, so a listed backend always resolves.
                for (const bucket of await deps.registry.get(id)!.listBuckets())
                  buckets.add(bucket);
              } catch {}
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
        const text = document.getText();
        if (text.length > MAX_DOCUMENT_CHARS) return undefined;
        const refs = extractRefs(text, getMatchers(deps));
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
        if (stat)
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

export async function validateDocument(
  deps: LanguageDeps,
  collection: vscode.DiagnosticCollection,
  document: vscode.TextDocument,
  text = document.getText(),
): Promise<void> {
  const { version } = document;
  const results = await Promise.all(
    extractRefs(text, getMatchers(deps)).map(async (ref) => {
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
    }),
  );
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
