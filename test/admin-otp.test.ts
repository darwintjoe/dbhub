import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { makeCtx } from "./helpers";
import { createAdminApp } from "../src/app";
import { sha256Hex } from "../src/domain/hashing";
import { resetOtpRateLimitState } from "../src/http/routes/admin-auth";

const ENV = "DBHUB_OTP_ECHO";

function setupAdmin(ctx: any, email = "admin@example.com") {
  const code = "AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAAA";
  const now = new Date().toISOString();
  const exp = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  ctx.db.prepare("INSERT INTO app_state (key,value,updated_at) VALUES (?,?,?)").run("setup.code_hash", sha256Hex(code), now);
  ctx.db.prepare("INSERT INTO app_state (key,value,updated_at) VALUES (?,?,?)").run("setup.code_expires_at", exp, now);
  ctx.db.prepare("INSERT INTO app_state (key,value,updated_at) VALUES (?,?,?)").run("setup.code_attempts", "0", now);
  return { code, email };
}

describe("admin otp", () => {
  const original = process.env[ENV];
  beforeEach(() => { delete process.env[ENV]; resetOtpRateLimitState(); });
  afterEach(() => {
    if (original === undefined) delete process.env[ENV];
    else process.env[ENV] = original;
  });

  it("echo gate off: no devOtp", async () => {
    const ctx = makeCtx();
    const app = createAdminApp(ctx) as any;
    const { email } = setupAdmin(ctx);
    await request(app).post("/api/v1/admin/setup").send({ code: "AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAAA", email, companyName: "Acme", timezone: "UTC" });
    const res = await request(app).post("/api/v1/admin/auth/otp/request").send({ email });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.devOtp).toBeUndefined();
    ctx.cleanup();
  });

  it("echo gate on: devOtp present (6 digits)", async () => {
    process.env[ENV] = "1";
    const ctx = makeCtx();
    const app = createAdminApp(ctx) as any;
    const email = "admin@example.com";
    setupAdmin(ctx, email);
    await request(app).post("/api/v1/admin/setup").send({ code: "AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAAA", email, companyName: "Acme", timezone: "UTC" });
    const res = await request(app).post("/api/v1/admin/auth/otp/request").send({ email });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.devOtp).toMatch(/^\d{6}$/);
    ctx.cleanup();
  });

  it("successful verify issues session + csrf", async () => {
    process.env[ENV] = "1";
    const ctx = makeCtx();
    const app = createAdminApp(ctx) as any;
    const email = "admin@example.com";
    setupAdmin(ctx, email);
    await request(app).post("/api/v1/admin/setup").send({ code: "AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAAA", email, companyName: "Acme", timezone: "UTC" });

    const reqRes = await request(app).post("/api/v1/admin/auth/otp/request").send({ email });
    const otp = reqRes.body.devOtp;

    const agent = request.agent(app);
    const verRes = await agent.post("/api/v1/admin/auth/otp/verify").send({ email, code: otp });
    expect(verRes.status).toBe(200);
    expect(verRes.body.authenticated).toBe(true);
    expect(verRes.body.csrfToken).toBeTruthy();

    const sess = await agent.get("/api/v1/admin/session");
    expect(sess.body.authenticated).toBe(true);
    ctx.cleanup();
  });

  it("wrong code fails", async () => {
    process.env[ENV] = "1";
    const ctx = makeCtx();
    const app = createAdminApp(ctx) as any;
    const email = "admin@example.com";
    setupAdmin(ctx, email);
    await request(app).post("/api/v1/admin/setup").send({ code: "AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAAA", email, companyName: "Acme", timezone: "UTC" });
    await request(app).post("/api/v1/admin/auth/otp/request").send({ email });
    const res = await request(app).post("/api/v1/admin/auth/otp/verify").send({ email, code: "000000" });
    expect(res.status).not.toBe(200);
    ctx.cleanup();
  });

  it("expiry fails", async () => {
    process.env[ENV] = "1";
    const ctx = makeCtx();
    const app = createAdminApp(ctx) as any;
    const email = "admin@example.com";
    setupAdmin(ctx, email);
    await request(app).post("/api/v1/admin/setup").send({ code: "AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAAA", email, companyName: "Acme", timezone: "UTC" });
    const reqRes = await request(app).post("/api/v1/admin/auth/otp/request").send({ email });
    const otp = reqRes.body.devOtp;
    // expire it
    ctx.db.prepare("UPDATE admin_otps SET expires_at=? WHERE email=?").run(new Date(Date.now() - 1000).toISOString(), email);
    const res = await request(app).post("/api/v1/admin/auth/otp/verify").send({ email, code: otp });
    expect(res.status).not.toBe(200);
    ctx.cleanup();
  });

  it("attempt lockout after 5 wrong", async () => {
    process.env[ENV] = "1";
    const ctx = makeCtx();
    const app = createAdminApp(ctx) as any;
    const email = "admin@example.com";
    setupAdmin(ctx, email);
    await request(app).post("/api/v1/admin/setup").send({ code: "AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAAA", email, companyName: "Acme", timezone: "UTC" });
    await request(app).post("/api/v1/admin/auth/otp/request").send({ email });
    for (let i = 0; i < 5; i++) {
      await request(app).post("/api/v1/admin/auth/otp/verify").send({ email, code: "000000" });
    }
    const res = await request(app).post("/api/v1/admin/auth/otp/verify").send({ email, code: "000000" });
    expect(res.status).toBe(429);
    ctx.cleanup();
  });

  it("single-use replay fails", async () => {
    process.env[ENV] = "1";
    const ctx = makeCtx();
    const app = createAdminApp(ctx) as any;
    const email = "admin@example.com";
    setupAdmin(ctx, email);
    await request(app).post("/api/v1/admin/setup").send({ code: "AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAAA", email, companyName: "Acme", timezone: "UTC" });
    const reqRes = await request(app).post("/api/v1/admin/auth/otp/request").send({ email });
    const otp = reqRes.body.devOtp;
    const first = await request(app).post("/api/v1/admin/auth/otp/verify").send({ email, code: otp });
    expect(first.status).toBe(200);
    const second = await request(app).post("/api/v1/admin/auth/otp/verify").send({ email, code: otp });
    expect(second.status).not.toBe(200);
    ctx.cleanup();
  });

  it("resend cooldown", async () => {
    process.env[ENV] = "1";
    const ctx = makeCtx();
    const app = createAdminApp(ctx) as any;
    const email = "admin@example.com";
    setupAdmin(ctx, email);
    await request(app).post("/api/v1/admin/setup").send({ code: "AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAAA", email, companyName: "Acme", timezone: "UTC" });
    const first = await request(app).post("/api/v1/admin/auth/otp/request").send({ email });
    expect(first.status).toBe(200);
    const second = await request(app).post("/api/v1/admin/auth/otp/request").send({ email });
    expect(second.status).toBe(429);
    ctx.cleanup();
  });

  it("no email enumeration", async () => {
    const ctx = makeCtx();
    const app = createAdminApp(ctx) as any;
    const res1 = await request(app).post("/api/v1/admin/auth/otp/request").send({ email: "a@example.com" });
    const res2 = await request(app).post("/api/v1/admin/auth/otp/request").send({ email: "b@example.com" });
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(res1.body).toEqual({ ok: true });
    expect(res2.body).toEqual({ ok: true });
    ctx.cleanup();
  });

  it("case-insensitive email login and shared caps", async () => {
    process.env[ENV] = "1";
    const ctx = makeCtx();
    const app = createAdminApp(ctx) as any;
    const emailMixed = "Admin@Example.com";
    setupAdmin(ctx, emailMixed);
    const setupRes = await request(app).post("/api/v1/admin/setup").send({ code: "AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAAA", email: emailMixed, companyName: "Acme", timezone: "UTC" });
    expect(setupRes.status).toBe(201);

    const reqRes = await request(app).post("/api/v1/admin/auth/otp/request").send({ email: "admin@example.com" });
    expect(reqRes.status).toBe(200);
    const otp = reqRes.body.devOtp;

    const verRes = await request(app).post("/api/v1/admin/auth/otp/verify").send({ email: "ADMIN@EXAMPLE.COM", code: otp });
    expect(verRes.status).toBe(200);
    expect(verRes.body.authenticated).toBe(true);

    // caps shared across casing: immediate resend blocked
    const resend = await request(app).post("/api/v1/admin/auth/otp/request").send({ email: "Admin@Example.com" });
    expect(resend.status).toBe(429);
    ctx.cleanup();
  });

  it("prunes stale otp rows", async () => {
    process.env[ENV] = "1";
    const ctx = makeCtx();
    const app = createAdminApp(ctx) as any;
    const email = "admin@example.com";
    setupAdmin(ctx, email);
    await request(app).post("/api/v1/admin/setup").send({ code: "AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAAA", email, companyName: "Acme", timezone: "UTC" });

    // stale row outside the 10-minute window
    const oldCreated = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    ctx.db.prepare("INSERT INTO admin_otps (email, code_hash, expires_at, attempts, created_at) VALUES (?,?,?,?,?)").run(
      email, sha256Hex("123456"), new Date(Date.now() - 1000).toISOString(), 0, oldCreated,
    );

    const reqRes = await request(app).post("/api/v1/admin/auth/otp/request").send({ email });
    expect(reqRes.status).toBe(200);

    const stale = ctx.db.prepare("SELECT COUNT(*) AS c FROM admin_otps WHERE created_at=?").get(oldCreated) as { c: number };
    expect(stale.c).toBe(0);

    const otp = reqRes.body.devOtp;
    const verRes = await request(app).post("/api/v1/admin/auth/otp/verify").send({ email, code: otp });
    expect(verRes.status).toBe(200);
    ctx.cleanup();
  });
});