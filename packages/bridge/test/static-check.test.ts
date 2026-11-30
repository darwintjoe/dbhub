import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe("static storage seam check", () => {
  it("only the Dexie adapter imports dexie or references BridgeDb", () => {
    const srcDir = path.resolve(process.cwd(), "src");
    const files = fs.readdirSync(srcDir, { recursive: true }) as string[];
    const offenders: string[] = [];
    for (const file of files) {
      if (!file.endsWith(".ts")) continue;
      const normalized = file.replace(/\\/g, "/");
      if (normalized === "store.ts") continue; // Dexie adapter
      const content = fs.readFileSync(path.join(srcDir, file), "utf8");
      if (/from\s+["']dexie["']/.test(content) || /require\(\s*["']dexie["']\s*\)/.test(content) || /\bBridgeDb\b/.test(content)) {
        offenders.push(normalized);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("Fazai fixture is only imported under test/", () => {
    const root = process.cwd();
    const srcDir = path.resolve(root, "src");
    const testDir = path.resolve(root, "test");

    // No src/ file may mention Fazai at all (fixture path, domain type, or table name).
    const srcOffenders: string[] = [];
    for (const file of fs.readdirSync(srcDir, { recursive: true }) as string[]) {
      if (!file.endsWith(".ts")) continue;
      const content = fs.readFileSync(path.join(srcDir, file), "utf8");
      if (/fazai/i.test(content)) srcOffenders.push(file.replace(/\\/g, "/"));
    }
    expect(srcOffenders).toEqual([]);

    // The fixture must live under test/fixtures and be imported only from test/.
    const fixturePath = path.resolve(testDir, "fixtures", "fazai-fixture.ts");
    expect(fs.existsSync(fixturePath)).toBe(true);

    const importOffenders: string[] = [];
    for (const file of fs.readdirSync(testDir, { recursive: true }) as string[]) {
      if (!file.endsWith(".ts")) continue;
      const normalized = file.replace(/\\/g, "/");
      if (normalized === "fixtures/fazai-fixture.ts") continue;
      const content = fs.readFileSync(path.join(testDir, file), "utf8");
      if (/fazai-fixture/.test(content)) {
        const full = path.resolve(testDir, file);
        if (!full.startsWith(testDir + path.sep)) importOffenders.push(normalized);
      }
    }
    expect(importOffenders).toEqual([]);
  });
});

describe("static SQLite seam check", () => {
  function srcFiles(): string[] {
    const srcDir = path.resolve(process.cwd(), "src");
    return (fs.readdirSync(srcDir, { recursive: true }) as string[])
      .filter((file) => file.endsWith(".ts"))
      .map((file) => file.replace(/\\/g, "/"));
  }

  function readSrc(file: string): string {
    return fs.readFileSync(path.resolve(process.cwd(), "src", file), "utf8");
  }

  it("node:sqlite is only referenced by the Node driver", () => {
    const offenders = srcFiles().filter((file) => {
      if (file === "sqlite-node.ts") return false;
      const content = readSrc(file);
      return /node:sqlite/.test(content);
    });
    expect(offenders).toEqual([]);
  });

  it("no native SQLite npm dependency is referenced", () => {
    const offenders = srcFiles().filter((file) => /better-sqlite3|sqlite3|better_sqlite3/.test(readSrc(file)));
    expect(offenders).toEqual([]);

    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"));
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    expect(Object.keys(deps)).not.toContain("better-sqlite3");
    expect(Object.keys(deps)).not.toContain("sqlite3");
  });

  it("no hardcoded absolute paths in src/", () => {
    const offenders: string[] = [];
    for (const file of srcFiles()) {
      const content = readSrc(file);
      // Windows drive letters, UNC prefixes and POSIX absolute paths.
      const patterns = [
        /["'`]C:\\/i,
        /["'`]\\\\/,
        /["'`]\/(?:home|Users|var|tmp|etc|usr|mnt)\//,
      ];
      if (patterns.some((p) => p.test(content))) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("no OS-specific shell or service calls in src/", () => {
    const offenders = srcFiles().filter((file) =>
      /sc\.exe|netsh|powershell|Start-Process|systemctl/i.test(readSrc(file)),
    );
    expect(offenders).toEqual([]);
  });

  it("the SQLite adapter depends only on the SqliteDriver interface", () => {
    const store = readSrc("sqlite-store.ts");
    expect(store).toMatch(/from\s+["']\.\/sqlite-driver["']/);
    // The store must not reach for a concrete driver implementation.
    expect(store).not.toMatch(/node:sqlite|better-sqlite3/);
    expect(store).not.toMatch(/from\s+["']\.\/sqlite-node["']/);
  });

  it("sql.js is only referenced by the browser driver", () => {
    const offenders = srcFiles().filter((file) => {
      if (file === "sqlite-browser.ts") return false;
      const content = readSrc(file);
      return /sql\.js|@types\/sql\.js/.test(content);
    });
    expect(offenders).toEqual([]);

    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"));
    expect(Object.keys(pkg.optionalDependencies ?? {})).toContain("sql.js");
    expect(Object.keys(pkg.devDependencies ?? {})).toContain("sql.js");
    expect(Object.keys(pkg.devDependencies ?? {})).toContain("@types/sql.js");
  });

  it("expo-sqlite is only referenced by the React Native driver", () => {
    const offenders = srcFiles().filter((file) => {
      if (file === "sqlite-react-native.ts") return false;
      const content = readSrc(file);
      return /expo-sqlite/.test(content);
    });
    expect(offenders).toEqual([]);
  });

  it("the browser driver has no Node builtins and no hardcoded paths", () => {
    const browser = readSrc("sqlite-browser.ts");
    expect(browser).not.toMatch(/from\s+["']node:/);
    expect(browser).not.toMatch(/require\(\s*["']node:/);
    expect(browser).not.toMatch(/process\./);
    expect(browser).not.toMatch(/["'`][A-Za-z]:\\/);
    expect(browser).not.toMatch(/["'`]\/(?:home|Users|var|tmp|etc|usr|mnt)\//);
  });

  it("the React Native driver has no Node builtins and no hardcoded paths", () => {
    const rn = readSrc("sqlite-react-native.ts");
    expect(rn).not.toMatch(/from\s+["']node:/);
    expect(rn).not.toMatch(/require\(\s*["']node:/);
    expect(rn).not.toMatch(/process\./);
    expect(rn).not.toMatch(/["'`][A-Za-z]:\\/);
    expect(rn).not.toMatch(/["'`]\/(?:home|Users|var|tmp|etc|usr|mnt)\//);
  });

  it("SqliteStore stays driver-agnostic", () => {
    const store = readSrc("sqlite-store.ts");
    expect(store).not.toMatch(/sqlite-browser|sql\.js/);
    expect(store).not.toMatch(/sqlite-react-native/);
    expect(store).not.toMatch(/from\s+["']\.\/sqlite-node["']/);
  });
});

describe("static Postgres seam check", () => {
  function srcFiles(): string[] {
    const srcDir = path.resolve(process.cwd(), "src");
    return (fs.readdirSync(srcDir, { recursive: true }) as string[])
      .filter((file) => file.endsWith(".ts"))
      .map((file) => file.replace(/\\/g, "/"));
  }

  function readSrc(file: string): string {
    return fs.readFileSync(path.resolve(process.cwd(), "src", file), "utf8");
  }

  it("pg is only referenced by the Node driver", () => {
    const offenders = srcFiles().filter((file) => {
      if (file === "postgres-node.ts") return false;
      const content = readSrc(file);
      return (
        /from\s+["']pg["']/.test(content) ||
        /require\(\s*["']pg["']\s*\)/.test(content) ||
        /import\(\s*["']pg["']\s*\)/.test(content)
      );
    });
    expect(offenders).toEqual([]);
  });

  it("supabase-js is only referenced by the Realtime plug", () => {
    const offenders = srcFiles().filter((file) => {
      if (file === "capture/supabase-realtime.ts") return false;
      return /@supabase\/supabase-js/.test(readSrc(file));
    });
    expect(offenders).toEqual([]);
  });

  it("no hardcoded connection strings or credentials in src/", () => {
    const offenders: string[] = [];
    for (const file of srcFiles()) {
      const content = readSrc(file);
      const patterns = [
        /postgres(?:ql)?:\/\//i,
        /supabase\.co/i,
        /process\.env\./,
        /(?:password|secret|token|anonKey)\s*[:=]\s*["'][^"']+["']/i,
      ];
      if (patterns.some((p) => p.test(content))) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("no tenant schema switching or app-specific semantics in src/", () => {
    const offenders = srcFiles().filter((file) =>
      /search_path|SET\s+schema|CREATE\s+SCHEMA|tenant/i.test(readSrc(file)),
    );
    expect(offenders).toEqual([]);
  });

  it("the Postgres adapter depends only on the PgDriver interface", () => {
    const store = readSrc("postgres-store.ts");
    expect(store).toMatch(/from\s+["']\.\/postgres-driver["']/);
    expect(store).not.toMatch(/from\s+["']pg["']|require\(\s*["']pg["']\s*\)/);
    expect(store).not.toMatch(/from\s+["']\.\/postgres-node["']/);
  });

  it("capture plugs use the open seams and invent no app semantics", () => {
    const polling = readSrc("capture/postgres-polling.ts");
    expect(polling).toMatch(/bridge\.append/);
    expect(polling).toMatch(/store\.meta\.set/);
    expect(polling).toMatch(/mapper\(row\)/);

    const realtime = readSrc("capture/supabase-realtime.ts");
    expect(realtime).toMatch(/bridge\.append/);
    expect(realtime).toMatch(/SUPABASE-UNAVAILABLE/);
    expect(realtime).toMatch(/INSERT.*UPDATE|UPDATE.*INSERT/);
  });
});
