import * as vscode from "vscode";

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly code: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export class AuthError extends Error {
  constructor(message = vscode.l10n.t("Invalid or missing API key")) {
    super(message);
    this.name = "AuthError";
  }
}

export class ConfigError extends Error {
  constructor(
    message = vscode.l10n.t("Cube OSS backend URL is not configured"),
  ) {
    super(message);
    this.name = "ConfigError";
  }
}
