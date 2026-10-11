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
  };
  let patchTimer = null;
  let warnedNoResponse = false;
  let warnedNoFees = false;
  let warnedNoBadge = false;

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
    } catch (e) { /* ignore */ }
  }

  log('MAIN world hook active on ' + location.host);

  /* ---------------- response extraction ---------------- */

  function handleFeedResponse(json) {
    diag.responses++;
    const sizeBefore = feeByStoreId.size;
    let scanned = 0;
    let withFees = 0;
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
          if (collectStore(node)) withFees++;
        }
        for (const k in node) walk(node[k]);
      })(json);
    } catch (e) {
      log('failed to process feed response: ' + e, true);
    }
    const added = feeByStoreId.size - sizeBefore;
    diag.storesScanned += scanned;
    diag.feesKnown = feeByStoreId.size;
    setDocState();
    log(
      'captured feed response #' + diag.responses + ': scanned ' + scanned + ' stores, ' +
      withFees + ' with fees, ' + added + ' new (known total: ' + feeByStoreId.size + ')'
    );
    if (feeByStoreId.size === 0 && !warnedNoFees) {
      warnedNoFees = true;
      log('no Uber One $0-fee badges found in the responses. This is expected when NOT logged in with Uber One; if you ARE a member, please report.', true);
    }
    schedulePatch();
    if (added > 0) setTimeout(warnNothingPatched, 2500);
  }

  // Only Uber One stores matter: their fee badge says "$0 外送費" while the real
  // fee hides in badgeDataWithFallback.membership.originalDeliveryFee.
  // Regular stores (FARE badge, e.g. "45TWD 費用") already display the real fee -> skip.
  function collectStore(store) {
    let fee = null;
    for (const meta of store.meta) {
      const membership = meta && meta.badgeDataWithFallback && meta.badgeDataWithFallback.membership;
      if (membership && typeof membership.originalDeliveryFee === 'string' && membership.originalDeliveryFee) {
        fee = membership.originalDeliveryFee;
      }
    }
    if (!fee) return false;

    const ids = [store.storeUuid];
    const urlMatch = typeof store.actionUrl === 'string'
      ? store.actionUrl.match(/\/store\/[^/]+\/([^/?#]+)/)
      : null;
    if (urlMatch) ids.push(urlMatch[1]);

    // exact-match title fallback (only unambiguous titles)
    const title = store.title && typeof store.title.text === 'string'
      ? store.title.text.trim()
      : null;
    if (title) {
      if (feeByTitle.has(title)) {
        if (feeByTitle.get(title) !== fee) feeByTitle.set(title, null);
      } else {
        feeByTitle.set(title, fee);
      }
    }

    for (const id of ids) {
      if (!feeByStoreId.has(id)) feeByStoreId.set(id, fee);
    }
    return true;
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

  /* ---------------- keep up with SPA re-renders / infinite scroll ---------------- */

  const observer = new MutationObserver(schedulePatch);
  try {
    // documentElement may not exist yet at document_start; document always does.
    observer.observe(document.documentElement || document, { childList: true, subtree: true });
  } catch (e) {
    document.addEventListener('DOMContentLoaded', function () {
      observer.observe(document.documentElement || document, { childList: true, subtree: true });
    }, { once: true });
  }
  schedulePatch();
  setDocState();

  // Debug/verification helpers (safe to call from DevTools console)
  window.__UEFEE_DEBUG__ = {
    fees: feeByStoreId,
    titles: feeByTitle,
    get responses() { return diag.responses; },
    feed: handleFeedResponse,
    patchNow: patchAll,
    diag: function () { return JSON.parse(JSON.stringify(diag)); },
  };
  log('ready. Verify with window.__UEFEE_DEBUG__.diag() in the console.');
})();