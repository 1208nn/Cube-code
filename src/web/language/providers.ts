import * as vscode from "vscode";
import type { StorageBackend } from "../types";
import { ConfigError } from "../backends/errors";
import type { BackendRegistry } from "../backends/registry";
import { formatBytes, TtlMemo } from "../util";
import type { CubeRef, RefMatcher } from "./scanner";
import { buildMatchers, decode, extractRefs } from "./scanner";

const { t } = vscode.l10n;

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

const refRange = (document: vscode.TextDocument, ref: CubeRef) =>
  new vscode.Range(
    document.positionAt(ref.index),
    document.positionAt(ref.index + ref.length),
  );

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
  let end = -1;
  for (const m of matchers) {
    const at = m.prefix ? lineText.lastIndexOf(m.prefix) : -1;
    if (at !== -1) end = Math.max(end, at + m.prefix!.length);
  }
  if (end < 0) return undefined;
  const rest = lineText.slice(end);
  if (/[\s"'()<>]/.test(rest)) return undefined;
  const firstSlash = rest.indexOf("/");
  if (firstSlash === -1) return { bucket: "", dir: "", partial: rest };
  const lastSlash = rest.lastIndexOf("/");
  return {
    bucket: decode(rest.slice(0, firstSlash)),
    dir: decode(rest.slice(firstSlash + 1, lastSlash)),
    partial: rest.slice(lastSlash + 1),
  };
}

// #endregion

// #region Backend resolution
type StatResult = { backend: StorageBackend; stat: vscode.FileStat };

const candidateIds = (deps: LanguageDeps, backendId?: string): string[] =>
  backendId ? [backendId] : deps.registry.list().map((b) => b.id);

/** Owned refs try only their backend; ownerless (custom pattern) ones try each.
 * Throws the last error; no candidate at all = unconfigured (ConfigError). */
async function statRef(deps: LanguageDeps, ref: CubeRef): Promise<StatResult> {
  let lastError: Error | undefined;
  const ids = candidateIds(deps, ref.backendId);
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
// Shared stat memo; invalidateStatCache clears it wholesale.
const STAT_TTL = 30_000;
const statMemo = new TtlMemo<StatResult>(STAT_TTL);

export const invalidateStatCache = () => statMemo.clear();

function statRefCached(deps: LanguageDeps, ref: CubeRef): Promise<StatResult> {
  const cacheKey = JSON.stringify([ref.backendId ?? "", ref.bucket, ref.key]);
  return statMemo.get(cacheKey, () => statRef(deps, ref));
}

async function refUri(
  deps: LanguageDeps,
  ref: CubeRef,
): Promise<vscode.Uri | undefined> {
  if (ref.backendId) return cubeUri(ref.backendId, ref.bucket, ref.key);
  return statRefCached(deps, ref)
    .then(({ backend }) => cubeUri(backend.id, ref.bucket, ref.key))
    .catch(() => undefined);
}

async function completionEntries(
  deps: LanguageDeps,
  lineText: string,
  matchers: RefMatcher[],
  parsed: RefPrefix,
): Promise<{ name: string; isDir: boolean }[]> {
  if (!parsed.bucket) {
    const lists = await Promise.all(
      deps.registry.list().map((b) =>
        deps.registry
          .get(b.id)!
          .listBuckets()
          .catch(() => [] as string[]),
      ),
    );
    return [...new Set(lists.flat())].map((name) => ({ name, isDir: true }));
  }
  const refs = extractRefs(lineText, matchers);
  const backendId = refs[refs.length - 1]?.backendId;
  const candidates = candidateIds(deps, backendId);
  for (const id of candidates)
    try {
      const entries = await vscode.workspace.fs.readDirectory(
        cubeUri(id, parsed.bucket, parsed.dir),
      );
      if (entries.length)
        return entries.map(([name, type]) => ({
          name,
          isDir: type === vscode.FileType.Directory,
        }));
    } catch {}
  return [];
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
          const results = await completionEntries(
            deps,
            lineText,
            matchers,
            parsed,
          );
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
            return uri && new vscode.DocumentLink(refRange(document, ref), uri);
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
        const statRes = await statRefCached(deps, ref).catch(() => undefined);
        // Keep the owning backend even when stat fails: fileUrl still works.
        const backend =
          statRes?.backend ??
          (ref.backendId ? deps.registry.get(ref.backendId) : undefined);
        const url = await Promise.resolve()
          .then(() => backend?.fileUrl(ref.bucket, ref.key))
          .catch(() => undefined);
        // Angle brackets: a key with ")" would otherwise end the link early.
        if (url) md.appendMarkdown(`[${url}](<${url}>)\n\n`);
        if (statRes?.stat)
          md.appendMarkdown(
            `${t("Size: {0}", formatBytes(statRes.stat.size))}\n\n`,
          );
        if (statRes?.stat.mtime)
          md.appendMarkdown(
            t("Modified: {0}", new Date(statRes.stat.mtime).toLocaleString()),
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
      } catch (e) {
        if (!isMissingFile(e)) return;
        const diag = new vscode.Diagnostic(
          refRange(document, ref),
          t(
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
  collection.set(
    document.uri,
    results.filter((d) => d !== undefined),
  );
}
// #endregion
