import * as vscode from "vscode";
import { AuthError, ConfigError, CubeClient } from "../api";
import { formatSize } from "../tree/types";
import { buildMatchers, CubeRef, extractRefs } from "./scanner";

export interface LanguageDeps {
  client: CubeClient;
}

// A full-text regex scan per request would make hover/links sluggish on huge documents.
export const MAX_DOCUMENT_CHARS = 500_000;

// Regex scanning is language-independent; "file" excludes virtual/untitled docs.
export const documentSelector = (): vscode.DocumentSelector => [
  { scheme: "file" },
];

// Uri.from encodes `#`, `?` and `/` in keys; Uri.parse would misread them as syntax.
export const cubeUri = (bucket: string, key: string): vscode.Uri =>
  vscode.Uri.from({
    scheme: "cube",
    authority: bucket,
    path: `/${key}`,
  });

// #region Ref scanning
function getMatchers() {
  const config = vscode.workspace.getConfiguration("cube-oss");
  return buildMatchers(
    config.get("apiUrl", ""),
    config.get("references.patterns", []),
  );
}
function refAt(
  document: vscode.TextDocument,
  position: vscode.Position,
): CubeRef | undefined {
  if (document.getText().length > MAX_DOCUMENT_CHARS) return undefined;
  const offset = document.offsetAt(position);
  return extractRefs(document.getText(), getMatchers()).find(
    (ref) => ref.index <= offset && offset <= ref.index + ref.length,
  );
}

interface RefPrefix {
  bucket: string;
  dir: string;
  partial: string;
}

// E.g. "...files/photos/a b/im" -> bucket "photos", dir "a b", partial "im".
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
    bucket: rest.slice(0, slash),
    dir: lastSlash === -1 ? "" : remainder.slice(0, lastSlash),
    partial: remainder.slice(lastSlash + 1),
  };
}

// #endregion

// #region Providers
export const registerCompletionProvider = (
  deps: LanguageDeps,
  selector: vscode.DocumentSelector,
): vscode.Disposable =>
  vscode.languages.registerCompletionItemProvider(
    selector,
    {
      async provideCompletionItems(document, position) {
        const lineStart = new vscode.Position(position.line, 0);
        const parsed = refPrefix(
          document.getText(new vscode.Range(lineStart, position)),
        );
        if (!parsed) return undefined;
        try {
          const results = parsed.bucket
            ? (
                await vscode.workspace.fs.readDirectory(
                  cubeUri(parsed.bucket, parsed.dir),
                )
              ).map(([name, type]) => ({
                name,
                isDir: type === vscode.FileType.Directory,
              }))
            : (await deps.client.listBuckets()).map((name) => ({
                name,
                isDir: true,
              }));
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
  );

// Ctrl+Click must open the cube editor, not the public URL in a browser.
// Built-in URL detection wins over DefinitionProvider, but a more-specific
// DocumentLinkProvider replaces overlapping built-in links (LinksList._union).
export const registerDocumentLinkProvider = (
  selector: vscode.DocumentSelector,
): vscode.Disposable =>
  vscode.languages.registerDocumentLinkProvider(selector, {
    provideDocumentLinks(document) {
      if (document.getText().length > MAX_DOCUMENT_CHARS) return undefined;
      return extractRefs(document.getText(), getMatchers()).map(
        (ref) =>
          new vscode.DocumentLink(
            new vscode.Range(
              document.positionAt(ref.index),
              document.positionAt(ref.index + ref.length),
            ),
            cubeUri(ref.bucket, ref.key),
          ),
      );
    },
  });

export const registerDefinitionProvider = (
  selector: vscode.DocumentSelector,
): vscode.Disposable =>
  vscode.languages.registerDefinitionProvider(selector, {
    provideDefinition(document, position) {
      const ref = refAt(document, position);
      if (!ref) return undefined;
      return new vscode.Location(
        cubeUri(ref.bucket, ref.key),
        new vscode.Position(0, 0),
      );
    },
  });

export const registerHoverProvider = (
  deps: LanguageDeps,
  selector: vscode.DocumentSelector,
): vscode.Disposable =>
  vscode.languages.registerHoverProvider(selector, {
    async provideHover(document, position) {
      const ref = refAt(document, position);
      if (!ref) return undefined;
      const md = new vscode.MarkdownString();
      md.appendMarkdown("**");
      md.appendText(ref.key.split("/").pop() ?? ref.key);
      md.appendMarkdown("**\n\n");
      let stat: vscode.FileStat | undefined;
      try {
        stat = await vscode.workspace.fs.stat(cubeUri(ref.bucket, ref.key));
      } catch {
        stat = undefined;
      }
      // Empty apiUrl makes fileUrl throw; degrade to name-only hover.
      let url: string | undefined;
      try {
        url = deps.client.fileUrl(ref.bucket, ref.key);
      } catch {
        url = undefined;
      }
      if (url) md.appendMarkdown(`[${url}](${url})\n\n`);
      if (stat?.size) {
        md.appendMarkdown(
          `${vscode.l10n.t("Size: {0}", formatSize(stat.size))}\n\n`,
        );
      }
      if (stat?.mtime) {
        md.appendMarkdown(
          vscode.l10n.t("Modified: {0}", new Date(stat.mtime).toLocaleString()),
        );
      }
      return { contents: [md] };
    },
  });

// #endregion

// #region Validation
const isSilentError = (e: unknown): boolean =>
  e instanceof AuthError ||
  e instanceof ConfigError ||
  (e instanceof vscode.FileSystemError && e.code === "Unavailable");

const VALIDATE_BATCH = 4;

export async function validateDocument(
  collection: vscode.DiagnosticCollection,
  document: vscode.TextDocument,
): Promise<void> {
  const version = document.version;
  const refs = extractRefs(document.getText(), getMatchers());
  const tasks = refs.map((ref) => async () => {
    try {
      await vscode.workspace.fs.stat(cubeUri(ref.bucket, ref.key));
      return undefined;
    } catch (e) {
      // An unconfigured backend must not nag on every file: clear and stop.
      if (isSilentError(e)) return "silent" as const;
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
  if (results.includes("silent")) {
    collection.set(document.uri, []);
    return;
  }
  collection.set(
    document.uri,
    results.filter((r): r is vscode.Diagnostic => !!r),
  );
}
// #endregion
