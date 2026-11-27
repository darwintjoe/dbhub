import { el, card, actionButton, copyButton, toast } from "../lib/dom.js";

export function mountSetup(main, ctx) {
  const { api } = ctx;

  const wrap = el("div", { class: "setup-wrap" });
  const cardEl = card({ title: "First-time setup", subtitle: "Three quick steps to finish the appliance" });
  const step = el("div", { class: "stack" });
  cardEl.querySelector(".card-body").appendChild(step);
  wrap.appendChild(cardEl);
  main.appendChild(wrap);

  const state = { company: "", timezone: "UTC", email: "", code: "" };

  function labelInput(label, type, value, onChange) {
    const input = el("input", { type, value: value || "" });
    input.addEventListener("input", () => onChange(input.value));
    return el("div", { class: "field" }, [el("label", { text: label }), input]);
  }

  function renderIdentity() {
    step.replaceChildren(
      labelInput("Company name", "text", state.company, (v) => { state.company = v; }),
      labelInput("Timezone", "text", state.timezone, (v) => { state.timezone = v; }),
      el("div", { class: "row" }, [actionButton("Next", renderEmail, { primary: true })]),
    );
  }

  function renderEmail() {
    const input = labelInput("Admin email", "email", state.email, (v) => { state.email = v; });
    const hint = el("p", { class: "muted", text: "OTP login codes will be sent to this address." });
    const next = actionButton("Next", () => {
      if (!state.email || !state.email.includes("@")) { toast("Enter a valid email", "warning"); return; }
      renderCode();
    }, { primary: true });
    step.replaceChildren(input, hint, el("div", { class: "row" }, [next]));
  }

  function renderCode() {
    const codeInput = labelInput("Setup code", "text", state.code, (v) => {
      state.code = v.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
      codeInput.querySelector("input").value = state.code;
    });
    const hint = el("p", { class: "muted", text: "Paste the code from setup-code.txt. Hyphens and spaces are ignored." });
    const submitBtn = actionButton("Complete setup", submit, { primary: true });
    step.replaceChildren(codeInput, hint, el("div", { class: "row" }, [submitBtn]));
  }

  async function submit() {
    try {
      const data = await api("/api/v1/admin/setup", {
        method: "POST",
        body: JSON.stringify({
          code: state.code, email: state.email,
          companyName: state.company, timezone: state.timezone,
        }),
      });
      if (data.csrfToken) ctx.setCsrfToken?.(data.csrfToken);
      location.hash = "#/overview";
      ctx.boot?.();
    } catch (e) { toast(e.message, "warning"); }
  }

  renderIdentity();
  return () => {};
}