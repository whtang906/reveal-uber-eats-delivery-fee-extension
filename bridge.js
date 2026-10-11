'use strict';
// Isolated-world bootstrap. Runs on every Uber Eats page load at document_start.
// Isolated-world scripts are NOT subject to the page's CSP, so this always runs.
// The service worker registers hook.js as a persistent MAIN-world script at
// document_start (applied by the browser itself, no SW round-trip needed);
// this bridge only asks the SW to inject as a FALLBACK when that beacon is
// missing (fresh install before registration lands, or registration was wiped).
// All pipeline stages log with [UEFEE ...] prefixes so failures are traceable.
try {
  document.documentElement.setAttribute('data-uefee-bridge', '1');
} catch (e) {
  /* documentElement may not exist yet at document_start */
}
console.log('[UEFEE bridge] content script active on ' + location.host);

function requestInjection() {
  try {
    chrome.runtime.sendMessage({ type: 'uefee-inject-main' }, (resp) => {
      if (chrome.runtime.lastError) {
        console.warn('[UEFEE bridge] inject request failed: ' + chrome.runtime.lastError.message);
        return;
      }
      if (resp && resp.ok) {
        console.log('[UEFEE bridge] service worker confirmed hook injection');
      } else {
        console.warn('[UEFEE bridge] service worker injection error: ' + (resp && resp.err));
      }
    });
  } catch (e) {
    console.warn('[UEFEE bridge] ' + e);
  }
}

// The registered MAIN-world hook sets data-uefee-hook synchronously at
// document_start; check shortly after and fall back only if it is absent.
setTimeout(function () {
  const de = document.documentElement;
  if (de && de.getAttribute('data-uefee-hook')) {
    console.log('[UEFEE bridge] MAIN-world hook already active (registered script)');
    return;
  }
  requestInjection();
}, 300);

// Surface service worker logs in the page console (so everything is in one place).
chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'uefee-sw-log') {
    (msg.warn ? console.warn : console.log)('[UEFEE sw] ' + msg.msg);
  }
});