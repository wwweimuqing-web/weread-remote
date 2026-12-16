export const COMMANDS = Object.freeze({
  NEXT_PAGE: 'NEXT_PAGE',
  PREV_PAGE: 'PREV_PAGE',
  SCROLL_DOWN: 'SCROLL_DOWN',
  SCROLL_UP: 'SCROLL_UP',
  NEXT_UNDERLINE: 'NEXT_UNDERLINE',
  PREV_UNDERLINE: 'PREV_UNDERLINE',
  TOGGLE_THOUGHTS: 'TOGGLE_THOUGHTS',
  CLOSE_THOUGHTS: 'CLOSE_THOUGHTS',
  PAD_MOVE: 'PAD_MOVE',
  PAD_TAP: 'PAD_TAP',
  PAD_HIDE: 'PAD_HIDE',
  CYCLE_THOUGHTS: 'CYCLE_THOUGHTS',
  SCROLL_THOUGHTS_DOWN: 'SCROLL_THOUGHTS_DOWN',
  SCROLL_THOUGHTS_UP: 'SCROLL_THOUGHTS_UP',
  MARK_UNDERLINE: 'MARK_UNDERLINE',
  PING: 'PING'
});

export const MSG_TYPES = Object.freeze({
  DISPATCH_COMMAND: 'DISPATCH_COMMAND',
  EXECUTE_PAGE_ACTION: 'EXECUTE_PAGE_ACTION',
  SYNC_OFFSCREEN: 'SYNC_OFFSCREEN',
  SYNC_CAMERA_WIDGET: 'SYNC_CAMERA_WIDGET',
  GET_TAB_STATUS: 'GET_TAB_STATUS',
  OPEN_WEREAD_TAB: 'OPEN_WEREAD_TAB',
  GET_SETTINGS: 'GET_SETTINGS',
  UPDATE_RUNTIME_STATUS: 'UPDATE_RUNTIME_STATUS',
  OFFSCREEN_PUSH_SETTINGS: 'OFFSCREEN_PUSH_SETTINGS',
  REGISTER_CUSTOM_SITE: 'REGISTER_CUSTOM_SITE',
  REMOVE_CUSTOM_SITE: 'REMOVE_CUSTOM_SITE'
});

export const STORAGE_KEYS = Object.freeze({
  SETTINGS: 'settings',
  RUNTIME_STATUS: 'runtimeStatus'
});

export const BUILTIN_READING_HOSTS = Object.freeze([
  'weread.qq.com',
  'qidian.com',
  'jjwxc.net',
  'fanqienovel.com',
  'zongheng.com',
  'archiveofourown.org',
  'zhihu.com'
]);

export function isBuiltinReadingHost(hostname) {
  if (!hostname) return false;
  const host = hostname.toLowerCase();
  return BUILTIN_READING_HOSTS.some((base) => host === base || host.endsWith(`.${base}`));
}

export function isSupportedReadingUrl(urlStr, customSites = []) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  if (host === '127.0.0.1' || host === 'localhost') {
    return false;
  }

  if (isBuiltinReadingHost(host)) {
    return true;
  }

  return Array.isArray(customSites) && customSites.includes(parsed.origin);
}

export const DEFAULT_SETTINGS = Object.freeze({
  pageMode: 'auto', // 'auto' | 'horizontal' | 'vertical'
  scrollRatio: 0.82,
  autoNextChapter: true,
  cooldownMs: 350,
  hudEnabled: true,
  customSites: [],

  // Module 1: Mobile Remote (Serverless Cloud MQTT or Local LAN Bridge)
  lanEnabled: true,
  remoteMode: 'cloud', // 'cloud' | 'lan'
  cloudRemoteBaseUrl: 'https://wwweimuqing-web.github.io/weread-remote/',
  lanBridgeHost: '127.0.0.1:8787',
  roomId: '',

  // Module 2: Bluetooth Headset / Media Session
  mediaKeysEnabled: false,
  headsetMode: 'smart_tap',
  pauseKeyAsNext: true,

  // Module 3: Camera Micro-Motion (MediaPipe FaceLandmarker + HandLandmarker)
  cameraEnabled: false,
  cameraPermissionGranted: false,
  cameraAutoSleep: true,
  cameraEcoMode: true,
  headTiltEnabled: true,
  headTiltTriggerDeg: 13,
  headTiltResetDeg: 5,
  headHoldMs: 200,
  headCooldownMs: 900,
  fingerSwipeEnabled: true,
  fingerSwipeInvert: false,
  fingerSwipeDistance: 0.16,
  fingerCooldownMs: 850,
  pinchThoughtEnabled: true,
  reverseAirScroll: false,
  laserPointerEnabled: false
});

export const DEFAULT_RUNTIME_STATUS = Object.freeze({
  lanConnected: false,
  cloudConnected: false,
  cloudBroker: '',
  cloudError: '',
  remotesCount: 0,
  lanRemoteUrl: '',
  lanError: '',
  mediaSessionActive: false,
  lastCommand: '',
  lastSource: '',
  lastCommandAt: 0
});

export function generateRoomId(length = 10) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  let result = '';
  for (let i = 0; i < length; i += 1) {
    result += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return result;
}
