# Reveal Delivery Fee for Uber Eats (TW)

**揭露 Uber Eats 隱藏外送費** — reveals the original delivery fee Uber Eats hides behind its "$0 外送費" promo badge.

```
$0 外送費 (10TWD)
          ^^^^^^^ added by this extension (font size/color inherited from the badge)
```

## Why?

Uber Eats renders a "$0 外送費" (zero delivery fee) badge on store cards and hides the real delivery fee behind it. The hidden fee never leaves the page though — it is right there in the feed API response, in `badgeDataWithFallback.membership.originalDeliveryFee`. What started as an Uber One member promo has since been extended to hide the original fee from everyone. This extension simply reads the fee the page already has and shows it next to the badge.

## Install (unpacked)

1. Open `chrome://extensions/`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select this folder
4. Reload any open Uber Eats tabs

## Architecture (shaped by Uber Eats' page CSP)

**Key constraint**: per Chrome's documentation — "When a content script is injected into the main world, the CSP of the page applies." Uber Eats ships a nonce-based `script-src` policy that **blocks** statically-declared `world: "MAIN"` content scripts (verified empirically). Injections made through the `chrome.scripting` API are not subject to the page's CSP.

Hence the three-layer design:

| File | World | Role |
|---|---|---|
| `bridge.js` | ISOLATED (static) | Runs on every page load (the isolated world is not subject to page CSP). The dynamically registered hook is normally already injected by the browser; the bridge only asks the service worker to inject as a **fallback** when its beacon is missing. |
| `sw.js` | Service worker | ① Registers `hook.js` as a MAIN-world script at `document_start` via `registerContentScripts` (`persistAcrossSessions` — applied by the browser itself, no running SW needed) ② `executeScript({world:'MAIN'})` fallback when the bridge asks ③ Backfills injection into already-open tabs on install. |
| `hook.js` | MAIN (injected via the scripting API) | Hooks XHR/fetch, parses `originalDeliveryFee`, patches the DOM. |

The `__UEFEE__` guard at the top of `hook.js` makes multiple injections harmless (first one wins).

## How it works

- Uber Eats' feed API goes over **XMLHttpRequest** (`POST /_p/api/getFeedV1`, plus `getSearchFeedV1` etc.)
- The hook identifies store objects by shape (`storeUuid` + `meta[]`) anywhere in the response and collects every meta entry containing `badgeDataWithFallback.membership.originalDeliveryFee` — the real fee behind the "$0 外送費" copy. Regular stores (FARE badge, e.g. "45TWD 費用") already display their real fee and have no membership structure, so they are skipped by design.
- Store matching: the store ID at the end of `actionUrl` (or the `storeUuid`) is matched against card link hrefs. If the id doesn't match, an exact card-title comparison (`<h2>`–`<h4>`) is the fallback (ambiguous duplicate titles never match).
- Display format: `"$10"` → strip the currency prefix and digit-grouping commas → `(10TWD)`, aligned with Uber Eats' own FARE badge format ("45TWD 費用"); the raw string is shown if no digits are found. Only `margin` and `white-space` are set — font size/color/weight are inherited from the badge/ETA element via normal CSS inheritance.
- Badge location chain (card layouts vary — e.g. `MINISTORE_LAYOUT` wraps cards in plain divs with the badge outside the `<a>`):
  1. nearest `li/figure/article`
  2. the link itself
  3. up to 8 ancestor levels, stopping at any level containing another store's link (= carousel container, so a neighbor card is never patched)
  4. append inside the link as a guaranteed-visible fallback (and record a diagnostic sample)

  The ETA anchor supports both single values ("26 分鐘") and ranges ("17–31 分鐘").
- Non-card links are filtered out by id format (15+ character base64ish ids) — e.g. carousel See-all links (`/tw/feeds/...?ctx=<store id inside>`) and `.../details` links
- A `MutationObserver` handles SPA re-renders and infinite scroll; patching is idempotent (at most one fee span per card)

## Known edge cases

- **The first page load right after installing/reloading the extension** may miss the initial API call (dynamic registration not in effect yet) — reload the page once. Afterwards the registration persists in the browser profile and survives browser restarts.
- **Logged out**: most cards only show endorsements (e.g. "物超所值") and the API response contains **no** fee data, so nothing is displayed. (Logged in with Uber One, every card has fee data.)
- Pages already loaded when the extension is installed receive a backfill injection, so later API calls (scrolling, filtering) are still captured.
- Store/checkout pages also run the hook, but the "no feed API response" warning is never emitted there.

## Verification & debugging

After reloading an Uber Eats tab, the DevTools console (default levels; filter `UEFEE`) shows the full pipeline:

```
[UEFEE bridge] content script active on www.ubereats.com
[UEFEE bridge] MAIN-world hook already active (registered script)
[UEFEE hook] MAIN world hook active on www.ubereats.com
[UEFEE hook] fetch/XHR hooks installed (fetch:true, xhr:true)
[UEFEE hook] ready. Verify with window.__UEFEE_DEBUG__.diag() in the console.
[UEFEE hook] captured feed response #1: scanned 265 stores, 87 with fees, 174 new (known total: 174)
[UEFEE hook] patched 87 card(s) [fee stores: 87, $0 badges: 87, ETD fallbacks: 0, link fallbacks: 0, links: 290]
```

If you see `[UEFEE bridge] service worker confirmed hook injection` and `[UEFEE sw] ...` lines instead, the fallback injection path was used (registration not in effect yet) — equally normal.

Whichever line disappears tells you where the pipeline broke:

| Missing | Meaning |
|---|---|
| No `[UEFEE bridge]` at all | Extension not loaded / match failure → check `chrome://extensions` |
| Bridge present, no `[UEFEE hook]` | Hook not injected (neither registration nor fallback) → inspect the service worker console under `chrome://extensions` |
| Hook ran but "no feed API response captured yet" | Hook arrived late (fresh-install cold-start race) → reload once, or scroll/filter to trigger another feed request |
| Captured but "0 with fees" while logged in with Uber One | No fee data in the API response → report |
| Fees known but high "id-miss" | Card href ids don't match the fee map → report the whole line (includes href ids and fee-map key samples) |
| Fees known but high "link fallbacks" + card samples | No badge/ETA found near the cards; fee shown inside the link instead → report the sample contents (includes the page's actual 外送費 lines) so badge matching can be fixed |

Console diagnostics API (call from DevTools):

```js
window.__UEFEE_DEBUG__.diag()      // full diagnostic report (counters, samples, last 50 [UEFEE] log lines)
window.__UEFEE_DEBUG__.fees        // Map: storeId -> original fee string (e.g. "$10")
window.__UEFEE_DEBUG__.titles      // Map: store title -> fee (used by the title fallback)
window.__UEFEE_DEBUG__.responses   // number of captured feed API responses
window.__UEFEE_DEBUG__.patchNow()  // manually re-run the DOM patch; returns how many cards were patched
window.__UEFEE_DEBUG__.feed(json)  // feed a response manually (for testing)
```

Quick check without DevTools: the `<html>` tag carries `data-uefee-bridge`, `data-uefee-hook`, `data-uefee-fees` and `data-uefee-patched` attributes as each stage completes.

## Development notes

- The extension name and description are localized through Chrome's `_locales` i18n: English (`en`, the `default_locale` fallback) and 繁體中文 (`zh_TW`), resolved by the browser's UI language. (Chrome Web Store listings have separate per-language fields in the Developer Dashboard.)
- Branded Chrome (137+) ignores `--load-extension` on the command line; use [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/) for automated tests.
- Verified on Chrome for Testing 155: the page CSP blocks static MAIN-world scripts (an example.com control runs fine), and the reworked pipeline (bridge → hook → capture → DOM patch) passes end to end.

## Disclaimer

This is an unofficial personal project, not affiliated with or endorsed by Uber Technologies, Inc. "Uber Eats" is used solely to describe compatibility; all trademarks belong to their respective owners.