import * as vscode from "vscode";
import { CubeClient } from "../api";
import {
  documentSelector,
  LanguageDeps,
  registerCompletionProvider,
  registerDefinitionProvider,
  registerDocumentLinkProvider,
  registerHoverProvider,
  validateDocument,
} from "./providers";

const DEBOUNCE_MS = 400;
const MAX_DOCUMENT_CHARS = 500_000;

/**
 * Registers completion/definition/link/hover providers plus reference validation.
 * Validation runs immediately on open, save and active-editor change, and
 * debounced (400ms) on content change; documents over 500k chars are skipped.
 * Diagnostics are per-document and cleared when the document closes.
 */
export function registerLanguageFeatures(
  deps: LanguageDeps,
): vscode.Disposable[] {
  const collection = vscode.languages.createDiagnosticCollection(
    "cube-oss-references",
  );
  const selector = documentSelector();
  const pending = new Map<string, ReturnType<typeof setTimeout>>();

  function validateNow(document: vscode.TextDocument): void {
    if (
      document.uri.scheme === "file" &&
      document.getText().length <= MAX_DOCUMENT_CHARS
    ) {
      void validateDocument(collection, document);
    }
  }

  function validateDebounced(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    const timer = pending.get(key);
    if (timer) {
      clearTimeout(timer);
    }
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
    registerCompletionProvider(deps, selector),
    registerDefinitionProvider(selector),
    registerDocumentLinkProvider(selector),
    registerHoverProvider(deps, selector),
    vscode.workspace.onDidOpenTextDocument(validateNow),
    vscode.workspace.onDidChangeTextDocument((e) =>
      validateDebounced(e.document),
    ),
    vscode.workspace.onDidSaveTextDocument(validateNow),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) {
        validateNow(editor.document);
      }
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      const key = doc.uri.toString();
      const timer = pending.get(key);
      if (timer) {
        clearTimeout(timer);
      }
      pending.delete(key);
      collection.delete(doc.uri);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration("cube-oss.references") ||
        e.affectsConfiguration("cube-oss.apiUrl")
      ) {
        const editor = vscode.window.activeTextEditor;
        if (editor) {
          validateNow(editor.document);
        }
      }
    }),
  ];
}
