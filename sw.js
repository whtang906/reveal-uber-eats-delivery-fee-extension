'use strict';

const HOOK_ID = 'uefee-main-hook';
const MATCHES = ['https://www.ubereats.com/*', 'https://ubereats.com/*'];

function swlog(msg, warn) {
  (warn ? console.warn : console.log)('[UEFEE sw] ' + msg);
}

// Relay service worker logs into the page console via the bridge.
function relayToTab(tabId, msg, warn) {
  try {
    chrome.tabs.sendMessage(tabId, { type: 'uefee-sw-log', msg: msg, warn: !!warn }).catch(() => {});
  } catch (e) {
    /* tab gone - ignore */
  }
}

// Serialize registration so concurrent SW wake-ups can't interleave one
// call's unregister with another's register (which would briefly leave the
// hook unregistered).
let ensureChain = Promise.resolve();
function ensureRegistered() {
  ensureChain = ensureChain.then(async () => {
    try {
      await chrome.scripting.unregisterContentScripts({ ids: [HOOK_ID] });
    } catch (e) {
      /* not registered yet */
    }
    try {
      await chrome.scripting.registerContentScripts([
        {
          id: HOOK_ID,
          matches: MATCHES,
          js: ['hook.js'],
          runAt: 'document_start',
          world: 'MAIN',
          persistAcrossSessions: true,
        },
      ]);
      swlog('dynamic MAIN-world registration of hook.js OK (id=' + HOOK_ID + ')');
    } catch (e) {
      swlog('dynamic registration FAILED: ' + e, true);
    }
  });
  return ensureChain;
}

ensureRegistered();

// Backfill: inject into Uber Eats tabs that are already open (they missed
// document_start, but the hook still catches future feed API calls).
chrome.runtime.onInstalled.addListener(async (details) => {
  swlog('onInstalled (' + details.reason + ') - registering and backfilling open tabs');
  await ensureRegistered();
  try {
    const tabs = await chrome.tabs.query({ url: MATCHES });
    swlog('backfill: injecting hook into ' + tabs.length + ' open Uber Eats tab(s)');
    for (const t of tabs) {
      chrome.scripting
        .executeScript({
          target: { tabId: t.id },
          files: ['hook.js'],
          world: 'MAIN',
          injectImmediately: true,
        })
        .then(() => relayToTab(t.id, 'backfill injection OK for tab ' + t.id))
        .catch((e) => relayToTab(t.id, 'backfill injection FAILED: ' + e, true));
    }
  } catch (e) {
    swlog('backfill tabs.query failed: ' + e, true);
  }
});

// Fallback path: the bridge asks the service worker to inject the MAIN-world hook.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'uefee-inject-main' && sender.tab) {
    chrome.scripting
      .executeScript({
        target: { tabId: sender.tab.id },
        files: ['hook.js'],
        world: 'MAIN',
        injectImmediately: true,
      })
      .then(() => {
        swlog('hook.js injected into MAIN world via executeScript (tab ' + sender.tab.id + ')');
        sendResponse({ ok: true });
        relayToTab(sender.tab.id, 'hook.js injected into MAIN world via executeScript');
      })
      .catch((e) => {
        swlog('executeScript FAILED (tab ' + sender.tab.id + '): ' + e, true);
        sendResponse({ ok: false, err: String(e) });
        relayToTab(sender.tab.id, 'executeScript FAILED: ' + e, true);
      });
    return true;
  }
});