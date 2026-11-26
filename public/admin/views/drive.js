import { el, card, actionButton, badge } from "../lib/dom.js";
import { isDemo } from "../demo.js";
import { pageTitle, kv } from "./common.js";

export function mountDrive(main, ctx) {
  const { api } = ctx;
  main.appendChild(pageTitle("Google Drive", "One-time connection for cloud backup"));

  const c = card({ title: "Cloud backup", subtitle: "Google Drive holds the ordered replica" });
  const body = c.querySelector(".card-body");
  main.appendChild(c);

  const live = el("p", { class: "muted", "aria-live": "polite", text: "Checking connection…" });
  body.appendChild(live);

  const rows = el("div", { class: "stack" });
  body.appendChild(rows);

  let pollTimer = null;

  function render(status) {
    const sev = status.connected ? "ok" : status.configured ? "warning" : "info";
    live.textContent = status.message || "Google Drive backup status unknown.";
    rows.replaceChildren(
      kv("Status", badge(status.connected ? "Connected" : "Not connected", sev)),
      kv("Client configured", status.clientIdConfigured ? "Yes" : "No"),
      kv("Token stored on this Hub", status.tokenPresent ? "Yes" : "No"),
      kv("Access scope", status.scope || "—"),
      kv("Backups using Drive", status.adapterEnabled ? "Yes" : "No"),
      el("div", { class: "row" }, [
        !status.connected ? actionButton("Connect Google Drive", start, { primary: true }) : null,
        status.connected && !status.adapterEnabled ? actionButton("Use Drive for backups", enable, { primary: true }) : null,
        status.adapterEnabled ? actionButton("Pause Drive backups", disable) : null,
        status.tokenPresent ? actionButton("Disconnect", disconnect) : null,
      ].filter(Boolean)),
    );
  }

  async function load() {
    if (isDemo()) {
      render({
        configured: false,
        clientIdConfigured: false,
        tokenPathConfigured: false,
        tokenPresent: false,
        connected: false,
        scope: null,
        message: "Google Drive connection is not available in demo mode.",
      });
      return;
    }
    try {
      render(await api("/api/v1/admin/drive"));
    } catch (e) {
      live.textContent = e.message || "Could not load Google Drive status.";
    }
  }

  async function start() {
    live.textContent = "Opening Google…";
    try {
      const result = await api("/api/v1/admin/drive/connect", { method: "POST", body: "{}" });
      live.textContent = result.message || "Approve access in the Google window.";
      const win = window.open(result.url, "_blank", "noopener");
      if (!win) live.textContent = "Allow pop-ups, then approve access in the Google window.";
      if (pollTimer) clearInterval(pollTimer);
      let attempts = 0;
      pollTimer = setInterval(async () => {
        attempts += 1;
        try {
          const status = await api("/api/v1/admin/drive");
          render(status);
          if (status.connected || attempts >= 20) {
            clearInterval(pollTimer);
            pollTimer = null;
          }
        } catch (e) {
          live.textContent = e.message || "Could not check the connection.";
        }
      }, 3000);
    } catch (e) {
      live.textContent = e.message || "Could not start the connection.";
    }
  }

  async function enable() {
    try {
      const r = await api("/api/v1/admin/drive/enable", { method: "POST", body: "{}" });
      live.textContent = r.message || "Google Drive backups enabled.";
      await load();
    } catch (e) {
      live.textContent = e.message || "Could not enable backups.";
    }
  }

  async function disable() {
    try {
      const r = await api("/api/v1/admin/drive/disable", { method: "POST", body: "{}" });
      live.textContent = r.message || "Google Drive backups paused.";
      await load();
    } catch (e) {
      live.textContent = e.message || "Could not pause backups.";
    }
  }

  async function disconnect() {
    try {
      await api("/api/v1/admin/drive/disconnect", { method: "POST", body: "{}" });
      await load();
    } catch (e) {
      live.textContent = e.message || "Could not disconnect Google Drive.";
    }
  }

  load();
  return () => {
    if (pollTimer) clearInterval(pollTimer);
  };
}
