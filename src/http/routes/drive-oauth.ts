import type { Request, Response } from "express";
import { Router } from "express";
import { ApiError } from "../errors";
import { asyncHandler } from "../async-handler";
import {
  DriveOAuthError,
  type GoogleDriveOAuthService,
} from "../../services/replica/google-drive-oauth";
import type { ConfigService } from "../../services/config-service";

function toApiError(err: unknown): never {
  if (err instanceof DriveOAuthError) throw new ApiError(400, err.code, err.message);
  throw err;
}

function page(title: string, message: string, ok: boolean): string {
  const colour = ok ? "#1a7f37" : "#b42318";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body style="font-family:system-ui,Arial,sans-serif;margin:2rem;color:#222;background:#f7f7f9">
<div style="max-width:32rem;background:#fff;border:1px solid #ddd;border-radius:8px;padding:1.5rem">
<h1 style="font-size:1.25rem">${title}</h1><p style="color:${colour}">${message}</p>
<p style="color:#666;font-size:0.9rem">You can close this window and return to the Hub admin page.</p></div></body></html>`;
}

/** Unauthenticated loopback callback — mounted before admin session middleware. */
export function driveCallbackRoute(service: GoogleDriveOAuthService) {
  const router = Router();
  router.get("/", asyncHandler(async (req: Request, res: Response) => {
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const code = typeof req.query.code === "string" ? req.query.code : "";
    try {
      await service.complete(state, code);
      res.status(200).type("html").send(page("Google Drive connected", "Google Drive backup is connected.", true));
    } catch (err) {
      const message = err instanceof DriveOAuthError ? err.message : "Could not connect Google Drive. Please try again.";
      res.status(err instanceof DriveOAuthError ? 400 : 500).type("html").send(page("Google Drive", message, false));
    }
  }));
  return router;
}

export interface DriveOAuthRouteDeps {
  service: GoogleDriveOAuthService;
  configService?: ConfigService;
  audit?: { log: (ts: string, actor: string, event: string, details?: unknown) => void };
}

/** Admin-authenticated control routes. */
export function driveOAuthAdminRoutes(deps: DriveOAuthRouteDeps) {
  const router = Router();
  const { service, configService, audit } = deps;

  async function setAdapter(adapter: "null" | "google-drive") {
    if (!configService) throw new ApiError(400, "DRIVE-CONFIG", "Config service is unavailable.");
    const current = configService.getConfig() as any;
    const merged = JSON.parse(JSON.stringify(current));
    merged.storage = { ...(merged.storage ?? {}), adapter };
    const result = await configService.save({ config: merged, force: true });
    return { ok: true, adapter, hash: result.hash, restartRequired: result.restartRequired };
  }

  router.get("/", (_req: Request, res: Response) => {
    const status = service.status() as unknown as Record<string, unknown>;
    const adapter = (configService?.getConfig() as any)?.storage?.adapter;
    status.adapterEnabled = adapter === "google-drive";
    res.json(status);
  });

  router.post("/connect", (_req: Request, res: Response) => {
    try {
      const result = service.begin();
      audit?.log(new Date().toISOString(), "admin", "drive.connect-started", {});
      res.json(result);
    } catch (err) {
      toApiError(err);
    }
  });

  router.post("/disconnect", (_req: Request, res: Response) => {
    service.disconnect();
    audit?.log(new Date().toISOString(), "admin", "drive.disconnected", {});
    res.json({ ok: true, message: "Google Drive backup was disconnected." });
  });

  router.post("/enable", asyncHandler(async (_req: Request, res: Response) => {
    if (!service.status().connected) {
      throw new ApiError(400, "DRIVE-CONNECT", "Connect Google Drive before enabling backups.");
    }
    const result = await setAdapter("google-drive");
    audit?.log(new Date().toISOString(), "admin", "drive.enabled", {});
    res.json({ ...result, message: "Google Drive backups enabled." });
  }));

  router.post("/disable", asyncHandler(async (_req: Request, res: Response) => {
    const result = await setAdapter("null");
    audit?.log(new Date().toISOString(), "admin", "drive.disabled", {});
    res.json({ ...result, message: "Google Drive backups paused." });
  }));

  return router;
}
