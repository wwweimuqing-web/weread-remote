import {
  COMMANDS,
  DEFAULT_RUNTIME_STATUS,
  DEFAULT_SETTINGS,
  MSG_TYPES,
  STORAGE_KEYS,
  generateRoomId
} from '../shared/protocol.js';
import { renderSVG } from '../vendor/uqr.mjs';

const el = {
  tabBadge: document.getElementById('tabBadge'),
  tabUrlHint: document.getElementById('tabUrlHint'),
  openWereadBtn: document.getElementById('openWereadBtn'),
  enableCurrentSiteBtn: document.getElementById('enableCurrentSiteBtn'),
  removeCustomSiteBtn: document.getElementById('removeCustomSiteBtn'),
  testPrevBtn: document.getElementById('testPrevBtn'),
  testNextBtn: document.getElementById('testNextBtn'),
  lastActionHint: document.getElementById('lastActionHint'),
  lanEnabled: document.getElementById('lanEnabled'),
  remoteModeSelect: document.getElementById('remoteModeSelect'),
  roomIdInput: document.getElementById('roomIdInput'),
  newRoomBtn: document.getElementById('newRoomBtn'),
  refreshQrBtn: document.getElementById('refreshQrBtn'),
  qrBox: document.getElementById('qrBox'),
  lanStatusDot: document.getElementById('lanStatusDot'),
  lanStatusText: document.getElementById('lanStatusText'),
  remotesCountText: document.getElementById('remotesCountText'),
  lanRemoteUrlText: document.getElementById('lanRemoteUrlText'),
  bridgeHelpBox: document.getElementById('bridgeHelpBox'),

  mediaKeysEnabled: document.getElementById('mediaKeysEnabled'),
  headsetModeSelect: document.getElementById('headsetModeSelect'),
  mediaStatusDot: document.getElementById('mediaStatusDot'),
  mediaStatusText: document.getElementById('mediaStatusText'),

  cameraEnabled: document.getElementById('cameraEnabled'),
  camPermBadge: document.getElementById('camPermBadge'),
  grantCamBtn: document.getElementById('grantCamBtn'),
  headTiltEnabled: document.getElementById('headTiltEnabled'),
  fingerSwipeEnabled: document.getElementById('fingerSwipeEnabled'),
  reverseAirScroll: document.getElementById('reverseAirScroll'),
  pinchThoughtEnabled: document.getElementById('pinchThoughtEnabled'),
  laserPointerEnabled: document.getElementById('laserPointerEnabled'),
  fingerSwipeInvertSelect: document.getElementById('fingerSwipeInvertSelect'),
  headTiltRange: document.getElementById('headTiltRange'),
  headTiltVal: document.getElementById('headTiltVal'),
  fingerSwipeRange: document.getElementById('fingerSwipeRange'),
  fingerSwipeVal: document.getElementById('fingerSwipeVal'),
  headCooldownRange: document.getElementById('headCooldownRange'),
  headCooldownVal: document.getElementById('headCooldownVal'),
  cameraAutoSleep: document.getElementById('cameraAutoSleep'),
  cameraEcoMode: document.getElementById('cameraEcoMode'),

  pageModeSelect: document.getElementById('pageModeSelect'),
  hudEnabled: document.getElementById('hudEnabled')
};

let currentSettings = { ...DEFAULT_SETTINGS };
let currentActiveTab = null;

async function loadState() {
  const stored = await chrome.storage.local.get([STORAGE_KEYS.SETTINGS, STORAGE_KEYS.RUNTIME_STATUS]);
  currentSettings = { ...DEFAULT_SETTINGS, ...(stored[STORAGE_KEYS.SETTINGS] || {}) };
  if (!currentSettings.roomId || currentSettings.roomId.length < 8) {
    currentSettings.roomId = generateRoomId(10);
    await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: currentSettings });
  }
  const runtime = { ...DEFAULT_RUNTIME_STATUS, ...(stored[STORAGE_KEYS.RUNTIME_STATUS] || {}) };
  renderSettings(currentSettings);
  renderRuntimeStatus(runtime);
}

async function saveSettingsPatch(patch, options = {}) {
  currentSettings = { ...currentSettings, ...patch };
  await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: currentSettings });
  renderSettings(currentSettings);

  if (options.syncOffscreen) {
    chrome.runtime.sendMessage({ type: MSG_TYPES.SYNC_OFFSCREEN }).catch(() => {});
  }
  if (options.syncCamera) {
    chrome.runtime.sendMessage({
      type: MSG_TYPES.SYNC_CAMERA_WIDGET,
      enabled: Boolean(currentSettings.cameraEnabled)
    }).catch(() => {});
  }
}

function renderSettings(s) {
  el.lanEnabled.checked = Boolean(s.lanEnabled);
  el.remoteModeSelect.value = s.remoteMode || 'cloud';
  el.roomIdInput.value = s.roomId || '';
  el.mediaKeysEnabled.checked = Boolean(s.mediaKeysEnabled);
  el.headsetModeSelect.value = s.headsetMode || 'smart_tap';

  el.cameraEnabled.checked = Boolean(s.cameraEnabled);
  el.camPermBadge.textContent = s.cameraPermissionGranted ? '已授权摄像头' : '未授权摄像头';
  el.camPermBadge.className = `badge ${s.cameraPermissionGranted ? 'badge-ok' : 'badge-muted'}`;

  el.headTiltEnabled.checked = s.headTiltEnabled !== false;
  el.fingerSwipeEnabled.checked = s.fingerSwipeEnabled !== false;
  el.reverseAirScroll.checked = Boolean(s.reverseAirScroll);
  el.pinchThoughtEnabled.checked = s.pinchThoughtEnabled !== false;
  el.laserPointerEnabled.checked = Boolean(s.laserPointerEnabled);
  el.fingerSwipeInvertSelect.value = s.fingerSwipeInvert ? 'invert' : 'normal';

  el.headTiltRange.value = String(s.headTiltTriggerDeg);
  el.headTiltVal.textContent = `${s.headTiltTriggerDeg}°`;
  const swipePct = Math.round((s.fingerSwipeDistance ?? 0.16) * 100);
  el.fingerSwipeRange.value = String(swipePct);
  el.fingerSwipeVal.textContent = `${swipePct}%`;
  el.headCooldownRange.value = String(s.headCooldownMs);
  el.headCooldownVal.textContent = `${s.headCooldownMs}ms`;
  el.cameraAutoSleep.checked = s.cameraAutoSleep !== false;
  el.cameraEcoMode.checked = s.cameraEcoMode !== false;

  el.pageModeSelect.value = s.pageMode || 'auto';
  el.hudEnabled.checked = s.hudEnabled !== false;
}

function renderRuntimeStatus(rt) {
  const isLanMode = (currentSettings.remoteMode || 'cloud') === 'lan';

  if (!currentSettings.lanEnabled) {
    el.lanStatusDot.className = 'dot';
    el.lanStatusText.textContent = '手机遥控已关闭';
  } else if (isLanMode) {
    el.lanStatusDot.className = `dot ${rt.lanConnected ? 'ok' : rt.lanError ? 'err' : ''}`;
    el.lanStatusText.textContent = rt.lanConnected
      ? '本地桥接已连接'
      : rt.lanError || '等待本地桥接服务...';
  } else {
    el.lanStatusDot.className = `dot ${rt.cloudConnected ? 'ok' : rt.cloudError ? 'err' : ''}`;
    el.lanStatusText.textContent = rt.cloudConnected
      ? '云端通道已就绪（扫码即连）'
      : rt.cloudError || '正在连接云端通道...';
  }

  el.remotesCountText.textContent = `已连接手机：${rt.remotesCount || 0} 台`;

  el.mediaStatusDot.className = `dot ${rt.mediaSessionActive ? 'ok' : ''}`;
  el.mediaStatusText.textContent = rt.mediaSessionActive
    ? '媒体键监听运行中（按 1 下下一页 / 连按 2 下上一页）'
    : '未激活（开启后将在后台播放 8 秒静音保活流）';

  if (rt.lastCommand) {
    const timeStr = rt.lastCommandAt ? new Date(rt.lastCommandAt).toLocaleTimeString() : '';
    el.lastActionHint.textContent = `最近指令：${rt.lastCommand} (${rt.lastSource || '手动'}) ${timeStr}`;
  }
}

function renderQrSvgSafe(svgText) {
  el.qrBox.replaceChildren();
  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  const svg = doc.documentElement;
  if (svg && svg.nodeName.toLowerCase() === 'svg') {
    el.qrBox.appendChild(document.importNode(svg, true));
  } else {
    const span = document.createElement('span');
    span.className = 'qr-placeholder';
    span.textContent = '二维码解析失败';
    el.qrBox.appendChild(span);
  }
}

function renderQrPlaceholder(message) {
  el.qrBox.replaceChildren();
  const span = document.createElement('span');
  span.className = 'qr-placeholder';
  span.textContent = message;
  el.qrBox.appendChild(span);
}

async function fetchBridgeQr() {
  if (!currentSettings.lanEnabled) {
    renderQrPlaceholder('已关闭扫码遥控');
    el.lanRemoteUrlText.textContent = '';
    el.bridgeHelpBox.classList.add('hidden');
    return;
  }

  const room = (currentSettings.roomId || '').trim() || generateRoomId(10);
  const mode = currentSettings.remoteMode || 'cloud';

  if (mode !== 'lan') {
    const base = currentSettings.cloudRemoteBaseUrl || 'https://wwweimuqing-web.github.io/weread-remote/';
    const cloudUrl = `${base}?room=${encodeURIComponent(room)}`;
    try {
      const svgText = renderSVG(cloudUrl, {
        pixelSize: 4,
        border: 1,
        whiteColor: 'transparent',
        blackColor: '#e2e8f0'
      });
      renderQrSvgSafe(svgText);
    } catch {
      renderQrPlaceholder('二维码生成失败');
    }
    el.lanRemoteUrlText.textContent = cloudUrl;
    el.bridgeHelpBox.classList.add('hidden');
    return;
  }

  const host = currentSettings.lanBridgeHost || '127.0.0.1:8787';
  try {
    const res = await fetch(`http://${host}/api/status?room=${encodeURIComponent(room)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.qrSvg) {
      renderQrSvgSafe(data.qrSvg);
    }
    el.lanRemoteUrlText.textContent = data.remoteUrl || '';
    el.bridgeHelpBox.classList.add('hidden');
  } catch {
    renderQrPlaceholder('本地桥接未启动');
    el.lanRemoteUrlText.textContent = '';
    el.bridgeHelpBox.classList.remove('hidden');
  }
}

async function refreshTabStatus() {
  try {
    const status = await chrome.runtime.sendMessage({ type: MSG_TYPES.GET_TAB_STATUS });
    currentActiveTab = status?.activeTab || null;

    if (status?.found) {
      el.tabBadge.textContent = status.isWeRead
        ? status.isReader
          ? '微信读书就绪'
          : '微信读书书架'
        : `${status.hostname || '小说站'} 就绪`;
      el.tabBadge.className = 'badge badge-ok';
      el.tabUrlHint.textContent = status.title || status.url;
    } else {
      el.tabBadge.textContent = '未启用页面';
      el.tabBadge.className = 'badge badge-muted';
      el.tabUrlHint.textContent = '支持微信读书/起点/晋江/番茄，或点击下方启用当前网站';
    }

    if (currentActiveTab?.isHttp && !currentActiveTab.isSupported) {
      el.enableCurrentSiteBtn.textContent = `⚡ 在当前网站启用遥控 (${currentActiveTab.hostname})`;
      el.enableCurrentSiteBtn.classList.remove('hidden');
      el.removeCustomSiteBtn.classList.add('hidden');
    } else if (currentActiveTab?.isCustom) {
      el.enableCurrentSiteBtn.classList.add('hidden');
      el.removeCustomSiteBtn.textContent = `取消 ${currentActiveTab.hostname} 的自定义适配`;
      el.removeCustomSiteBtn.classList.remove('hidden');
    } else {
      el.enableCurrentSiteBtn.classList.add('hidden');
      el.removeCustomSiteBtn.classList.add('hidden');
    }
  } catch {
    el.tabBadge.textContent = '状态未知';
    el.tabBadge.className = 'badge badge-muted';
  }
}

function bindEvents() {
  el.openWereadBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: MSG_TYPES.OPEN_WEREAD_TAB });
  });

  el.enableCurrentSiteBtn.addEventListener('click', async () => {
    if (!currentActiveTab?.origin) return;
    const origin = currentActiveTab.origin;
    const tabId = currentActiveTab.id;
    try {
      const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
      if (!granted) return;
      await chrome.runtime.sendMessage({
        type: MSG_TYPES.REGISTER_CUSTOM_SITE,
        origin,
        tabId
      });
      await refreshTabStatus();
    } catch {
      // Ignore permission cancel
    }
  });

  el.removeCustomSiteBtn.addEventListener('click', async () => {
    if (!currentActiveTab?.origin) return;
    await chrome.runtime.sendMessage({
      type: MSG_TYPES.REMOVE_CUSTOM_SITE,
      origin: currentActiveTab.origin
    });
    await refreshTabStatus();
  });

  el.testPrevBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({
      type: MSG_TYPES.DISPATCH_COMMAND,
      command: COMMANDS.PREV_PAGE,
      source: '面板测试'
    });
  });

  el.testNextBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({
      type: MSG_TYPES.DISPATCH_COMMAND,
      command: COMMANDS.NEXT_PAGE,
      source: '面板测试'
    });
  });

  for (const button of document.querySelectorAll('.thought-grid [data-command]')) {
    button.addEventListener('click', () => {
      chrome.runtime.sendMessage({
        type: MSG_TYPES.DISPATCH_COMMAND,
        command: button.dataset.command,
        source: '面板' + button.textContent
      });
    });
  }

  el.lanEnabled.addEventListener('change', async () => {
    await saveSettingsPatch({ lanEnabled: el.lanEnabled.checked }, { syncOffscreen: true });
    fetchBridgeQr();
  });

  el.remoteModeSelect.addEventListener('change', async () => {
    await saveSettingsPatch({ remoteMode: el.remoteModeSelect.value }, { syncOffscreen: true });
    fetchBridgeQr();
  });

  el.newRoomBtn.addEventListener('click', async () => {
    await saveSettingsPatch({ roomId: generateRoomId(10) }, { syncOffscreen: true });
    fetchBridgeQr();
  });

  el.refreshQrBtn.addEventListener('click', async () => {
    const cleanRoom = el.roomIdInput.value.trim() || generateRoomId(10);
    await saveSettingsPatch({ roomId: cleanRoom }, { syncOffscreen: true });
    fetchBridgeQr();
  });

  el.mediaKeysEnabled.addEventListener('change', () => {
    saveSettingsPatch({ mediaKeysEnabled: el.mediaKeysEnabled.checked }, { syncOffscreen: true });
  });

  el.headsetModeSelect.addEventListener('change', () => {
    saveSettingsPatch({ headsetMode: el.headsetModeSelect.value }, { syncOffscreen: true });
  });

  el.grantCamBtn.addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('pages/permissions.html') });
  });

  el.cameraEnabled.addEventListener('change', async () => {
    if (el.cameraEnabled.checked && !currentSettings.cameraPermissionGranted) {
      el.cameraEnabled.checked = false;
      chrome.tabs.create({ url: chrome.runtime.getURL('pages/permissions.html') });
      return;
    }
    await saveSettingsPatch({ cameraEnabled: el.cameraEnabled.checked }, { syncCamera: true });
  });

  el.headTiltEnabled.addEventListener('change', () => {
    saveSettingsPatch({ headTiltEnabled: el.headTiltEnabled.checked });
  });

  el.fingerSwipeEnabled.addEventListener('change', () => {
    saveSettingsPatch({ fingerSwipeEnabled: el.fingerSwipeEnabled.checked });
  });

  el.pinchThoughtEnabled.addEventListener('change', () => {
    saveSettingsPatch({ pinchThoughtEnabled: el.pinchThoughtEnabled.checked });
  });

  el.reverseAirScroll.addEventListener('change', () => {
    saveSettingsPatch({ reverseAirScroll: el.reverseAirScroll.checked });
  });

  el.laserPointerEnabled.addEventListener('change', () => {
    saveSettingsPatch({ laserPointerEnabled: el.laserPointerEnabled.checked });
  });

  el.fingerSwipeInvertSelect.addEventListener('change', () => {
    saveSettingsPatch({ fingerSwipeInvert: el.fingerSwipeInvertSelect.value === 'invert' });
  });

  el.headTiltRange.addEventListener('input', () => {
    el.headTiltVal.textContent = `${el.headTiltRange.value}°`;
  });
  el.headTiltRange.addEventListener('change', () => {
    saveSettingsPatch({ headTiltTriggerDeg: Number(el.headTiltRange.value) });
  });

  el.fingerSwipeRange.addEventListener('input', () => {
    el.fingerSwipeVal.textContent = `${el.fingerSwipeRange.value}%`;
  });
  el.fingerSwipeRange.addEventListener('change', () => {
    saveSettingsPatch({ fingerSwipeDistance: Number(el.fingerSwipeRange.value) / 100 });
  });

  el.headCooldownRange.addEventListener('input', () => {
    el.headCooldownVal.textContent = `${el.headCooldownRange.value}ms`;
  });
  el.headCooldownRange.addEventListener('change', () => {
    const ms = Number(el.headCooldownRange.value);
    saveSettingsPatch({ headCooldownMs: ms, fingerCooldownMs: ms });
  });

  el.cameraAutoSleep.addEventListener('change', () => {
    saveSettingsPatch({ cameraAutoSleep: el.cameraAutoSleep.checked });
  });

  el.cameraEcoMode.addEventListener('change', () => {
    saveSettingsPatch({ cameraEcoMode: el.cameraEcoMode.checked });
  });

  el.pageModeSelect.addEventListener('change', () => {
    saveSettingsPatch({ pageMode: el.pageModeSelect.value });
  });

  el.hudEnabled.addEventListener('change', () => {
    saveSettingsPatch({ hudEnabled: el.hudEnabled.checked });
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (changes[STORAGE_KEYS.SETTINGS]?.newValue) {
      currentSettings = { ...DEFAULT_SETTINGS, ...changes[STORAGE_KEYS.SETTINGS].newValue };
      renderSettings(currentSettings);
    }
    if (changes[STORAGE_KEYS.RUNTIME_STATUS]?.newValue) {
      const prevRt = changes[STORAGE_KEYS.RUNTIME_STATUS].oldValue || DEFAULT_RUNTIME_STATUS;
      const nextRt = { ...DEFAULT_RUNTIME_STATUS, ...changes[STORAGE_KEYS.RUNTIME_STATUS].newValue };
      renderRuntimeStatus(nextRt);
      if (!prevRt.lanConnected && nextRt.lanConnected) {
        fetchBridgeQr();
      }
    }
  });
}

(async function init() {
  bindEvents();
  await loadState();
  await refreshTabStatus();
  await fetchBridgeQr();
  chrome.runtime.sendMessage({ type: MSG_TYPES.SYNC_OFFSCREEN }).catch(() => {});
  setInterval(refreshTabStatus, 4000);
})();
