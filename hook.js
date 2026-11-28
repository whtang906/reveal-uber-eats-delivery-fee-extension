(() => {
  'use strict';
  if (window.__UEFEE__) return;
  window.__UEFEE__ = true;

  // Matches getFeedV1, getSearchFeedV1, getSuggestedFeedV1, ...
  const API_RE = /\/_p\/api\/get\w*Feed\w*/;
  const FEE_CLASS = 'uef-original-fee';
  // Store ids are ~22-char base64ish tokens; the 15+ length threshold filters
  // out noise like ".../store/<slug>/details" links (id "details").
  const ID_RE = /^[A-Za-z0-9_-]{15,}$/;
  // ETA text may be a single value ("26 分鐘") or a range ("17–31 分鐘").
  const ETD_RE = /^\d[\d\s–—-]*分鐘\s*$/;

  // storeId (URL id or storeUuid) -> original fee string, e.g. "$10"
  const feeByStoreId = new Map();
  // exact store title -> fee (last-resort match when the URL id misses);
  // null marks an ambiguous (duplicated) title that must never match
  const feeByTitle = new Map();
  const diag = {
    url: location.href,
    hookStartedAt: new Date().toISOString(),
    fetchHooked: false,
    xhrHooked: false,
    responses: 0,
    storesScanned: 0,
    feesKnown: 0,
    sortFeesKnown: 0,
    patchPasses: 0,
    linksSeen: 0,
    cardsWithFeeData: 0,
    badgesFound: 0,
    etdFallbacks: 0,
    linkFallbacks: 0,
    patchedTotal: 0,
    feeMiss: 0, // card link whose store id/title was not in the fee map
    badgeMiss: 0, // fee shown via link fallback: no badge/ETA found near the card
    titleFallbackHits: 0,
    feeMissSamples: [], // first 5 unmatched links
    feelessSamples: [], // first 3 fee-matched cards that had no anchor element
    recentLogs: [],
    // fee-sort toggle
    buttonMounted: false,
    sortPasses: 0,
    lastSortMoved: 0,
    sortMovedTotal: 0,
    restores: 0,
    uberControlOffs: 0,
    barMisses: 0,
  };
  let patchTimer = null;
  let sortTimer = null;
  let warnedNoResponse = false;
  let warnedNoFees = false;
  let warnedNoBadge = false;
  let warnedNoSortFees = false;

  /* ---------------- fee-sort module: state ---------------- */

  const SORT_BTN_CLASS = 'uef-sort-toggle';
  const SORT_GRID_MIN = 4; // a container holding >= this many store cards is sortable
  const SORT_BTN_BASE_CSS = 'display:inline-flex;align-items:center;gap:6px;cursor:pointer;';

  const sortState = {
    on: false,
    mounted: false,
    button: null,
    barGroup: null,
    grids: new Map(), // grid container -> original card order (Element[])
  };
  // store id (URL id or storeUuid) -> numeric delivery fee, latest value wins.
  // Covers ALL stores (Uber One hidden fee + regular FARE badge) - unlike
  // feeByStoreId, which stays membership-only for the reveal feature.
  const sortFeeByStoreId = new Map();

  const log = (msg, warn) => {
    const line = '[UEFEE hook] ' + msg;
    if (warn) console.warn(line); else console.log(line);
    diag.recentLogs.push(line);
    if (diag.recentLogs.length > 50) diag.recentLogs.shift();
  };

  function setDocState() {
    try {
      const de = document.documentElement;
      if (!de) return;
      de.setAttribute('data-uefee-hook', '1');
      de.setAttribute('data-uefee-fees', String(feeByStoreId.size));
      de.setAttribute('data-uefee-patched', String(diag.patchedTotal));
      de.setAttribute('data-uefee-sort', sortState.mounted ? (sortState.on ? 'on' : 'off') : 'none');
    } catch (e) { /* ignore */ }
  }

  log('MAIN world hook active on ' + location.host);

  /* ---------------- response extraction ---------------- */

  function handleFeedResponse(json) {
    diag.responses++;
    const sizeBefore = feeByStoreId.size;
    let scanned = 0;
    let withRevealFees = 0;
    let withSortFees = 0;
    try {
      const seen = new Set();
      (function walk(node) {
        if (!node || typeof node !== 'object' || seen.has(node)) return;
        seen.add(node);
        if (Array.isArray(node)) {
          for (const n of node) walk(n);
          return;
        }
        // Store objects carry storeUuid + meta; carousels/sections may nest them anywhere,
        // so match on shape rather than a fixed path.
        if (typeof node.storeUuid === 'string' && Array.isArray(node.meta)) {
          scanned++;
          const r = collectStore(node);
          if (r.reveal) withRevealFees++;
          if (r.sort) withSortFees++;
        }
        for (const k in node) walk(node[k]);
      })(json);
    } catch (e) {
      log('failed to process feed response: ' + e, true);
    }
    const added = feeByStoreId.size - sizeBefore;
    diag.storesScanned += scanned;
    diag.feesKnown = feeByStoreId.size;
    diag.sortFeesKnown = sortFeeByStoreId.size;
    setDocState();
    log(
      'captured feed response #' + diag.responses + ': scanned ' + scanned + ' stores, ' +
      withRevealFees + ' member fees, ' + withSortFees + ' sortable, ' + added +
      ' new (reveal fees: ' + feeByStoreId.size + ', sortable: ' + sortFeeByStoreId.size + ')'
    );
    if (feeByStoreId.size === 0 && !warnedNoFees) {
      warnedNoFees = true;
      log('no Uber One $0-fee badges found in the responses. This is expected when NOT logged in with Uber One; if you ARE a member, please report.', true);
    }
    if (sortFeeByStoreId.size === 0 && !warnedNoSortFees) {
      warnedNoSortFees = true;
      log('no delivery fees at all (member or regular) in the responses - the fee-sort button stays hidden.', true);
    }
    schedulePatch();
    scheduleSortPass();
    if (added > 0) setTimeout(warnNothingPatched, 2500);
  }

  // Fee sources, two kinds of store:
  // - Uber One stores: the real fee hides in
  //   badgeDataWithFallback.membership.originalDeliveryFee -> reveal + sort
  // - Regular stores (FARE badge, e.g. "45TWD 費用") already display the real
  //   fee in badgeData.fare.deliveryFee -> sort only, never revealed
  function collectStore(store) {
    let revealFee = null;
    let sortFee = null;
    for (const meta of store.meta) {
      if (!meta) continue;
      const bdf = meta.badgeDataWithFallback;
      const membership = bdf && bdf.membership;
      if (membership && typeof membership.originalDeliveryFee === 'string' && membership.originalDeliveryFee) {
        revealFee = membership.originalDeliveryFee;
        sortFee = membership.originalDeliveryFee; // the hidden fee is the real fee
      } else {
        const fare = meta.badgeData && meta.badgeData.fare;
        if (fare && typeof fare.deliveryFee === 'string' && fare.deliveryFee && sortFee === null) {
          sortFee = fare.deliveryFee;
        }
      }
    }

    const ids = [store.storeUuid];
    const urlMatch = typeof store.actionUrl === 'string'
      ? store.actionUrl.match(/\/store\/[^/]+\/([^/?#]+)/)
      : null;
    if (urlMatch) ids.push(urlMatch[1]);

    const out = { reveal: false, sort: false };
    const num = parseFeeNum(sortFee);
    if (num !== null) {
      // latest value wins (fees are live: surge/refresh can change them)
      for (const id of ids) sortFeeByStoreId.set(id, num);
      out.sort = true;
    }
    if (!revealFee) return out;

    // exact-match title fallback (only unambiguous titles)
    const title = store.title && typeof store.title.text === 'string'
      ? store.title.text.trim()
      : null;
    if (title) {
      if (feeByTitle.has(title)) {
        if (feeByTitle.get(title) !== revealFee) feeByTitle.set(title, null);
      } else {
        feeByTitle.set(title, revealFee);
      }
    }

    for (const id of ids) {
      if (!feeByStoreId.has(id)) feeByStoreId.set(id, revealFee);
    }
    out.reveal = true;
    return out;
  }

  // "$10" / "10TWD 費用" -> 10; null when no digits are found.
  function parseFeeNum(fee) {
    if (typeof fee !== 'string') return null;
    const m = fee.match(/\d[\d.,]*/);
    if (!m) return null;
    const n = parseFloat(m[0].replace(/,/g, ''));
    return isFinite(n) ? n : null;
  }

  /* ---------------- network hooks ---------------- */

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function () {
      const args = arguments;
      const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
      const promise = origFetch.apply(this, args);
      if (API_RE.test(url)) {
        promise.then(function (res) {
          try {
            res.clone().json().then(handleFeedResponse).catch(function () {});
          } catch (e) { /* ignore */ }
        }).catch(function () {});
      }
      return promise;
    };
    diag.fetchHooked = true;
  }

  // Uber Eats uses XMLHttpRequest for the feed API.
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__ueFeeUrl = url;
    return origOpen.apply(this, arguments);
  };
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    if (this.__ueFeeUrl && API_RE.test(String(this.__ueFeeUrl))) {
      instrumentXhrSort(this);
      this.addEventListener('load', function () {
        try {
          let json = null;
          if (this.responseType === 'json' && this.response) {
            json = this.response;
          } else if (this.responseType === '' || this.responseType === 'text') {
            json = JSON.parse(this.responseText);
          }
          if (json) handleFeedResponse(json);
        } catch (e) { /* ignore */ }
      });
    }
    return origSend.apply(this, arguments);
  };
  diag.xhrHooked = true;
  log('fetch/XHR hooks installed (fetch:' + diag.fetchHooked + ', xhr:' + diag.xhrHooked + ')');

  /* ---------------- fee-sort: in-flight response sorting ---------------- */

  function sortActive() {
    return sortState.on && sortState.mounted;
  }

  // Shadow the instance's responseText/response accessors so the page reads
  // feed items already in fee order - React then renders them that way, so
  // its virtual DOM never disagrees with the real one. Applied lazily on
  // first read, only while the toggle is on; otherwise a clean passthrough.
  const XHR_DESCS = (function () {
    try { return Object.getOwnPropertyDescriptors(XMLHttpRequest.prototype); }
    catch (e) { return null; }
  })();

  function instrumentXhrSort(xhr) {
    if (!XHR_DESCS || xhr.__uefeeSort) return;
    xhr.__uefeeSort = true;
    let text = null; // sorted JSON string; stays null on passthrough
    let obj = null;
    let done = false;
    const ensure = () => {
      if (done) return;
      done = true;
      try {
        const src = xhr.responseType === 'json'
          ? XHR_DESCS.response.get.call(xhr)
          : JSON.parse(XHR_DESCS.responseText.get.call(xhr));
        if (src && sortFeedItemsInPlace(src)) {
          obj = src;
          text = JSON.stringify(src);
        }
      } catch (e) { /* passthrough */ }
    };
    const active = () => xhr.readyState === 4 && sortActive();
    Object.defineProperty(xhr, 'responseText', {
      configurable: true,
      get() {
        if (!active()) return XHR_DESCS.responseText.get.call(xhr);
        ensure();
        return text === null ? XHR_DESCS.responseText.get.call(xhr) : text;
      },
    });
    Object.defineProperty(xhr, 'response', {
      configurable: true,
      get() {
        const orig = XHR_DESCS.response.get.call(xhr);
        if (!active()) return orig;
        if (xhr.responseType === 'json') { ensure(); return obj || orig; }
        if (xhr.responseType === '' || xhr.responseType === 'text') { ensure(); return text === null ? orig : text; }
        return orig;
      },
    });
  }

  function feeFromStore(store) {
    let fee = null;
    for (const meta of store.meta || []) {
      if (!meta) continue;
      const bdf = meta.badgeDataWithFallback;
      const membership = bdf && bdf.membership;
      if (membership && typeof membership.originalDeliveryFee === 'string' && membership.originalDeliveryFee) {
        return membership.originalDeliveryFee;
      }
      const fare = meta.badgeData && meta.badgeData.fare;
      if (fare && typeof fare.deliveryFee === 'string' && fare.deliveryFee && fee === null) {
        fee = fare.deliveryFee;
      }
    }
    return fee;
  }

  // Find the flat feedItems array (data.feedItems) without assuming a fixed
  // path. Home-feed carousel responses carry feedItems too, but theirs hold
  // sections, not stores - the store redistribution below is a no-op there,
  // which is exactly the guard we want.
  function findFeedItems(node, depth) {
    if (!node || typeof node !== 'object' || depth > 5) return null;
    if (Array.isArray(node.feedItems)) return node.feedItems;
    for (const k in node) {
      const r = findFeedItems(node[k], depth + 1);
      if (r) return r;
    }
    return null;
  }

  // Stable sort of the store items among their own slots: non-store items
  // (banners/ads) keep their indices, unknown-fee stores sink to the end.
  function sortFeedItemsInPlace(json) {
    const arr = findFeedItems(json, 0);
    if (!arr || arr.length < 2) return false;
    const slots = [];
    for (let i = 0; i < arr.length; i++) {
      const it = arr[i];
      if (it && typeof it === 'object' && it.store && it.store.meta) slots.push(i);
    }
    if (slots.length < 2) return false;
    const keyed = slots.map((slot, k) => ({
      slot: slot,
      k: k,
      num: parseFeeNum(feeFromStore(arr[slot].store)),
    }));
    keyed.sort((a, b) => {
      const fa = a.num === null ? Infinity : a.num;
      const fb = b.num === null ? Infinity : b.num;
      return fa !== fb ? fa - fb : a.k - b.k;
    });
    const stores = keyed.map((e) => arr[e.slot]);
    let changed = false;
    slots.forEach((slot, j) => {
      if (arr[slot] !== stores[j]) changed = true;
      arr[slot] = stores[j];
    });
    return changed;
  }

  // If no API response was captured on a feed-like page (store cards present),
  // the hook likely arrived after the initial getFeedV1 (cold-start race).
  // Store/checkout pages never call the feed API, so they stay silent.
  setTimeout(function () {
    if (diag.responses === 0 && !warnedNoResponse) {
      warnedNoResponse = true;
      if (document.querySelectorAll('a[href*="/store/"]').length > 0) {
        log('no feed API response captured yet. If the feed is fully loaded, the hook may have arrived late - reload the page once, or scroll/apply a filter to trigger another feed request.', true);
      }
    }
  }, 8000);

  /* ---------------- DOM patching ---------------- */

  function schedulePatch() {
    if (patchTimer !== null) return;
    patchTimer = setTimeout(function () {
      patchTimer = null;
      try {
        patchAll();
      } catch (e) {
        log('patch error: ' + e, true);
      }
    }, 150);
  }

  function patchAll() {
    ensureSortButton();
    const links = document.querySelectorAll('a[href*="/store/"]');
    diag.patchPasses++;
    let withFee = 0;
    let patched = 0;
    for (const link of links) {
      const r = patchCard(link);
      if (r === 'dup' || r === 'patched') withFee++;
      if (r === 'patched') patched++;
    }
    diag.linksSeen = links.length;
    diag.cardsWithFeeData = withFee;
    diag.feesKnown = feeByStoreId.size;
    if (patched > 0) {
      diag.patchedTotal += patched;
      log(
        'patched ' + patched + ' card(s) [fee stores: ' + withFee +
        ', $0 badges: ' + diag.badgesFound + ', ETD fallbacks: ' + diag.etdFallbacks +
        ', link fallbacks: ' + diag.linkFallbacks + ', links: ' + links.length + ']'
      );
      setDocState();
    } else if (
      links.length > 5 && feeByStoreId.size > 0 && diag.patchedTotal === 0 &&
      diag.patchPasses >= 5
    ) {
      // fee data exists and cards are rendered, yet nothing ever matched
      warnNothingPatched();
    }
    return patched;
  }

  function storeIdFromHref(href) {
    const m = href.match(/\/store\/[^/]+\/([A-Za-z0-9_-]+)(?:[/?#]|$)/);
    const id = m ? m[1] : null;
    return id && ID_RE.test(id) ? id : null;
  }

  // Uber One "$0 外送費" badge; accept combined meta lines
  // (e.g. "$0 外送費 · 17–31 分鐘") by matching on both markers.
  function isBadgeText(text) {
    return text.indexOf('$0') !== -1 && text.indexOf('外送費') !== -1 && text.length <= 24;
  }

  // One decisive warn: dumps per-stage counters plus id samples so a single
  // console paste shows exactly where matching breaks.
  function warnNothingPatched() {
    if (warnedNoBadge || feeByStoreId.size === 0) return;
    if (diag.patchedTotal > 0) return;
    warnedNoBadge = true;
    const mapKeys = [];
    for (const k of feeByStoreId.keys()) {
      mapKeys.push(k);
      if (mapKeys.length >= 4) break;
    }
    log(
      'fee data known for ' + feeByStoreId.size + ' stores, but 0 of ' + diag.linksSeen +
      ' cards patched. breakdown: id-miss ' + diag.feeMiss + ', badge-miss ' + diag.badgeMiss +
      '. card href ids missing from fee map: ' +
      JSON.stringify(diag.feeMissSamples.map(function (s) { return s.id; })) +
      '. sample fee-map keys: ' + JSON.stringify(mapKeys) +
      '. If none of the href ids appear in the fee-map keys, the id namespaces differ - please report this line.',
      true
    );
    if (diag.feelessSamples.length > 0) {
      log('badge-miss card samples (cardText + the page\'s actual 外送費 lines): ' +
        JSON.stringify(diag.feelessSamples.slice(0, 2)), true);
    }
  }

  function patchCard(link) {
    const href = link.getAttribute('href') || '';
    const storeId = storeIdFromHref(href);
    // Not a store-card link (e.g. ".../store/<slug>/details") -> ignore silently
    if (!storeId) return null;
    let fee = feeByStoreId.get(storeId);
    let matchType = 'id';

    if (!fee) {
      // Last resort: match the card title against store titles from the feed.
      const title = findCardTitle(link);
      const tFee = title ? feeByTitle.get(title) : null;
      if (tFee) {
        fee = tFee;
        matchType = 'title';
        diag.titleFallbackHits++;
        log('title fallback used for ' + JSON.stringify(title) + ' -> ' + tFee);
      }
    }
    if (!fee) {
      diag.feeMiss++;
      if (diag.feeMissSamples.length < 5) {
        diag.feeMissSamples.push({ id: storeId, href: href.slice(0, 120) });
      }
      return null;
    }

    const found = findAnchorForLink(link, storeId);
    if (found.dup) return 'dup';
    if (found.via === 'link') {
      // No badge/ETA anywhere near this card - still show the fee inside the
      // link, and record a sample so the layout can be diagnosed.
      diag.badgeMiss++;
      recordFeelessSample(found.scope, href, fee, matchType);
    }
    found.anchor.appendChild(buildFeeSpan(fee));
    if (found.via === 'badge') diag.badgesFound++;
    else if (found.via === 'etd') diag.etdFallbacks++;
    else diag.linkFallbacks++;
    return 'patched';
  }

  // Card layouts vary: some wrap cards in li/figure/article, some in plain
  // divs with the badge outside the link. Search the nearest standard container
  // and the link, then walk up parents - stopping at carousel level (an
  // ancestor holding another store's card link) so we never patch a neighbor.
  function findAnchorForLink(link, storeId) {
    // Idempotency first: never append a second fee span, no matter which
    // container/scope a previous pass used.
    if (link.querySelector('.' + FEE_CLASS)) return { dup: true };

    const first = [];
    const li = link.closest('li, figure, article');
    if (li) first.push(li);
    first.push(link);

    for (const scope of first) {
      if (scope.querySelector('.' + FEE_CLASS)) return { dup: true };
      if (hasOtherStore(scope, storeId)) return { anchor: link, via: 'link', scope: link };
      const badge = findZeroFeeBadge(scope);
      if (badge) return { anchor: badge, via: 'badge', scope: scope };
      const etd = findEtdElement(scope);
      if (etd) return { anchor: etd, via: 'etd', scope: scope };
    }

    let p = link.parentElement;
    for (let i = 0; p && i < 8; i++, p = p.parentElement) {
      if (first.indexOf(p) !== -1) continue;
      if (p.querySelector('.' + FEE_CLASS)) return { dup: true };
      if (hasOtherStore(p, storeId)) break;
      const badge = findZeroFeeBadge(p);
      if (badge) return { anchor: badge, via: 'badge', scope: p };
      const etd = findEtdElement(p);
      if (etd) return { anchor: etd, via: 'etd', scope: p };
    }
    return { anchor: link, via: 'link', scope: link };
  }

  function hasOtherStore(scope, storeId) {
    for (const l of scope.querySelectorAll('a[href*="/store/"]')) {
      const id = storeIdFromHref(l.getAttribute('href') || '');
      if (id && id !== storeId) return true;
    }
    return false;
  }

  // Deepest element holding the Uber One "$0 外送費" badge.
  function findZeroFeeBadge(card) {
    const els = card.querySelectorAll('span, div, p, a, h3, h4');
    let best = null;
    for (const el of els) {
      const text = (el.textContent || '').trim();
      if (!isBadgeText(text)) continue;
      let deeper = false;
      for (const child of el.children) {
        if (isBadgeText((child.textContent || '').trim())) { deeper = true; break; }
      }
      if (!deeper) best = el;
    }
    return best;
  }

  // Fallback anchor: the ETA text ("17–31 分鐘") lives in the same meta row.
  function findEtdElement(card) {
    const els = card.querySelectorAll('span, div, p');
    let best = null;
    for (const el of els) {
      const text = (el.textContent || '').trim();
      if (!ETD_RE.test(text) || text.length > 14) continue;
      let deeper = false;
      for (const child of el.children) {
        if (ETD_RE.test((child.textContent || '').trim())) { deeper = true; break; }
      }
      if (!deeper) best = el;
    }
    return best;
  }

  function findCardTitle(link) {
    const hs = link.querySelectorAll('h2, h3, h4');
    for (const h of hs) {
      const text = (h.textContent || '').trim();
      if (text) return text;
    }
    return null;
  }

  function recordFeelessSample(card, href, fee, matchType) {
    if (diag.feelessSamples.length >= 3) return;
    let text = '';
    try {
      text = (card.innerText || card.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    } catch (e) { /* ignore */ }
    // Ground truth for badge-matching bugs: the exact lines the page renders
    // containing "外送費", plus what the fee-matched card itself shows.
    let pageBadgeLines = null;
    try {
      const m = document.body.innerText.match(/[^\n]*外送費[^\n]*/g);
      pageBadgeLines = m ? m.slice(0, 3) : [];
    } catch (e) { /* ignore */ }
    diag.feelessSamples.push({
      href: href.slice(0, 120),
      fee: fee,
      matchedBy: matchType,
      cardText: text,
      pageBadgeLines: pageBadgeLines,
    });
  }

  // "$10" -> "(10TWD)", aligned with Uber Eats' own FARE badge format
  // ("45TWD 費用"); strips currency prefixes and digit grouping commas.
  // Keeps the raw string if no digits are found.
  function formatFee(fee) {
    const digits = fee.replace(/^[^\d]+/, '').replace(/,/g, '').trim();
    return '(' + (digits || fee) + 'TWD)';
  }

  function buildFeeSpan(fee) {
    const span = document.createElement('span');
    span.className = FEE_CLASS;
    span.title = '原始外送費';
    span.textContent = formatFee(fee);
    // No font overrides: the span inherits size/color/weight from the
    // badge/ETD element it is appended to via normal CSS inheritance.
    span.style.cssText = 'margin-left:4px;white-space:nowrap;';
    return span;
  }

  /* ---------------- fee-sort: DOM reordering ---------------- */

  function cardSortFee(card) {
    for (const l of card.querySelectorAll('a[href*="/store/"]')) {
      const id = storeIdFromHref(l.getAttribute('href') || '');
      if (id && sortFeeByStoreId.has(id)) return sortFeeByStoreId.get(id);
    }
    return null;
  }

  function directCards(container) {
    const out = [];
    for (const el of container.children) {
      if (el.classList && el.classList.contains(SORT_BTN_CLASS)) continue;
      if (el.querySelector && el.querySelector('a[href*="/store/"]')) out.push(el);
    }
    return out;
  }

  function gridContainerFor(link) {
    let el = link;
    for (let i = 0; i < 10; i++) {
      const p = el.parentElement;
      if (!p) return null;
      if (p.querySelectorAll('a[href*="/store/"]').length >= SORT_GRID_MIN) return p;
      el = p;
    }
    return null;
  }

  // Sortable grids: containers holding several store cards. Horizontal rails
  // (overflow-x scrollers) are excluded - only the main grid is sorted.
  function gridContainers() {
    const seen = new Set();
    const out = [];
    for (const link of document.querySelectorAll('a[href*="/store/"]')) {
      const c = gridContainerFor(link);
      if (!c || seen.has(c)) continue;
      seen.add(c);
      if (directCards(c).length < SORT_GRID_MIN) continue;
      const ox = getComputedStyle(c).overflowX;
      if (ox === 'auto' || ox === 'scroll') continue;
      // rails/carousels never sort (live feed pages mix carousels with the
      // flat 所有商店 grid; verified carousel testids: *-desktop-carousel)
      if (c.closest('[data-testid*="carousel"]')) continue;
      out.push(c);
    }
    return out;
  }

  // Move cards into the order of `cards` while keeping every non-card node
  // (section headers, banners) and every card slot exactly where it was: a
  // comment marker is placed before each current card, cards are re-inserted
  // before their slot marker, then the markers are removed.
  function placeCards(container, cards) {
    const current = directCards(container);
    if (current.length !== cards.length) return false;
    const marks = current.map((c) => container.insertBefore(document.createComment('uefee-slot'), c));
    cards.forEach((card, i) => container.insertBefore(card, marks[i]));
    for (const m of marks) if (m.parentNode) m.parentNode.removeChild(m);
    return true;
  }

  function ensureSnapshot(container) {
    if (!sortState.grids.has(container)) sortState.grids.set(container, directCards(container));
  }

  function sortPass() {
    diag.sortPasses++;
    if (!sortActive()) return 0;
    let moved = 0;
    for (const c of gridContainers()) {
      ensureSnapshot(c);
      const cur = directCards(c);
      if (cur.length < SORT_GRID_MIN) continue;
      const feeOf = new Map();
      const idxOf = new Map();
      cur.forEach((el, i) => { feeOf.set(el, cardSortFee(el)); idxOf.set(el, i); });
      const target = cur.slice().sort((a, b) => {
        const fa = feeOf.get(a) === null ? Infinity : feeOf.get(a);
        const fb = feeOf.get(b) === null ? Infinity : feeOf.get(b);
        return fa !== fb ? fa - fb : idxOf.get(a) - idxOf.get(b);
      });
      let sorted = true;
      for (let i = 0; i < target.length; i++) if (target[i] !== cur[i]) { sorted = false; break; }
      if (sorted) continue; // idempotent: our own moves don't re-trigger anything
      if (placeCards(c, target)) moved += target.length;
    }
    diag.lastSortMoved = moved;
    diag.sortMovedTotal += moved;
    if (moved > 0) log('fee sort pass: ordered ' + moved + ' card(s) by delivery fee');
    return moved;
  }

  // Cheap restore (by design): cards that existed before the first sort go
  // back to their exact remembered slots; cards that first appeared while
  // sorted keep their current relative order at the end. A full React
  // re-render wipes the remembered order - whatever Uber rendered last
  // becomes the baseline.
  function restoreGrids() {
    for (const entry of Array.from(sortState.grids)) {
      const c = entry[0];
      const snap = entry[1];
      if (!c.isConnected) { sortState.grids.delete(c); continue; }
      const live = snap.filter((el) => el.isConnected);
      if (!live.length) { sortState.grids.delete(c); continue; }
      const cur = directCards(c);
      const late = cur.filter((el) => snap.indexOf(el) === -1);
      const target = live.concat(late);
      if (target.length === cur.length && placeCards(c, target)) diag.restores++;
    }
    sortState.grids.clear();
  }

  function setSort(on) {
    if (sortState.on === on) return;
    sortState.on = on;
    updateSortButton();
    setDocState();
    if (on) {
      log('fee sort ON (cheapest first)');
      scheduleSortPass();
    } else {
      restoreGrids();
      log('fee sort OFF - restore passes so far: ' + diag.restores);
    }
  }

  function scheduleSortPass() {
    if (sortTimer !== null) return;
    sortTimer = setTimeout(function () {
      sortTimer = null;
      try { sortPass(); } catch (e) { log('sort pass error: ' + e, true); }
    }, 250);
  }

  /* ---------------- fee-sort: toggle button ---------------- */

  function isZh() {
    return (document.documentElement.lang || 'zh').toLowerCase().indexOf('zh') === 0;
  }

  function commonAncestor(a, b) {
    for (let x = a; x; x = x.parentElement) if (x.contains(b)) return x;
    return null;
  }

  // The sort/filter pill bar. Preferred path (stable, verified on the live
  // site): Base Web marks it as a button-group with a sort/filter aria-label
  // (zh-TW: 排序與篩選). Fallback: a scan for buttons labeled 排序/Sort or
  // 篩選/Filters - never hashed class names, which churn between loads.
  function findBar() {
    const groups = Array.from(document.querySelectorAll('[data-baseweb="button-group"]'))
      .filter((g) => g.isConnected && g.getClientRects().length);
    const marked = groups.find((g) => /排序|篩選|sort|filter/i.test(g.getAttribute('aria-label') || ''));
    const group = marked || (groups.length === 1 ? groups[0] : null);
    if (group) {
      const btns = Array.from(group.querySelectorAll('button'))
        .filter((b) => b.isConnected && b.getClientRects().length);
      if (btns.length) return { pills: btns, group: group, styleSource: btns[btns.length - 1] };
    }
    let sortPill = null;
    let filterPill = null;
    for (const b of document.querySelectorAll('button')) {
      if (!b.isConnected || !b.getClientRects().length) continue;
      const label = ((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '')).trim().replace(/\s+/g, ' ');
      if (!label || label.length > 32) continue;
      if (!sortPill && (/^排序/.test(label) || /^sort\b/i.test(label))) { sortPill = b; continue; }
      if (!filterPill && (/^篩選/.test(label) || /^filters?\b/i.test(label))) filterPill = b;
    }
    const pills = [sortPill, filterPill].filter(Boolean);
    if (!pills.length) return null;
    if (pills.length === 2) {
      pills.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
    }
    const g2 = pills.length === 2
      ? (commonAncestor(pills[0], pills[1]) || pills[0].parentElement)
      : pills[0].parentElement;
    return { pills: pills, group: g2, styleSource: sortPill || filterPill };
  }

  function buildSortGlyph() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    const up = document.createElementNS(ns, 'path');
    up.setAttribute('d', 'M8 1 13 7H3z');
    const down = document.createElementNS(ns, 'path');
    down.setAttribute('d', 'M8 15 3 9h10z');
    svg.appendChild(up);
    svg.appendChild(down);
    return svg;
  }

  function updateSortButton() {
    const b = sortState.button;
    if (!b) return;
    b.setAttribute('aria-pressed', String(sortState.on));
    b.style.cssText = sortState.on
      ? SORT_BTN_BASE_CSS + 'background:#000;color:#fff;border-color:#000;'
      : SORT_BTN_BASE_CSS;
  }

  // Using any of Uber's own sort/filter controls yields: our toggle turns
  // off (visually un-pressed) and the remembered order is restored.
  function onUberControlClick(e) {
    const t = e.target;
    if (!(t && t.closest)) return;
    if (t.closest('.' + SORT_BTN_CLASS)) return;
    if (!t.closest('button')) return;
    if (sortState.on) {
      diag.uberControlOffs++;
      setSort(false);
      log("Uber's own sort/filter used - fee sort turned off");
    }
  }

  // Mount the toggle as the last pill of the sort/filter bar. Stays hidden
  // (counted in diag.barMisses) when the bar is absent or no fees are known.
  function ensureSortButton() {
    if (sortState.button && sortState.button.isConnected) return;
    sortState.button = null;
    sortState.barGroup = null;
    sortState.mounted = false;
    if (sortFeeByStoreId.size === 0) return;
    const bar = findBar();
    if (!bar) {
      diag.barMisses++;
      if (diag.barMisses === 40) {
        log('sort/filter bar not found after ' + diag.barMisses + ' attempts - fee-sort button stays hidden (expected on non-grid pages)', true);
      }
      return;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = (bar.styleSource && bar.styleSource.className ? bar.styleSource.className + ' ' : '') + SORT_BTN_CLASS;
    btn.dataset.uefee = 'sort';
    const zh = isZh();
    btn.title = zh ? '依外送費排序（低到高）' : 'Sort by delivery fee (low to high)';
    btn.setAttribute('aria-label', btn.title);
    btn.appendChild(buildSortGlyph());
    // 依外送費, not plain 外送費: the live /tw/feed bar already contains an
    // 外送費 *filter* pill (fee-threshold checkboxes), so the sort toggle
    // must read unambiguously.
    btn.appendChild(document.createTextNode(zh ? '依外送費' : 'By delivery fee'));
    btn.addEventListener('click', (e) => { e.stopPropagation(); setSort(!sortState.on); });
    const last = bar.pills[bar.pills.length - 1];
    last.parentNode.insertBefore(btn, last.nextSibling); // last pill in the group
    bar.group.addEventListener('click', onUberControlClick, true);
    sortState.button = btn;
    sortState.barGroup = bar.group;
    sortState.mounted = true;
    diag.buttonMounted = true;
    updateSortButton();
    setDocState();
    log('fee-sort toggle mounted next to the sort/filter bar');
    if (sortState.on) scheduleSortPass(); // toggle state survives SPA navigation
  }



  /* ---------------- keep up with SPA re-renders / infinite scroll ---------------- */

  const observer = new MutationObserver(function () {
    schedulePatch();
    scheduleSortPass();
  });
  try {
    // documentElement may not exist yet at document_start; document always does.
    observer.observe(document.documentElement || document, { childList: true, subtree: true });
  } catch (e) {
    document.addEventListener('DOMContentLoaded', function () {
      observer.observe(document.documentElement || document, { childList: true, subtree: true });
    }, { once: true });
  }
  schedulePatch();
  scheduleSortPass();
  setDocState();

  // Debug/verification helpers (safe to call from DevTools console)
  window.__UEFEE_DEBUG__ = {
    fees: feeByStoreId,
    titles: feeByTitle,
    sortFees: sortFeeByStoreId,
    get responses() { return diag.responses; },
    get sortOn() { return sortState.on; },
    feed: handleFeedResponse,
    patchNow: patchAll,
    sortNow: sortPass,
    sortToggle: function () { setSort(!sortState.on); return sortState.on; },
    diag: function () { return JSON.parse(JSON.stringify(diag)); },
  };
  log('ready. Verify with window.__UEFEE_DEBUG__.diag(); fee-sort: __UEFEE_DEBUG__.sortToggle() / .sortFees.');
})();