import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/** PRD §13.2/§13.3 (superseded 2026-11-26) — the only scope the Hub may request. */
export const DRIVE_APPDATA_SCOPE = "https://www.googleapis.com/auth/drive.appdata";
/** Backwards-compatible alias; the canonical scope is now drive.appdata. */
export const DRIVE_FILE_SCOPE = DRIVE_APPDATA_SCOPE;const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const RECONNECT_MESSAGE = "Please reconnect your Google account to continue backup.";

export class DriveOAuthError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "DriveOAuthError";
    this.code = code;
  }
}

export interface DriveOAuthSettings {
  clientId: string;
  tokenPath: string;
  clientSecretFile?: string;
  redirectUri?: string;
  port?: number;
}

export interface DriveOAuthStatus {
  configured: boolean;
  clientIdConfigured: boolean;
  tokenPathConfigured: boolean;
  tokenPresent: boolean;
  connected: boolean;
  scope: string | null;
  message: string;
}

export interface TokenSet {
  access_token?: string | undefined;
  refresh_token?: string | undefined;
  expiry_date?: number | undefined;
  token_type?: string | undefined;
  scope?: string | undefined;
}

export interface DriveOAuthDeps {
  settings: DriveOAuthSettings;
  fetchFn?: typeof fetch;
  now?: () => number;
  randomId?: () => string;
}

const STATE_TTL_MS = 10 * 60 * 1000;

function readClientSecret(file: string | undefined): string | undefined {
  if (!file || !fs.existsSync(file)) return undefined;
  const raw = fs.readFileSync(file, "utf8").trim();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as {
      installed?: { client_secret?: string };
      web?: { client_secret?: string };
      client_secret?: string;
    };
    const secret = parsed.installed?.client_secret ?? parsed.web?.client_secret ?? parsed.client_secret;
    return secret ? String(secret) : undefined;
  } catch {
    return raw;
  }
}

function readTokenFile(file: string): TokenSet | null {
  try {
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as TokenSet;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * One-time Google Drive consent for the Hub SAL adapter. Produces the 0600
 * token file consumed by GoogleDriveAdapter. No credential value is logged.
 */
export class GoogleDriveOAuthService {
  private readonly settings: DriveOAuthSettings;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly randomId: () => string;
  private readonly states = new Map<string, number>();

  constructor(deps: DriveOAuthDeps) {
    this.settings = deps.settings;
    this.fetchFn = deps.fetchFn ?? fetch;
    this.now = deps.now ?? Date.now;
    this.randomId = deps.randomId ?? (() => crypto.randomBytes(24).toString("base64url"));
  }

  redirectUri(): string {
    if (this.settings.redirectUri) return this.settings.redirectUri;
    const port = this.settings.port ?? 8787;
    return `http://localhost:${port}/api/v1/drive/callback`;
  }

  status(): DriveOAuthStatus {
    const clientIdConfigured = Boolean(this.settings.clientId);
    const tokenPathConfigured = Boolean(this.settings.tokenPath);
    const configured = clientIdConfigured && tokenPathConfigured;
    const token = this.settings.tokenPath ? readTokenFile(this.settings.tokenPath) : null;
    const tokenPresent = Boolean(this.settings.tokenPath && fs.existsSync(this.settings.tokenPath));
    const connected = Boolean(token?.refresh_token);
    return {
      configured,
      clientIdConfigured,
      tokenPathConfigured,
      tokenPresent,
      connected,
      scope: token?.scope ?? null,
      message: connected
        ? "Google Drive backup is connected."
        : configured
          ? "Google Drive backup is not connected yet."
          : "Google Drive backup is not configured on this Hub.",
    };
  }

  begin(): { url: string; state: string; message: string } {
    if (!this.settings.clientId) {
      throw new DriveOAuthError("DRIVE-CONFIG", "Google Drive is not configured on this Hub.");
    }
    if (!this.settings.tokenPath) {
      throw new DriveOAuthError("DRIVE-CONFIG", "Google Drive token storage is not configured.");
    }

    this.pruneStates();
    const state = this.randomId();
    this.states.set(state, this.now() + STATE_TTL_MS);

    const url = new URL(AUTH_URL);
    url.searchParams.set("client_id", this.settings.clientId);
    url.searchParams.set("redirect_uri", this.redirectUri());
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", DRIVE_APPDATA_SCOPE);
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("state", state);

    return {
      url: url.toString(),
      state,
      message: "Open the Google page and approve access. This Hub will finish the connection automatically.",
    };
  }

  async complete(state: string, code: string): Promise<{ connected: true; scope: string }> {
    if (!state || !this.states.has(state)) {
      throw new DriveOAuthError("DRIVE-STATE", "The connection request expired. Please start again.");
    }
    const expires = this.states.get(state) ?? 0;
    this.states.delete(state);
    if (expires < this.now()) {
      throw new DriveOAuthError("DRIVE-STATE", "The connection request expired. Please start again.");
    }
    if (!code) {
      throw new DriveOAuthError("DRIVE-CODE", RECONNECT_MESSAGE);
    }

    const body = new URLSearchParams({
      client_id: this.settings.clientId,
      code,
      grant_type: "authorization_code",
      redirect_uri: this.redirectUri(),
    });
    const secret = readClientSecret(this.settings.clientSecretFile);
    if (secret) body.set("client_secret", secret);

    let response: Response;
    try {
      response = await this.fetchFn(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
    } catch {
      throw new DriveOAuthError("DRIVE-NETWORK", "Could not reach Google. Please try again.");
    }
    if (!response.ok) {
      throw new DriveOAuthError("DRIVE-EXCHANGE", "Could not connect Google Drive. Please try again.");
    }

    let payload: Record<string, unknown>;
    try {
      payload = (await response.json()) as Record<string, unknown>;
    } catch {
      throw new DriveOAuthError("DRIVE-EXCHANGE", "Could not connect Google Drive. Please try again.");
    }
    const refreshToken = payload.refresh_token;
    if (typeof refreshToken !== "string" || !refreshToken) {
      throw new DriveOAuthError("DRIVE-REFRESH", RECONNECT_MESSAGE);
    }
    const scope = typeof payload.scope === "string" && payload.scope ? payload.scope : DRIVE_APPDATA_SCOPE;
    const scopes = scope.split(/\s+/).filter(Boolean);
    if (scopes.some((s) => s !== DRIVE_APPDATA_SCOPE)) {
      throw new DriveOAuthError("DRIVE-SCOPE", "Google Drive access was broader than allowed. Please try again.");
    }

    const tokens: TokenSet = {
      access_token: typeof payload.access_token === "string" ? payload.access_token : undefined,
      refresh_token: refreshToken,
      scope,
      token_type: typeof payload.token_type === "string" ? payload.token_type : "Bearer",
      expiry_date:
        typeof payload.expires_in === "number"
          ? this.now() + payload.expires_in * 1000
          : undefined,
    };
    this.writeTokens(tokens);
    return { connected: true, scope };
  }

  disconnect(): void {
    if (!this.settings.tokenPath) return;
    try {
      fs.unlinkSync(this.settings.tokenPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }

  private writeTokens(tokens: TokenSet): void {
    const file = this.settings.tokenPath;
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(tokens, null, 2) + "\n", { mode: 0o600 });
    if (process.platform !== "win32") fs.chmodSync(file, 0o600);
  }

  private pruneStates(): void {
    const cutoff = this.now() - STATE_TTL_MS;
    for (const [key, expires] of this.states) {
      if (expires < cutoff) this.states.delete(key);
    }
  }
}
