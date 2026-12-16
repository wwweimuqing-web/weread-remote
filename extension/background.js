import {
  COMMANDS,
  DEFAULT_RUNTIME_STATUS,
  DEFAULT_SETTINGS,
  MSG_TYPES,
  STORAGE_KEYS,
  generateRoomId,
  isBuiltinReadingHost,
  isSupportedReadingUrl
} from './shared/protocol.js';

const CUSTOM_SCRIPT_ID = 'custom-reading-sites';
let creatingOffscreen = null;
let statusQueue = Promise.resolve();

function patchRuntimeStatus(patch) {
  statusQueue = statusQueue.then(async () => {
    const stored = await chrome.storage.local.get(STORAGE_KEYS.RUNTIME_STATUS);
    const prev = { ...DEFAULT_RUNTIME_STATUS, ...(stored[STORAGE_KEYS.RUNTIME_STATUS] || {}) };
    const next = { ...prev, ...patch };
    await chrome.storage.local.set({ [STORAGE_KEYS.RUNTIME_STATUS]: next });
    return next;
  });
  return statusQueue;
}

async function ensureSettingsInitialized() {
  const stored = await chrome.storage.local.get([STORAGE_KEYS.SETTINGS, STORAGE_KEYS.RUNTIME_STATUS]);
  const saved = stored[STORAGE_KEYS.SETTINGS] || {};
  const merged = { ...DEFAULT_SETTINGS, ...saved };
  // A drag produces many messages. Reading settings must not broadcast a settings
  // change or overwrite a newer runtime status on every movement.
  if (Array.isArray(saved.customSites) && saved.roomId?.length >= 8 &&
      stored[STORAGE_KEYS.RUNTIME_STATUS] && Object.keys(DEFAULT_SETTINGS).every(k => k in saved)) {
    return merged;
  }
  if (!Array.isArray(merged.customSites)) {
    merged.customSites = [];
  }
  if (!merged.roomId || merged.roomId.length < 8) {
    merged.roomId = generateRoomId(10);
  }
  await chrome.storage.local.set({
    [STORAGE_KEYS.SETTINGS]: merged,
    [STORAGE_KEYS.RUNTIME_STATUS]: {
      ...DEFAULT_RUNTIME_STATUS,
      ...(stored[STORAGE_KEYS.RUNTIME_STATUS] || {})
    }
  });
  return merged;
}

async function syncCustomSiteContentScripts(customSites = []) {
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [CUSTOM_SCRIPT_ID] });
  } catch {
    // Ignore when not registered yet
  }

  const validOrigins = [];
  for (const origin of customSites) {
    try {
      const hasPerm = await chrome.permissions.contains({ origins: [`${origin}/*`] });
      if (hasPerm) validOrigins.push(origin);
    } catch {
      // Ignore malformed origin
    }
  }

  if (validOrigins.length === 0) return;

  await chrome.scripting.registerContentScripts([
    {
      id: CUSTOM_SCRIPT_ID,
      matches: validOrigins.map((origin) => `${origin}/*`),
      js: ['content/weread-controller.js'],
      runAt: 'document_idle'
    }
  ]);
}

async function ensureOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });
  if (contexts.length > 0) return;

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  creatingOffscreen = chrome.offscreen.createDocument({
    url: 'offscreen/offscreen.html',
    reasons: ['AUDIO_PLAYBACK', 'WEB_RTC'],
    justification: 'Keep LAN remote WebSocket and silent MediaSession audio alive when side panel closes.'
  });

  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

async function findTargetReadingTab(settings) {
  const tabs = await chrome.tabs.query({});
  const supported = tabs.filter((tab) => isSupportedReadingUrl(tab.url, settings.customSites));
  if (!supported.length) return null;

  const scoreTab = (tab) => {
    let score = 0;
    if (tab.active && tab.lastFocusedWindow) score += 100;
    else if (tab.active) score += 30;
    if (tab.url && /\/web\/reader\/|chapter|read/i.test(tab.url)) score += 15;
    if (tab.url && tab.url.includes('weread.qq.com')) score += 5;
    return score;
  };

  supported.sort((a, b) => {
    const diff = scoreTab(b) - scoreTab(a);
    if (diff !== 0) return diff;
    return (b.lastAccessed || 0) - (a.lastAccessed || 0);
  });
  return supported[0];
}

async function sendToReadingTabWithHotInject(tabId, payload) {
  try {
    return await chrome.tabs.sendMessage(tabId, payload);
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content/weread-controller.js']
    });
    return await chrome.tabs.sendMessage(tabId, payload);
  }
}

async function recordCommandHistory(command, source) {
  await patchRuntimeStatus({
    lastCommand: command,
    lastSource: source || '',
    lastCommandAt: Date.now()
  });
}

async function handleDispatchCommand(command, source, motion) {
  if (!Object.values(COMMANDS).includes(command)) return { ok: false, error: 'unknown_command' };
  if (command === COMMANDS.PAD_MOVE &&
      (!Number.isFinite(motion?.dx) || !Number.isFinite(motion?.dy))) {
    return { ok: false, error: 'invalid_motion' };
  }
  const settings = await ensureSettingsInitialized();
  const targetTab = await findTargetReadingTab(settings);
  if (!targetTab?.id) {
    return { ok: false, error: 'no_reading_tab' };
  }

  const result = await sendToReadingTabWithHotInject(targetTab.id, {
    type: MSG_TYPES.EXECUTE_PAGE_ACTION,
    command,
    motion,
    source,
    settings
  });

  if (command !== COMMANDS.PAD_MOVE) await recordCommandHistory(command, source);
  return { ...result, tabId: targetTab.id, url: targetTab.url };
}

async function getTabStatusReport() {
  const settings = await ensureSettingsInitialized();
  const targetTab = await findTargetReadingTab(settings);
  const [focusedTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });

  let activeInfo = {
    id: focusedTab?.id || null,
    title: focusedTab?.title || '',
    url: focusedTab?.url || '',
    origin: '',
    hostname: '',
    isHttp: false,
    isSupported: false,
    isCustom: false
  };

  if (focusedTab?.url) {
    try {
      const u = new URL(focusedTab.url);
      const isHttp = u.protocol === 'http:' || u.protocol === 'https:';
      const isLocalBridge =
        u.hostname === '127.0.0.1' || u.hostname === 'localhost';
      const isSupported = isSupportedReadingUrl(focusedTab.url, settings.customSites);
      const isCustom =
        Array.isArray(settings.customSites) && settings.customSites.includes(u.origin);
      activeInfo = {
        id: focusedTab.id || null,
        title: focusedTab.title || '',
        url: focusedTab.url,
        origin: u.origin,
        hostname: u.hostname,
        isHttp: isHttp && !isLocalBridge,
        isSupported,
        isCustom
      };
    } catch {
      // Non-URL active tab
    }
  }

  if (!targetTab) {
    return {
      found: false,
      isReader: false,
      isWeRead: false,
      title: '',
      url: '',
      activeTab: activeInfo
    };
  }

  let hostname = '';
  try {
    hostname = new URL(targetTab.url).hostname;
  } catch {
    hostname = '';
  }

  return {
    found: true,
    isReader: Boolean(targetTab.url && /\/web\/reader\/|chapter|read/i.test(targetTab.url)),
    isWeRead: hostname === 'weread.qq.com' || hostname.endsWith('.weread.qq.com'),
    hostname,
    title: targetTab.title || '',
    url: targetTab.url || '',
    activeTab: activeInfo
  };
}

chrome.runtime.onInstalled.addListener(async () => {
  const settings = await ensureSettingsInitialized();
  await syncCustomSiteContentScripts(settings.customSites);
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  await ensureOffscreenDocument();
});

chrome.runtime.onStartup.addListener(async () => {
  const settings = await ensureSettingsInitialized();
  await syncCustomSiteContentScripts(settings.customSites);
  await ensureOffscreenDocument();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === MSG_TYPES.DISPATCH_COMMAND) {
    handleDispatchCommand(message.command, message.source, message.motion)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MSG_TYPES.GET_SETTINGS) {
    ensureSettingsInitialized()
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MSG_TYPES.UPDATE_RUNTIME_STATUS) {
    patchRuntimeStatus(message.patch || {})
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MSG_TYPES.SYNC_OFFSCREEN) {
    Promise.all([ensureOffscreenDocument(), ensureSettingsInitialized()])
      .then(([, settings]) =>
        chrome.runtime.sendMessage({ type: MSG_TYPES.OFFSCREEN_PUSH_SETTINGS, settings }).catch(() => {})
      )
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MSG_TYPES.SYNC_CAMERA_WIDGET) {
    ensureSettingsInitialized()
      .then((settings) => findTargetReadingTab(settings))
      .then(async (tab) => {
        if (!tab?.id) return { ok: false, error: 'no_reading_tab' };
        return sendToReadingTabWithHotInject(tab.id, {
          type: MSG_TYPES.SYNC_CAMERA_WIDGET,
          enabled: Boolean(message.enabled)
        });
      })
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MSG_TYPES.GET_TAB_STATUS) {
    getTabStatusReport()
      .then(sendResponse)
      .catch(() => sendResponse({ found: false, activeTab: null }));
    return true;
  }

  if (message.type === MSG_TYPES.REGISTER_CUSTOM_SITE) {
    (async () => {
      const origin = message.origin;
      if (!origin) return { ok: false, error: 'missing_origin' };
      const settings = await ensureSettingsInitialized();
      const hostname = new URL(origin).hostname;
      if (!isBuiltinReadingHost(hostname) && !settings.customSites.includes(origin)) {
        const nextSettings = {
          ...settings,
          customSites: [...settings.customSites, origin]
        };
        await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: nextSettings });
        await syncCustomSiteContentScripts(nextSettings.customSites);
      }
      if (message.tabId) {
        await sendToReadingTabWithHotInject(message.tabId, {
          type: MSG_TYPES.SYNC_CAMERA_WIDGET,
          enabled: Boolean(settings.cameraEnabled)
        });
      }
      return { ok: true };
    })()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MSG_TYPES.REMOVE_CUSTOM_SITE) {
    (async () => {
      const origin = message.origin;
      const settings = await ensureSettingsInitialized();
      const nextSites = (settings.customSites || []).filter((item) => item !== origin);
      const nextSettings = { ...settings, customSites: nextSites };
      await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: nextSettings });
      await syncCustomSiteContentScripts(nextSites);
      return { ok: true };
    })()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MSG_TYPES.OPEN_WEREAD_TAB) {
    chrome.tabs.create({ url: 'https://weread.qq.com/' }).then((tab) => {
      sendResponse({ ok: true, tabId: tab.id });
    });
    return true;
  }

  return false;
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes[STORAGE_KEYS.SETTINGS]?.newValue) return;
  const settings = { ...DEFAULT_SETTINGS, ...changes[STORAGE_KEYS.SETTINGS].newValue };
  ensureOffscreenDocument()
    .then(() =>
      chrome.runtime.sendMessage({ type: MSG_TYPES.OFFSCREEN_PUSH_SETTINGS, settings }).catch(() => {})
    )
    .catch(() => {});
});
