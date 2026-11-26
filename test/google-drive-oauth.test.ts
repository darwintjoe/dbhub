import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../src/app";
import { makeCtx } from "./helpers";
import {
  DRIVE_APPDATA_SCOPE,
  DriveOAuthError,
  GoogleDriveOAuthService,
} from "../src/services/replica/google-drive-oauth";

const admin = { Authorization: "Bearer admin-token" };
const originalFetch = globalThis.fetch;
const cleanups: Array<() => void> = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  while (cleanups.length) cleanups.pop()?.();
  vi.restoreAllMocks();
});

function tokenResponse(extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({
    access_token: "access",
    refresh_token: "refresh",
    scope: DRIVE_APPDATA_SCOPE,
    token_type: "Bearer",
    expires_in: 3600,
    ...extra,
  }), { status: 200, headers: { "content-type": "application/json" } });
}

function fakeFetch(response: Response) {
  const fn = vi.fn(async () => response);
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}

describe("Google Drive OAuth service", () => {
  it("builds an offline-consent URL with drive.file only", () => {
    const ctx = makeCtx();
    cleanups.push(ctx.cleanup);
    const tokenPath = path.join(ctx.config.dataDir, "token.json");
    const service = new GoogleDriveOAuthService({
      settings: { clientId: "client-id", tokenPath, port: 8787 },
    });

    const started = service.begin();
    const url = new URL(started.url);
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("client_id")).toBe("client-id");
    expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:8787/api/v1/drive/callback");
    expect(url.searchParams.get("scope")).toBe(DRIVE_APPDATA_SCOPE);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("state")).toBe(started.state);
    expect(service.status().connected).toBe(false);
  });

  it("exchanges the code and writes a 0600 token file", async () => {
    const ctx = makeCtx();
    cleanups.push(ctx.cleanup);
    const dir = fs.mkdtempSync(path.join(ctx.config.dataDir, "oauth-"));
    const secretFile = path.join(dir, "secret.txt");
    const tokenPath = path.join(dir, "token.json");
    fs.writeFileSync(secretFile, "client-secret\n");
    const fetchMock = fakeFetch(tokenResponse());

    const service = new GoogleDriveOAuthService({
      settings: { clientId: "client-id", tokenPath, clientSecretFile: secretFile, port: 8787 },
      randomId: () => "state-1",
    });
    service.begin();
    const result = await service.complete("state-1", "the-code");

    expect(result).toEqual({ connected: true, scope: DRIVE_APPDATA_SCOPE });
    const body = new URLSearchParams(fetchMock.mock.calls[0]?.[1]?.body as string);
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("the-code");
    expect(body.get("client_secret")).toBe("client-secret");
    expect(body.get("redirect_uri")).toBe("http://localhost:8787/api/v1/drive/callback");

    const tokens = JSON.parse(fs.readFileSync(tokenPath, "utf8"));
    expect(tokens.refresh_token).toBe("refresh");
    expect(tokens.scope).toBe(DRIVE_APPDATA_SCOPE);
    if (process.platform !== "win32") {
      expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);
    }
    expect(service.status().connected).toBe(true);
  });

  it("rejects a mismatched state and a broader scope", async () => {
    const ctx = makeCtx();
    cleanups.push(ctx.cleanup);
    const tokenPath = path.join(ctx.config.dataDir, "token.json");
    const service = new GoogleDriveOAuthService({
      settings: { clientId: "client-id", tokenPath, port: 8787 },
      randomId: () => "state-1",
    });
    service.begin();
    await expect(service.complete("wrong", "code")).rejects.toMatchObject({ code: "DRIVE-STATE" });
    await expect(service.complete("state-1", "code")).rejects.toBeInstanceOf(DriveOAuthError);
  });

  it("refuses a Drive scope broader than drive.file", async () => {
    const ctx = makeCtx();
    cleanups.push(ctx.cleanup);
    const tokenPath = path.join(ctx.config.dataDir, "token.json");
    fakeFetch(tokenResponse({ scope: "https://www.googleapis.com/auth/drive" }));
    const service = new GoogleDriveOAuthService({
      settings: { clientId: "client-id", tokenPath, port: 8787 },
      randomId: () => "state-1",
    });
    service.begin();
    await expect(service.complete("state-1", "code")).rejects.toMatchObject({ code: "DRIVE-SCOPE" });
    expect(fs.existsSync(tokenPath)).toBe(false);
  });
});

describe("Drive OAuth admin routes", () => {
  it("connects through the loopback callback then enables backups", async () => {
    const ctx = makeCtx();
    cleanups.push(ctx.cleanup);
    const tokenPath = path.join(ctx.config.dataDir, "drive-token.json");
    const secretFile = path.join(ctx.config.dataDir, "drive-secret.txt");
    fs.writeFileSync(secretFile, "client-secret\n");
    ctx.config.googleDrive = {
      clientId: "client-id",
      tokenPath,
      clientSecretFile: secretFile,
      redirectUri: "",
      scopes: [DRIVE_APPDATA_SCOPE],
    };
    fakeFetch(tokenResponse());

    const app = createApp(ctx);
    const status = await request(app).get("/api/v1/admin/drive").set(admin);
    expect(status.status).toBe(200);
    expect(status.body.connected).toBe(false);

    const started = await request(app).post("/api/v1/admin/drive/connect").set(admin).send({});
    expect(started.status).toBe(200);
    const state = new URL(started.body.url).searchParams.get("state");
    expect(state).toBeTruthy();

    const callback = await request(app).get(`/api/v1/drive/callback?state=${state}&code=abc`);
    expect(callback.status).toBe(200);
    expect(callback.text).toContain("Google Drive backup is connected.");
    expect(JSON.parse(fs.readFileSync(tokenPath, "utf8")).refresh_token).toBe("refresh");

    const after = await request(app).get("/api/v1/admin/drive").set(admin);
    expect(after.body.connected).toBe(true);
    expect(after.body.adapterEnabled).toBe(false);

    const enabled = await request(app).post("/api/v1/admin/drive/enable").set(admin).send({});
    expect(enabled.status).toBe(200);
    expect(enabled.body.adapter).toBe("google-drive");
  });
});
