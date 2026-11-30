import type { TokenStore } from "./types";

export class MemoryTokenStore implements TokenStore {
  private token: string | null = null;
  async get() { return this.token; }
  async set(token: string) { this.token = token; }
  async clear() { this.token = null; }
}

export class LocalStorageTokenStore implements TokenStore {
  constructor(private key = "dbhub-bridge:deviceToken") {}
  async get() {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(this.key);
  }
  async set(token: string) {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(this.key, token);
  }
  async clear() {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(this.key);
  }
}
