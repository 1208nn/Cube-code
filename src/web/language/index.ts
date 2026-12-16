import * as vscode from "vscode";
import type { LanguageDeps } from "./providers";
import {
  invalidateStatCache,
  MAX_DOCUMENT_CHARS,
  registerProviders,
  validateDocument,
} from "./providers";

const DEBOUNCE_MS = 400;

export function registerLanguageFeatures(
  deps: LanguageDeps,
): vscode.Disposable[] {
  const collection = vscode.languages.createDiagnosticCollection(
    "cube-oss-references",
  );
  // Regex scanning is language-independent; "file" excludes virtual/untitled docs.
  const selector: vscode.DocumentSelector = [{ scheme: "file" }];
  const pending = new Map<string, ReturnType<typeof setTimeout>>();

  function validateNow(document: vscode.TextDocument): void {
    if (document.uri.scheme !== "file") return;
    if (document.getText().length > MAX_DOCUMENT_CHARS) {
      collection.delete(document.uri);
      return;
    }
    void validateDocument(deps, collection, document);
  }

  function revalidateAll(): void {
    invalidateStatCache();
    for (const doc of vscode.workspace.textDocuments) validateNow(doc);
  }

  function validateDebounced(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    const timer = pending.get(key);
    if (timer) clearTimeout(timer);
    pending.set(
      key,
      setTimeout(() => {
        pending.delete(key);
        validateNow(document);
      }, DEBOUNCE_MS),
    );
  }

  return [
    collection,
    ...registerProviders(deps, selector),
    vscode.workspace.onDidOpenTextDocument(validateNow),
    vscode.workspace.onDidChangeTextDocument((e) =>
      validateDebounced(e.document),
    ),
    vscode.workspace.onDidSaveTextDocument(validateNow),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) validateNow(editor.document);
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      const key = doc.uri.toString();
      const timer = pending.get(key);
      if (timer) clearTimeout(timer);
      pending.delete(key);
      collection.delete(doc.uri);
    }),
    // Debounced validations must not fire after deactivation.
    new vscode.Disposable(() => {
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration("cube-oss.references") ||
        e.affectsConfiguration("cube-oss.backend.entries")
      )
        // Every open document, not just the focused one: its diagnostics are
        // stale too and would only refresh on the next edit.
        revalidateAll();
    }),
    deps.secrets.onDidChange((e) => {
      if (e.key.startsWith("cube.apiKey")) revalidateAll();
    }),
  ];
}
