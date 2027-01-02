# `blood-web` Feedback — Building Radiant v2 (`s55`)

- **Date:** 2027-01-02
- **`anomalyco/blood-web` commit:** `41bca676b35717eb4745baa8f4f6821b925fdbae` (`dev`)
- **Blood toolchain:** `0.0.30` (`#b47e811c`, store vintage `#0a10e4f8`), isolated from global `0.0.21`
- **Scope built:** `/root/projects/radiant-blood/web-blood/` — a standalone, **0 B user JS/TS** SPA (`Home` with interactive 140px SVG cumulative spending chart + inline Inbox, `Transactions` with 500-row date-grouped table + search/filters, shared `TransactionInspector` with postings/logs/changes/source, top-tabs shell, workspace switcher, account menu, `light-dark()` theme toggle), built via `web.build.Site.for_subpath("dist", "/radiant-blood/v2")` and served alongside the existing SolidJS UI at `/radiant-blood/v2/`.
- **Measured bundle sizes (release `--opt z --lto full`):**
  - `radiant.<hash>.wasm`: **390,603 B** raw (**153,847 B** gzip-9)
  - `blood-boot.<hash>.js`: **36,439 B** raw (**13,967 B** gzip-9)
  - `blood-theme.<hash>.js`: **353 B** raw (**292 B** gzip-9)
  - `blood-net.<hash>.js` (lazy, fetched): **7,445 B** raw (**2,983 B** gzip-9)
  - `blood-host.<hash>.js` (lazy, fetched): **38,588 B** raw (**13,471 B** gzip-9)
  - `blood-motion.<hash>.js` (lazy, **emitted but never fetched**): **17,803 B** raw (**6,844 B** gzip-9)
  - `styles.<hash>.css`: **27,743 B** raw (**5,814 B** gzip-9)
  - `index.html`: **1,283 B** raw (**654 B** gzip-9)
  - **Total fetched JS + WASM (excl. font):** 473,428 B raw / **184,560 B** gzip-9 (`user_js = 0 B`).

What genuinely impressed us first: ~2,500 lines of pure Blood (`caps: []`) compiled and passed `blood check` with only 3 borrow errors after fixing `as` casts; `blood pkg lock` resolved all 5 transitive `.Git` + `.Blood` dependencies cleanly on the first try; SVG `createElementNS` (including `linearGradient`, `viewBox`, `class`), `PointerEvent.local_x`/`width`, `Subs.resize`, `Subs.shortcut`, and `Head.theme` all worked cleanly in Chromium with zero page errors and zero user JS.

Below is the candid critique, split strictly into (1) fundamental architectural questions & proposed changes and (2) small nits, bugs, and rough edges.

---

## 1. Fundamental architectural questions & proposed changes

### 1.1 No first-class JS interop / port boundary for mandatory third-party SDKs (e.g. Plaid Link)
- **Why it works this way:** `blood-web` enforces a strictly zero-import `wasm32-unknown-unknown` binary and mediates all browser effects through `bw_call` and the fixed `blood-boot`/`blood-net`/`blood-host` JS bundles. That gives strong portability, predictable CSP, and no `wasm-bindgen` glue bloat.
- **Where it breaks down:** Real production apps cannot avoid third-party JS SDKs that must run inside the page: **Plaid Link** (`https://cdn.plaid.com/link/v2/stable/link-initialize.js`), Stripe Elements, Turnstile/hCaptcha, Mapbox, WebAuthn wrappers, or OAuth popup helpers. Even `Cmds.broadcast` / `Subs.broadcast` cannot serve as an escape hatch because `buses` in `js/blood-host.js:544-550` is a **module-private `WeakMap`**.
- **How Plaid Link would have to work today:**
  1. *Leave the SPA (what Radiant v2 does for now):* call `POST /connections/handoff` and `Cmds.load("/radiant-blood/connect/{token}")` (or link out with `data-native` to the v1 SolidJS Accounts page).
  2. *DOM-attribute/hidden-input smuggling (~40-line `plaid-bridge.js`):* load via `Head.Tag.script(...)`. **WASM → JS:** `c.set_doc_attr("data-plaid-open", link_token)` watched by a `MutationObserver` on `document.documentElement`, which lazy-loads `link-initialize.js` and calls `Plaid.create({ token, onSuccess, onExit }).open()`. **JS → WASM:** serialize `{ public_token, cancelled, error }` into a hidden `<input id="plaid-bridge-out">` with `v.on(web.CHANGE)` and call `el.dispatchEvent(new Event("change", { bubbles: true }))`. That is fragile, untyped, pollutes `<html>` and the DOM, and requires bypassing `web.runtime.build_csp` entirely (see §2.2).
- **Concrete proposal:** Keep the WASM binary zero-import, and add an **Elm-style typed `Port` / `CustomEvent` channel** in `blood-host.js` (opt-in, zero bytes when unused):
  - `Cmds.emit_port(name: str, json_payload: str)` → dispatches `new CustomEvent("bw:port:" + name, { detail: payload })` on the island root (or calls a registered `window.__bwPorts[name](payload)`).
  - `Subs.port(name: str, f: (move str) -> M)` → listens for `bw:in:<name>` on the island root (or exposes `islandEl.bwSend(name, json)`).
  - Pair with a `script_src` / `frame_src` extension on `CspOptions` and an explicit `web.build` / `Site` declaration so apps that stay 100% pure Blood keep `user_js = 0 B` and strict CSP, while apps embedding Plaid Link or Stripe get a clean, auditable, 10-line adapter instead of `MutationObserver` + fake `<input>` hacks.

### 1.2 WASM bundle size & `std.json` / `blood-host` granularity for real SPAs
- **Observation:** A compact **2-page** SPA (Home + Transactions + Inspector, zero third-party deps beyond `web`) compiled with `--opt z --lto full` is **390.6 KB raw / 153.8 KB gzip** of WASM, plus **82.8 KB raw / 30.7 KB gzip** of fetched runtime JS (**184.6 KB gzip total**). For comparison, an equivalent SolidJS 2-page app is typically ~25–45 KB gzip total.
- **Why:**
  - `blood-web`'s `Response.json` doc comment notes `@derive(std.Json)` is fine for full SPAs, and `std.json.Value` / `std.json.Doc` pulls in `f64` parsing/formatting. We used `@derive(std.Json)` on 11 DTOs plus `std.json.Value.parse` (needed for polymorphic `SourceTransaction.status`, `Proposal.payload`, and `TxChange.op_json`), plus `std.text.fmt_f64_fixed` for SVG coordinates. Every `@derive(std.Json)` + `std.json.Value` + Unicode/stdlib formatting routine adds real code size in freestanding `wasm32`.
  - `blood-host.js` is a single **38.6 KB raw (13.5 KB gz)** chunk — larger than `blood-boot.js` itself — and gets pulled in as soon as you touch *any* single host feature (here: `storage_get`/`storage_set` for theme, `set_title`, `set_doc_attr`, and `Subs.resize`).
- **Concrete proposal:**
  1. Ship a `blood-web size` / twiggy-style breakdown (or document top WASM weight contributors: `std.json`, `std.Show`, `f64` formatting, allocator, VDOM) and investigate whether `std.json` or `dispatch_prod` can drop unused `Show`/panic-formatting paths under `--opt z`.
  2. Split `blood-host.js` (or keep tiny essentials like `set_title`, `set_doc_attr`, `storage` in a ~2 KB chunk, separate from `Intl`, clipboard, media, observers, broadcast, dialogs, etc.).
  3. Only emit `blood-motion.<hash>.js` (17.8 KB) into `dist/assets/` when at least one page actually enables `motion` (see §2.5).

### 1.3 Client-side routing lacks a first-class `base_path`, and `onDocClick` intercepts outside the app
- **Why it works this way:** `js/blood-net.js:100-119` (`onDocClick`) intercepts every same-origin root-relative `<a href="/...">` inside the island root unless it carries `data-native`, `download`, or `target`, calls `history.pushState`, and sends `location.pathname + location.search` to `Route.parse`.
- **Where it feels wrong:**
  - When mounted at a subpath (`/radiant-blood/v2/`), every single link to a sibling route on the same origin (`/radiant-blood/w/<slug>/inbox`, `/accounts`, `/categories`, `/activity`, `/settings`, `/radiant-blood/auth/login`) gets hijacked as an SPA navigation unless the author remembers `v.attr("data-native", "")` on every single `v.link(...)`. In Radiant v2, we had to annotate **11** separate links with `data-native`.
  - Worse, if `Route.parse` returns `.None`, `history.pushState` has **already** mutated the browser URL before WASM rejects the route, silently leaving the user on a stale page with a broken URL.
  - `@derive(web.Route)` does not handle `base_path` stripping or query strings (`?account=...`), forcing a manual `impl web.Route` with string slicing.
- **Concrete proposal:**
  - Pass `data-bw-base="/radiant-blood/v2"` (automatically populated by `Site.for_subpath` and `MountOptions.base_path`) to `blood-net.js`. Only intercept links matching that segment-boundary prefix; let everything else navigate natively by default.
  - When `Route.parse` returns `.None` (or before committing `pushState`), fall back to `location.assign(href)` instead of mutating `history` and dropping the event.
  - Pass `(path, query)` separately (or add `Route.parse_url(path, query)`) and support `base_path` in `web.Route`.

### 1.4 `Cmds.fetch` / `Subs.responses` vs. `web.Query`: HTTP error model & response headers
- **What happened:** In `pkg/web/subs.blood:160-166`, `decode_fetch_payload` splits HTTP responses at `200..299`: 2xx becomes `.Ok(Response { status, headers, body })`, while **all** non-2xx responses become `.Err(.Status(status, body_text))` — **discarding response headers** and forcing UTF-8 lossy decoding.
  - This immediately bit us on `GET /api/v1/me` returning `401`: checking `if resp.status == 401u16` inside `.Ok(resp)` never ran; instead it fell into `.Err(err)` and rendered `NetError.Status { 0: 401, 1: ... }` until we matched `.Err(.Status(401u16, _))`. (Even `examples/crud/reduce.blood:45` checks `if reply.status != 200u16` inside `.Ok(reply)`, which is misleading when `401`/`404`/`500` arrive in `.Err(.Status)`!)
  - Dropping headers on non-2xx also prevents reading `Retry-After` on `429`/`503`, `WWW-Authenticate` on `401`, or `X-Request-Id` on `500`.
  - Additionally, `web.Request` has no `credentials` or `redirect` option (`js/blood-net.js:223` relies on browser defaults `same-origin` / `follow`). When we fetched `GET /radiant-blood/` and the backend returned a `302` to an absolute `https://jamesbox.exe.xyz/...` URL, `fetch` automatically followed it across scheme/port and triggered a CSP `connect-src 'self'` error; we could not pass `redirect: "manual"`.
  - Finally, correlating 11 concurrent endpoints via `State` fields (`req_me: u64`, `req_accounts: u64`, ...) + `sub.responses` works and is explicit, though verbose. `Cmds.fetch` returning a `RequestId` instead of accepting a `Msg` mapper keeps `Cmds` free of closures, which is clean for HMR/serialization, so we understand the trade-off — `web.Query` helps, though a lightweight `Cmds.fetch_msg` or `RequestMap` helper would reduce boilerplate for one-shot mutations.
- **Concrete proposal:**
  - Either deliver all HTTP responses (including 4xx/5xx) as `.Ok(Response)` (matching the Fetch API, reserving `NetError` for transport failures) **or** preserve `headers: Vec<(str, str)>` in `NetError.Status(Response)` and document clearly on `Cmds.fetch` / `Response` that non-2xx is `.Err(.Status)` (and clean up the dead-looking `reply.status != 200` hint in `examples/crud`).
  - Add `Request.with_credentials(Credentials)` and `Request.with_redirect(RedirectMode)`.

### 1.5 `Intl` is async and `f64`-only — unusable for synchronous views and exact decimals
- **Why it works this way:** Zero-import WASM cannot synchronously call `Intl.NumberFormat` or `Intl.DateTimeFormat` inside `draw()`, so `pkg/web/intl.blood` exposes `Cmds.format_intl` + `Subs.intl` taking `f64`.
- **Where it breaks down:** Financial apps (and any dense table — 500 transaction rows × amount + base amount + date) need synchronous formatting inside `draw()` and **exact decimal strings** (never `f64`, which loses precision on large balances and sub-unit FX). We had to write a ~200-line pure-Blood `ui/format.blood` with fixed-point `i64` (`1/10000`), hardcoded currency symbols, English month names, and Howard Hinnant's epoch-to-YMD conversion. That works for `en-US`, and completely breaks down if you want real locale-aware formatting (`de-DE`, `ja-JP`, user timezone for RFC 3339 timestamps — note `Env` also lacks `tz_offset_min` / `locale`!).
- **Concrete proposal:**
  - Accept exact decimal `str` in `IntlItem.Number` (JS `Intl.NumberFormat.prototype.format(string)` has supported decimal strings natively since ES2023 / `Intl.NumberFormat` v3!).
  - Populate `Env` with `locale: str` and `tz_offset_min: i32` (plus optional `decimal_sep` / `group_sep` or a tiny sync locale snapshot) at mount time so pure-Blood formatters can render in the user's local timezone and separators synchronously in `draw()`.

### 1.6 Full-tree `draw()` + unkeyed VDOM shifting on high-frequency interactions (SVG hover)
- **What happened:** In our Home spending chart, we initially rendered the hover crosshair `<line>` and two `<circle>` dots conditionally (`if s.hover_day is .Some(hd) { ... }`) *before* the transparent hit-target `<rect>` carrying `POINTER_MOVE` and `POINTER_LEAVE`. Moving the mouse onto the chart worked, but moving the mouse **off** the chart left the tooltip stuck (`afterTip: 1`) because inserting 3 unkeyed siblings before `<rect>` shifted its child index and caused the VDOM to replace/rebind the element under the pointer, missing the delegated `pointerout`!
- **Workaround:** Keep the crosshair `<line>` and both `<circle>` dots permanently mounted (toggling `opacity="0"` / `"1"`) and also attach `POINTER_LEAVE` on the outer `.r-chart-wrap` `<div>`.
- **Also worth noting:** Every `POINTER_MOVE` that changes `hover_day` re-runs the entire `draw(s, mut v)` (including `compute_spending_series` and `draw_transaction_table` unless memoized in `State`). For 12 rows on Home that's instant; for a 500-row table with a chart above it, having a `v.memo(key, dep, body)` / `v.lazy` primitive (like Elm's `Html.Lazy`) or documented `web.slots` pattern would avoid recomputing and diffing 500 rows on every hover or menu toggle.
- **Concrete proposal:**
  - Add a warning/doc note on `POINTER_ENTER`/`POINTER_LEAVE` (and consider emitting a synthetic `pointerleave` when a hovered node with a `POINTER_LEAVE` listener is removed/replaced during patching).
  - Offer an Elm-style `View.lazy` / subtree-skip keyed by a `u64` version/hash (or document how to split interactive charts into separate islands or `web.slots`).

### 1.7 Toolchain coupling & multi-package boilerplate for standalone apps
- **Observation:** `radiant-blood` is on Blood `0.0.21` while `blood-web` tracks `0.0.30` with no tagged releases (only `branch: "dev"`). We had to isolate `web-blood/` as its own `workspace.blood` with **3 separate member packages** (`ui/`, `wasm/`, `site/`) just to keep `ui` and `site` free of `ffi: Ffi { symbols: ["bw_call"] }`, repeating the full `Dep { name: "web", source: .Git { url: ..., branch: "dev", path: "pkg/web" } }` stanza in every member's `package.blood`.
- **Concrete proposal:**
  - Publish versioned git tags matching Blood releases (e.g. `v0.1.0` for Blood `0.0.30`).
  - Support workspace-level shared `deps` (or `blood-web build` generating the `wasm` `bw_call` shim automatically without requiring a committed `wasm/` package in every repo).
  - Document the `clang` + `wasm-ld` (`lld`) requirement prominently in `README.md` (and note the Clang `23.1.5` loop-vectorization warning we hit on Arch Linux).

---

## 2. Small nits, bugs, and rough edges

1. **`Attrs` `view str` fields reject inline interpolated strings in named-field shorthand:**
   - Writing `v.el("button", key: "rej-${p.id}", ...)` fails compilation with:
     ```text
     [access] rejected view_escapes: borrowed view (borrowed at expr 263)
     --> ui/home.blood:696:49: borrows `__fmt0` here
     hint: the view borrows local `__fmt0` past its scope
     ```
   - **Workaround:** Bind `let rej_key = "rej-${p.id}"` on the line before every `v.el` / `v.tr` / `v.div` that uses a dynamic `key:`, `class:`, `label:`, or `title:`. (This is very common in UI code — extending the temporary's lifetime to the enclosing call or taking `str` where needed would eliminate a lot of ceremony.)
2. **`CspOptions` lacks `script_src` and `frame_src`:**
   - `web.runtime.build_csp` (`pkg/web/runtime/csp.blood`) only exposes `inline_style`, `img_src`, and `connect_src`. Adding a single external SDK (like Plaid Link) forces hand-writing the entire CSP header string and risking accidentally omitting `'wasm-unsafe-eval'`.
3. **`Response.json` swallows `std.json.Bad` error details:**
   - `pkg/web/types.blood:429` maps every decode failure to `.Err(.Decode("invalid JSON"))`. We bypassed `Response.json` completely and called `std.json.decode<T>(resp.text())` directly so we could surface `bad.format()`. `Response.json` should return `.Err(.Decode(bad.format()))` (at least in dev, or always).
4. **`Head.theme` storage key coupling is undocumented and live toggle requires 3 calls:**
   - `js/blood-theme.js` hardcodes `localStorage.getItem("bw:" + attrName)` (`bw:data-theme`) and sets `document.documentElement.style.colorScheme` only on initial load. `Head.theme`'s doc comment (`pkg/web/types.blood:278-280`) doesn't mention the `bw:` prefix. Toggling theme live from WASM requires calling all three: `c.set_doc_attr("data-theme", v)`, `c.set_doc_style("color-scheme", v)`, and `c.storage_set("bw:data-theme", v)`. A single `Cmds.set_theme(attr, value)` (or `Cmds.set_remembered_attr`) helper would keep both sides in sync.
5. **`web.build.Site` emits `blood-motion.<hash>.js` even when unused:**
   - Our page emitted `data-bw-feat="net,host"` and never passed `motion: true`, and Chromium never fetched `blood-motion`, yet `dist/assets/blood-motion.2ec8468f58a2.js` (17,803 B) was still written and counted inside `lazy_js=63836B (23390B gz)` in `Report.format_table()`.
6. **No `on_input`, `on_keydown`, `on_click_stop`, or SVG helper sugar:**
   - `View` provides `on_click`, `on_double_click`, `on_hover`, and `on_change`, while `INPUT`, `KEY_DOWN`, `POINTER_MOVE`, `POINTER_LEAVE`, and `stop: true` clicks all go through `v.on(web.X, ...) { ev => .Some(...) }`.
   - `v.on_click` also requires `.clone()` on captured strings inside a `v.el(...) { v => ... }` closure (`[access] rejected moved_read_param: cannot move out of closure capture tx_id`), and `draw_button` with `stop: true` had to use `v.on(web.CLICK, stop: true) { _ => .Some(msg.clone()) }` (which in turn required `@derive(Eq, Show)` / cloneable `Msg` — wait: `v.button` supports `stop: true` via `ButtonOptions`, just not `data-pri="true"` or custom attributes without `v.el("button")`).
   - SVG has no `v.svg` / `v.path` / `v.line` / `v.circle` / `v.rect` helpers, so icons and charts are verbose blocks of `v.tag("path") { v => v.attr("d", ...) }`.
7. **`web.build.Site` CSS asset URL rewriting:**
   - `Site.add_asset("InterVariable.woff2", ...)` returns a content-hashed URL, and `Site.add_css_bundle` does not rewrite `url(...)` references inside CSS. We had to read `assets/styles.css`, run `std.text.replace(raw_css, "__INTER_FONT_URL__", font_url)`, and pass the result to `site.add_css_bytes(...)`. (Note: `minify_css` *did* properly preserve spaces in `calc(100% + 6px)` and `light-dark(...)` — nice!)
8. **`web.build.Site` hash format & SPA fallback mismatch with common static servers:**
   - `web.build` emits `assets/<stem>.<12hex><ext>` (dot-separated), whereas Vite/Astro/our `website/src/static-site.ts` expects `-<hash>.<ext>`, and `Site.for_subpath` disables `_headers` (`emit_cf_headers = false`), so CSP and SPA `200` fallback for `/w/<slug>/transactions` must be configured in the host server.
9. **`blood pkg lock` rejects `--db`:**
   - Running `blood --db "$BLOOD_DB" pkg lock` fails with `pkg: --db cannot be used with pkg because it does not open a store`, whereas `check`, `test`, `build`, and `show` all take `--db`. Slightly surprising when wrapping `blood` in a build script.
10. **Blood stdlib nits hit while writing the UI (not strictly `blood-web`, worth noting):**
    - `std.json.Number` is `pub struct Number { pub text: str }` with `@derive(std.Show)`, so `"${value}"` formats as `Number { text: "33" }` rather than `"33"` (unlike `std.json.Value`'s `Show`, which formats as RFC 8259 JSON). That silently made `std.num.parse_i64("${value}") ?? 0i64` return `0` for `Inbox.total` until we switched to `value.text`.
    - No `std.url.encode` in stdlib (we wrote a 20-line RFC 3986 `url_encode` helper in `ui/format.blood`).
    - `wasm-ld` is not bundled with Blood and wasn't installed on `worker-9` (had to install `lld` via `pacman`); on `jamesbox`, `wasm-ld` lives in `/usr/lib/llvm21/bin/` outside default `PATH`.
    - Native build of `radiant.site.main` emitted: `warning: Clang 23.1.5 has a known loop-vectorization miscompile at -O2/-O3; upgrade to Clang 23.1.8+ or set BLOOD_CC to another Clang 16+ driver`.
11. **Radiant backend gap (not `blood-web`):**
    - `GET /radiant-blood/api/v1/me` returns only `{ workspaces }` with no `user` (`email`, `name`). Without editing `radiant-blood/src/`, v2 fetches `GET /radiant-blood/w/<slug>` (which returns `200 OK` HTML, avoiding the `302` to absolute `https://` on `GET /radiant-blood/`) and parses `<script id="radiant-boot" type="application/json">` for `user`. Adding `user: { email, name }` to `MeView` would remove that extra request.