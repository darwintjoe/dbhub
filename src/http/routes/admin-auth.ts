import crypto from "node:crypto";
import type { Request, Response } from "express";
import { Router } from "express";
import { z } from "zod";
import type { Config } from "../../config";
import type { AuditRepo } from "../../db/audit.repo";
import { ApiError } from "../errors";
import { asyncHandler } from "../async-handler";
import { sha256Hex } from "../../domain/hashing";
import { parseCookies, ADMIN_COOKIE } from "../admin-session";
import { DEV_CSRF_TOKEN, isDevNoAuth } from "../dev-no-auth";
import {
  createAdminSession,
  setAdminCookie,
  clearAdminCookie,
  isPrivateIp,
  getSession,
} from "../admin-session";

export interface AdminAuthDeps {
  config: Config;
  db: any;
  audit?: AuditRepo;
}

const OTP_TTL_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 60 * 1000;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const PER_EMAIL_LIMIT = 5;
const PER_IP_LIMIT = 10;

const ipRequestTimes = new Map<string, number[]>();

export function resetOtpRateLimitState(): void {
  ipRequestTimes.clear();
}

function isOtpEchoEnabled(): boolean {
  const raw = process.env.DBHUB_OTP_ECHO;
  if (raw === undefined) return false;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

function generateOtpCode(): string {
  return crypto.randomInt(0, 1000000).toString().padStart(6, "0");
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function checkIpRate(ip: string): void {
  const now = Date.now();
  const arr = ipRequestTimes.get(ip) ?? [];
  const recent = arr.filter((t) => now - t < RATE_WINDOW_MS);
  if (recent.length >= PER_IP_LIMIT) {
    throw new ApiError(429, "AUTH-001", "Too many requests. Try again later.");
  }
  recent.push(now);
  ipRequestTimes.set(ip, recent);
}

export function adminAuthRoutes(deps: AdminAuthDeps) {
  const router = Router();
  const { config, db, audit } = deps;

  function setupComplete(): boolean {
    const row = db.prepare("SELECT 1 FROM admin_credentials WHERE id=1").get();
    return Boolean(row);
  }

  const failures = new Map<string, { count: number; until: number }>();
  function checkLockout(ip: string): void {
    const rec = failures.get(ip);
    if (rec && rec.until > Date.now()) {
      throw new ApiError(429, "AUTH-001", "Too many failed attempts. Try again later.");
    }
  }
  function recordFailure(ip: string): void {
    const rec = failures.get(ip) ?? { count: 0, until: 0 };
    rec.count += 1;
    if (rec.count >= 5) {
      rec.until = Date.now() + 15 * 60 * 1000;
      rec.count = 0;
    }
    failures.set(ip, rec);
  }

  router.post("/setup", asyncHandler(async (req: Request, res: Response) => {
    if (setupComplete()) throw new ApiError(409, "AUTH-001", "Setup already complete.");
    const schema = z.object({
      code: z.string().min(1),
      email: z.string().email(),
      companyName: z.string().min(1),
      timezone: z.string().min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, "AUTH-001", "Invalid setup payload.", { details: parsed.error.flatten() });

    const ip = (req.ip || "").replace(/^::ffff:/, "");
    if (!isPrivateIp(ip)) throw new ApiError(403, "AUTH-001", "Setup is only allowed from the LAN.");

    const hashRow = db.prepare("SELECT value FROM app_state WHERE key='setup.code_hash'").get() as { value: string } | undefined;
    const createdRow = db.prepare("SELECT value FROM app_state WHERE key='setup.code_created_at'").get() as { value: string } | undefined;
    const expiresRow = db.prepare("SELECT value FROM app_state WHERE key='setup.code_expires_at'").get() as { value: string } | undefined;
    const attemptsRow = db.prepare("SELECT value FROM app_state WHERE key='setup.code_attempts'").get() as { value: string } | undefined;
    if (!hashRow || !expiresRow) throw new ApiError(400, "AUTH-001", "No setup code available.");
    if (Date.now() > Date.parse(expiresRow.value)) throw new ApiError(400, "AUTH-001", "Setup code expired.");
    const attempts = Number(attemptsRow?.value ?? "0");
    if (attempts >= 10) throw new ApiError(429, "AUTH-001", "Setup code attempts exhausted.");
    const normalizedCode = parsed.data.code.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
    const group = (n: number) => (normalizedCode.match(new RegExp(".{1," + n + "}", "g")) ?? []).join("-");
    const candidates = [
      parsed.data.code,
      parsed.data.code.toUpperCase(),
      normalizedCode,
      group(4),
      group(8),
    ];
    const providedHashes = candidates.map((v) => crypto.createHash("sha256").update(v, "utf8").digest("hex"));
    const ok = providedHashes.some((h) => {
      try { return crypto.timingSafeEqual(Buffer.from(h, "hex"), Buffer.from(hashRow.value, "hex")); } catch { return false; }
    });
    if (!ok) {
      db.prepare("INSERT OR REPLACE INTO app_state (key,value,updated_at) VALUES (?,?,?)").run("setup.code_attempts", String(attempts + 1), new Date().toISOString());
      audit?.log(new Date().toISOString(), "admin", "setup.code_failed", { ip });
      throw new ApiError(400, "AUTH-001", "Invalid setup code.");
    }

    const now = new Date().toISOString();
    const email = normalizeEmail(parsed.data.email);
    db.prepare("INSERT INTO admin_credentials (id, email, updated_at) VALUES (1,?,?)").run(email, now);
    db.prepare("INSERT OR REPLACE INTO app_state (key, value, updated_at) VALUES (?,?,?)").run("company.name", parsed.data.companyName, now);
    db.prepare("INSERT OR REPLACE INTO app_state (key, value, updated_at) VALUES (?,?,?)").run("timezone", parsed.data.timezone, now);
    db.prepare("DELETE FROM app_state WHERE key='setup.code_hash'").run();
    db.prepare("DELETE FROM app_state WHERE key='setup.code_created_at'").run();
    db.prepare("DELETE FROM app_state WHERE key='setup.code_expires_at'").run();
    db.prepare("DELETE FROM app_state WHERE key='setup.code_attempts'").run();

    const session = createAdminSession(db, { ip: req.ip ?? undefined, userAgent: req.get("user-agent") ?? undefined });
    setAdminCookie(res, req, session.token);
    audit?.log(now, "admin", "setup.completed", { ip, companyName: parsed.data.companyName, email });

    res.status(201).json({
      authenticated: true,
      csrfToken: session.csrfToken,
    });
  }));

  router.post("/session", asyncHandler(async (req: Request, res: Response) => {
    // Dev no-auth: no password check, no lockout, no session required.
    if (isDevNoAuth()) {
      res.json({
        authenticated: true,
        csrfToken: DEV_CSRF_TOKEN,
        expiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
      });
      return;
    }
    // Password login removed; admin auth uses email OTP.
    const cred = db.prepare("SELECT 1 FROM admin_credentials WHERE id=1").get();
    if (!cred) throw new ApiError(409, "AUTH-001", "Setup required.");
    throw new ApiError(401, "AUTH-001", "Password login is disabled. Use email OTP.");
  }));

  router.get("/session", asyncHandler(async (req: Request, res: Response) => {
    // Dev no-auth: report a ready, authenticated session so the UI skips the
    // setup wizard and login dialog and goes straight to the dashboard.
    if (isDevNoAuth()) {
      res.json({ authenticated: true, setupRequired: false, csrfToken: DEV_CSRF_TOKEN });
      return;
    }
    const setupRequired = !setupComplete();
    const session = getSession(db, config, req);
    if (!session) {
      res.json({ authenticated: false, setupRequired, csrfToken: null });
      return;
    }
    res.json({ authenticated: true, setupRequired, csrfToken: session.csrfToken });
  }));

  router.delete("/session", asyncHandler(async (req: Request, res: Response) => {
    const cookies = parseCookies(req);
    const raw = cookies[ADMIN_COOKIE];
    if (raw) {
      db.prepare("DELETE FROM admin_sessions WHERE token_hash=?").run(sha256Hex(raw));
    }
    clearAdminCookie(res);
    audit?.log(new Date().toISOString(), "admin", "logout", { ip: req.ip });
    res.json({ ok: true });
  }));

  // OTP request
  router.post("/auth/otp/request", asyncHandler(async (req: Request, res: Response) => {
    const schema = z.object({ email: z.string().email() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, "AUTH-001", "Invalid request.");
    const email = normalizeEmail(parsed.data.email);
    const ip = (req.ip || "").replace(/^::ffff:/, "");

    checkIpRate(ip);

    // prune stale rows outside the rate window
    const since = new Date(Date.now() - RATE_WINDOW_MS).toISOString();
    db.prepare("DELETE FROM admin_otps WHERE created_at < ?").run(since);

    // per-email cap
    const emailCount = (db.prepare("SELECT COUNT(*) AS c FROM admin_otps WHERE email=? AND created_at>?").get(email, since) as { c: number }).c;
    if (emailCount >= PER_EMAIL_LIMIT) {
      throw new ApiError(429, "AUTH-001", "Too many requests. Try again later.");
    }

    // resend cooldown
    const last = db.prepare("SELECT created_at FROM admin_otps WHERE email=? ORDER BY created_at DESC LIMIT 1").get(email) as { created_at: string } | undefined;
    if (last && Date.now() - Date.parse(last.created_at) < RESEND_COOLDOWN_MS) {
      throw new ApiError(429, "AUTH-001", "Please wait before requesting another code.");
    }

    const code = generateOtpCode();
    const codeHash = sha256Hex(code);
    const now = new Date().toISOString();
    const expires = new Date(Date.now() + OTP_TTL_MS).toISOString();
    db.prepare("INSERT INTO admin_otps (email, code_hash, expires_at, attempts, created_at) VALUES (?,?,?,?,?)").run(email, codeHash, expires, 0, now);

    const body: { ok: true; devOtp?: string } = { ok: true };
    if (isOtpEchoEnabled()) body.devOtp = code;
    res.json(body);
  }));

  // OTP verify
  router.post("/auth/otp/verify", asyncHandler(async (req: Request, res: Response) => {
    const schema = z.object({ email: z.string().email(), code: z.string().min(1) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, "AUTH-001", "Invalid request.");
    const email = normalizeEmail(parsed.data.email);
    const code = parsed.data.code;
    const ip = (req.ip || "").replace(/^::ffff:/, "");

    checkIpRate(ip);
    checkLockout(ip);

    const otp = db.prepare("SELECT * FROM admin_otps WHERE email=? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1").get(email) as
      | { id: number; code_hash: string; expires_at: string; attempts: number }
      | undefined;
    if (!otp) {
      recordFailure(ip);
      throw new ApiError(401, "AUTH-001", "Invalid or expired code.");
    }
    if (otp.attempts >= MAX_ATTEMPTS) {
      throw new ApiError(429, "AUTH-001", "Too many failed attempts. Try again later.");
    }
    if (Date.now() > Date.parse(otp.expires_at)) {
      db.prepare("UPDATE admin_otps SET consumed_at=? WHERE id=?").run(new Date().toISOString(), otp.id);
      recordFailure(ip);
      throw new ApiError(401, "AUTH-001", "Invalid or expired code.");
    }

    const providedHash = sha256Hex(code);
    let match = false;
    try {
      match = crypto.timingSafeEqual(Buffer.from(providedHash, "hex"), Buffer.from(otp.code_hash, "hex"));
    } catch {
      match = false;
    }

    if (!match) {
      db.prepare("UPDATE admin_otps SET attempts=attempts+1 WHERE id=?").run(otp.id);
      recordFailure(ip);
      audit?.log(new Date().toISOString(), "admin", "otp.verify_failed", { ip, email });
      throw new ApiError(401, "AUTH-001", "Invalid or expired code.");
    }

    // code correct; ensure this is the configured admin email
    const cred = db.prepare("SELECT email FROM admin_credentials WHERE id=1").get() as { email: string } | undefined;
    db.prepare("UPDATE admin_otps SET consumed_at=? WHERE id=?").run(new Date().toISOString(), otp.id);
    if (!cred || normalizeEmail(cred.email) !== email) {
      recordFailure(ip);
      audit?.log(new Date().toISOString(), "admin", "otp.verify_failed", { ip, email });
      throw new ApiError(401, "AUTH-001", "Invalid or expired code.");
    }

    const session = createAdminSession(db, { ip: req.ip ?? undefined, userAgent: req.get("user-agent") ?? undefined });
    setAdminCookie(res, req, session.token);
    audit?.log(new Date().toISOString(), "admin", "login.success", { ip, email });
    res.json({ authenticated: true, csrfToken: session.csrfToken, expiresAt: session.expiresAt });
  }));

  return router;
}