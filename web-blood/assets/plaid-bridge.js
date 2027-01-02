// Minimal Plaid Link SDK bridge for Radiant v2 (blood-web).
// Observes `data-plaid-open` on <html> and posts results to `#plaid-bridge-out`.
(() => {
  const ATTR = "data-plaid-open";
  const OAUTH_KEY = "radiant_plaid_oauth";
  const SDK_URL = "https://cdn.plaid.com/link/v2/stable/link-initialize.js";
  let lastNonce = 0;
  let loading = null;

  function loadPlaid() {
    if (window.Plaid) return Promise.resolve(window.Plaid);
    if (!loading) {
      loading = new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = SDK_URL;
        s.async = true;
        s.onload = () => (window.Plaid ? resolve(window.Plaid) : reject(new Error("Plaid Link failed to load")));
        s.onerror = () => { loading = null; reject(new Error("Plaid Link failed to load")); };
        document.head.append(s);
      });
    }
    return loading;
  }

  function clearOAuth() {
    try { localStorage.removeItem(OAUTH_KEY); } catch (_) {}
  }

  function emit(payload) {
    const el = document.getElementById("plaid-bridge-out");
    if (!el) return;
    el.value = JSON.stringify(payload);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function handleAttr() {
    const raw = document.documentElement.getAttribute(ATTR);
    if (!raw) return;
    let req;
    try { req = JSON.parse(raw); } catch (_) { return; }
    const nonce = Number(req && req.nonce);
    if (!nonce || nonce === lastNonce || !req.token) return;
    lastNonce = nonce;
    const slug = String(req.workspaceSlug || "");
    const oauthState = {
      linkToken: req.token,
      workspaceId: req.workspaceId || "",
      workspaceSlug: slug,
      mode: req.mode || "new",
      connectionId: req.connectionId || null,
      connectToken: null,
      returnTo: "/radiant-blood/v2/w/" + encodeURIComponent(slug) + "/accounts",
    };
    loadPlaid().then((plaid) => {
      try { localStorage.setItem(OAUTH_KEY, JSON.stringify(oauthState)); } catch (_) {}
      const handler = plaid.create({
        token: req.token,
        onSuccess: (publicToken) => {
          clearOAuth();
          emit({ nonce, public_token: publicToken || "", cancelled: false, error: "" });
          handler.destroy();
        },
        onExit: (err) => {
          clearOAuth();
          const msg = err && (err.display_message || err.error_message) ? String(err.display_message || err.error_message) : "";
          emit({ nonce, public_token: "", cancelled: !msg, error: msg });
          handler.destroy();
        },
      });
      handler.open();
    }).catch((err) => {
      clearOAuth();
      emit({ nonce, public_token: "", cancelled: false, error: err && err.message ? String(err.message) : "Plaid Link failed to load" });
    });
  }

  new MutationObserver(handleAttr).observe(document.documentElement, { attributes: true, attributeFilter: [ATTR] });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", handleAttr, { once: true });
  else handleAttr();
})();
