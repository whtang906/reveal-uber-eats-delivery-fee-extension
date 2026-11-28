# Reveal Delivery Fee for Uber Eats (TW)

**揭露 Uber Eats 隱藏外送費** — reveals the original delivery fee Uber Eats hides behind its "$0 外送費" promo badge.

```
$0 外送費 (10TWD)
          ^^^^^^^ added by this extension (font size/color inherited from the badge)
```

Since **v1.4.0** it can also **sort the restaurant grid by that real delivery fee** — one Uber-style toggle next to Uber's own sort/filter buttons (see [Fee-sort toggle](#fee-sort-toggle-v140)).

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
| `hook.js` | MAIN (injected via the scripting API) | Hooks XHR/fetch, parses delivery fees (hidden member fees + regular FARE badges), patches the DOM, and owns the fee-sort toggle: in-flight response sorting, DOM reordering, and the button next to Uber's own sort/filter pills. |

The `__UEFEE__` guard at the top of `hook.js` makes multiple injections harmless (first one wins).

## How it works

- Uber Eats' feed API goes over **XMLHttpRequest** (`POST /_p/api/getFeedV1`, plus `getSearchFeedV1` etc.)
- The hook identifies store objects by shape (`storeUuid` + `meta[]`) anywhere in the response and collects delivery fees from **two** badge structures:
  - Uber One stores: `badgeDataWithFallback.membership.originalDeliveryFee` — the real fee behind the "$0 外送費" copy. Used for **both** the reveal span and sorting.
  - Regular stores: `badgeData.fare.deliveryFee` (FARE badge, e.g. "10TWD 費用"). Used for **sorting only** — they already display their fee, so the reveal feature still skips them by design.
  Two separate maps keep the semantics apart: `feeByStoreId` (reveal, membership-only, first value wins) and `sortFeeByStoreId` (sorting, all stores, latest value wins — fees are live and surge can change them).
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

## Fee-sort toggle (v1.4.0)

An Uber-style pill button —「依外送費」/ "By delivery fee" with a sort glyph, mounted as the **last pill** of Uber's sort/filter bar — reorders the restaurants by their real delivery fee (the hidden fee for $0-badge cards, the FARE badge fee for regular ones). It only appears once the bar is found **and** fee data has been captured; otherwise it stays hidden (counted in `diag().barMisses`, with one console note).

Bar detection prefers the stable, live-verified marker — Base Web's `div[data-baseweb="button-group"]` with a sort/filter `aria-label` (zh-TW:「排序與篩選」) — and falls back to scanning for buttons labeled 排序/Sort or 篩選/Filters. Hashed CSS-module class names are never relied on (they churn between loads). Logged out, the bar exists **only on `/tw/feed`** (search/category/city pages render none — the strings sit unused in the i18n blob); logged-in layouts are pending verification.

Behavior:

- **Two-state toggle** — off ↔ cheapest first. Stable sort: equal fees keep Uber's order, unknown-fee cards sink to the end in their current order. Banners/ads never move.
- **Hybrid sorting**:
  - **In flight**: the XHR's `responseText`/`response` accessors are shadowed on matching feed requests, so the page parses feed items already in fee order — React renders them that way and its virtual DOM never disagrees with the real one. Non-store items keep their original indices in the response. (The fetch path has no in-flight sort; newly rendered cards are ordered by the DOM pass below instead.)
  - **DOM reordering**: rendered cards are re-slotted with comment-node markers so every non-card node and card position stays put. The pass is idempotent — an already-sorted grid is left untouched, so the `MutationObserver` pipeline never chases its own mutations. It re-applies after SPA re-renders, infinite scroll (new pages interleave into the merged order), and fee updates.
- **Cheap restore on toggle-off** — cards that existed before the first sort return to their exact remembered slots; cards that first appeared while sorted keep their current relative order at the end. No re-fetch is forced. After a full re-render (e.g. changing Uber's own sort), the remembered order is gone — whatever Uber rendered last becomes the baseline.
- **Lifecycle** — the toggle state is in-memory: it survives SPA navigation within the tab (new grid pages re-sort) and resets on a full page reload. Using any of Uber's own sort/filter controls turns the fee sort **off** and visually un-presses the button.
- The button clones the adjacent Uber pill's classes at runtime (hashed CSS-module classes are read, never hardcoded), adds a `uef-sort-toggle` marker class, and mimics Uber's selected-pill look (dark fill) when active. Label follows the page language via `<html lang>`. It reads 依外送費 ("by delivery fee"), **not** plain 外送費 — the live `/tw/feed` bar already contains an 外送費 *filter* pill (fee-threshold checkboxes), so the sort toggle must read unambiguously.

Grid detection: the container nearest to the store links that holds ≥4 cards, excluding horizontal scrollers (`overflow-x: auto/scroll`) and anything inside `[data-testid*="carousel"]` — so on `/tw/feed` only the flat 所有商店 grid sorts and carousel sections are never reordered; on flat grid pages (search/category) the whole grid is sortable.

## Known edge cases
- **The first page load right after installing/reloading the extension** may miss the initial API call (dynamic registration not in effect yet) — reload the page once. Afterwards the registration persists in the browser profile and survives browser restarts.
- **Logged out**: most cards only show endorsements (e.g. "物超所值") and the API response contains **no** fee data, so nothing is displayed. (Logged in with Uber One, every card has fee data.)
- Pages already loaded when the extension is installed receive a backfill injection, so later API calls (scrolling, filtering) are still captured.
- Store/checkout pages also run the hook, but the "no feed API response" warning is never emitted there.
- **Fee sort — page availability**: the toggle needs the sort/filter bar to mount. Live-verified while logged out: the bar exists only on `/tw/feed`; search, category, and city pages render none (sort/filter strings sit unused in the i18n blob), so the button stays hidden there. Logged-in layouts are pending verification. On `/tw/feed` the toggle sorts the flat 所有商店 grid; carousel sections are double-guarded (`overflow-x` + `[data-testid*="carousel"]`) and never reorder.
- **Fee sort — full re-render while sorted** (e.g. changing Uber's own sort, then toggling our sort off): the remembered original order is gone, so whatever Uber rendered last becomes the restore baseline. Reload the page for a pristine order.
- **Fee sort — feed over fetch**: Uber's feed API currently uses XHR; if it ever moves to `fetch`, the in-flight response sort stops applying and sorting falls back to the DOM pass (still correct, but new cards appear unsorted for ~250ms first).
- **Fee sort — bar changes**: if Uber removes the `data-baseweb="button-group"` marker *and* renames the 排序/Sort or 篩選/Filters pills, the bar can't be found and the button stays hidden (`diag().barMisses` climbs). Report the diag output.

## Verification & debugging

After reloading an Uber Eats tab, the DevTools console (default levels; filter `UEFEE`) shows the full pipeline:

```
[UEFEE bridge] content script active on www.ubereats.com
[UEFEE bridge] MAIN-world hook already active (registered script)
[UEFEE hook] MAIN world hook active on www.ubereats.com
[UEFEE hook] fetch/XHR hooks installed (fetch:true, xhr:true)
[UEFEE hook] ready. Verify with window.__UEFEE_DEBUG__.diag(); fee-sort: __UEFEE_DEBUG__.sortToggle() / .sortFees.
[UEFEE hook] captured feed response #1: scanned 265 stores, 87 member fees, 263 sortable, 174 new (reveal fees: 174, sortable: 530)
[UEFEE hook] patched 87 card(s) [fee stores: 87, $0 badges: 87, ETD fallbacks: 0, link fallbacks: 0, links: 290]
[UEFEE hook] fee-sort toggle mounted next to the sort/filter bar
[UEFEE hook] fee sort ON (cheapest first)
[UEFEE hook] fee sort pass: ordered 120 card(s) by delivery fee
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
| Sort button never appears on a browse page | That page may render no sort/filter bar at all (live-verified logged out on search/category/city pages) or no fee data yet → check `diag().barMisses` and `diag().sortFeesKnown`; report both |
| Toggle on but grid unchanged | The cards' href ids are missing from `__UEFEE_DEBUG__.sortFees` → compare the keys against the card href ids and report |
| Toggle off but grid stays fee-sorted | A full re-render wiped the remembered order (documented edge case) → reload the page |

Console diagnostics API (call from DevTools):

```js
window.__UEFEE_DEBUG__.diag()      // full diagnostic report (counters, samples, last 50 [UEFEE] log lines)
window.__UEFEE_DEBUG__.fees        // Map: storeId -> original fee string (e.g. "$10"; member stores only)
window.__UEFEE_DEBUG__.sortFees    // Map: storeId -> numeric fee (ALL stores; used by the sort)
window.__UEFEE_DEBUG__.titles      // Map: store title -> fee (used by the title fallback)
window.__UEFEE_DEBUG__.responses   // number of captured feed API responses
window.__UEFEE_DEBUG__.patchNow()  // manually re-run the DOM patch; returns how many cards were patched
window.__UEFEE_DEBUG__.sortOn      // boolean: current fee-sort toggle state
window.__UEFEE_DEBUG__.sortToggle() // toggle the fee sort (same as clicking the button); returns the new state
window.__UEFEE_DEBUG__.sortNow()   // manually re-run the sort pass; returns how many cards were (re)ordered
window.__UEFEE_DEBUG__.feed(json)  // feed a response manually (for testing)
```

Quick check without DevTools: the `<html>` tag carries `data-uefee-bridge`, `data-uefee-hook`, `data-uefee-fees`, `data-uefee-patched` and `data-uefee-sort` (`none`/`off`/`on`) attributes as each stage completes.

## Development notes

- The extension name and description are localized through Chrome's `_locales` i18n: English (`en`, the `default_locale` fallback) and 繁體中文 (`zh_TW`), resolved by the browser's UI language. (Chrome Web Store listings have separate per-language fields in the Developer Dashboard.)
- Branded Chrome (137+) ignores `--load-extension` on the command line; use [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/) for automated tests.
- Verified on Chrome for Testing 155: the page CSP blocks static MAIN-world scripts (an example.com control runs fine), and the reworked pipeline (bridge → hook → capture → DOM patch) passes end to end.
- Fee sort: a logged-out DOM survey of the live site (Playwright, 2026-11) pinned down the bar marker (`data-baseweb="button-group"` / aria-label 排序與篩選), the existing 外送費 filter pill (hence our 依外送費 label), carousel testids, and card/grid structure; the full toggle pipeline (mount → sort → yield → restore → in-flight) passes 30 end-to-end checks in a Chromium harness against a synthetic Uber-like page (`data-baseweb` markers included). Logged-in verification on the live site is the remaining step.

## Disclaimer

This is an unofficial personal project, not affiliated with or endorsed by Uber Technologies, Inc. "Uber Eats" is used solely to describe compatibility; all trademarks belong to their respective owners.