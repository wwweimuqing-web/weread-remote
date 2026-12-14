import { FSM_STATES, HeadPoseStateMachine } from '../shared/head-pose-fsm.js';
import { FingerSwipeStateMachine, computeHeadRollDeg } from '../shared/finger-swipe-fsm.js';
import { COMMANDS, DEFAULT_SETTINGS, MSG_TYPES, STORAGE_KEYS } from '../shared/protocol.js';
import {
  FaceLandmarker,
  FilesetResolver,
  HandLandmarker
} from '../vendor/mediapipe/vision_bundle.mjs';

const miniDot = document.getElementById('miniDot');
const expandedBox = document.getElementById('expandedBox');
const fsmBadge = document.getElementById('fsmBadge');
const camVideo = document.getElementById('camVideo');
const overlayCanvas = document.getElementById('overlayCanvas');
const camHint = document.getElementById('camHint');
const collapseBtn = document.getElementById('collapseBtn');
const closeBtn = document.getElementById('closeBtn');
const calibrateBtn = document.getElementById('calibrateBtn');
const testPrevBtn = document.getElementById('testPrevBtn');
const testNextBtn = document.getElementById('testNextBtn');

const overlayCtx = overlayCanvas.getContext('2d');
const headFsm = new HeadPoseStateMachine();
const fingerFsm = new FingerSwipeStateMachine();

let currentSettings = { ...DEFAULT_SETTINGS };
let faceLandmarker = null;
let handLandmarker = null;
let modelsReady = false;

let activeStream = null;
let startingStream = false;
let sleepingByVisibility = false;
let boostUntilMs = Date.now() + 4000;

let isCollapsed = false;
let lastInferWallMs = 0;
let lastMediaPipeTs = 0;
let inferTick = 0;
let smoothedRoll = null;
let autoCalibSamples = [];
let autoCalibrated = false;
let flashUntilMs = 0;
let flashLabel = '';

let lastEyePoints = null;
let lastFingerState = { pointing: false, locked: false, trail: [] };

function notifyHost(type, extra = {}) {
  window.parent.postMessage(
    { source: 'weread-remote-camera-widget', type, ...extra },
    '*'
  );
}

function setCollapsed(collapsed) {
  isCollapsed = Boolean(collapsed);
  expandedBox.classList.toggle('collapsed-keepalive', isCollapsed);
  miniDot.classList.toggle('hidden', !isCollapsed);
  notifyHost('SET_COLLAPSED', { collapsed: isCollapsed });
}

function sendPageCommand(command, source) {
  boostUntilMs = Date.now() + 3500;
  flashLabel = command === COMMANDS.NEXT_PAGE ? `下一页 · ${source}` : `上一页 · ${source}`;
  flashUntilMs = Date.now() + 900;
  chrome.runtime.sendMessage({
    type: MSG_TYPES.DISPATCH_COMMAND,
    command,
    source
  }).catch(() => {});
}

function stopCameraStream() {
  if (activeStream) {
    activeStream.getTracks().forEach((track) => track.stop());
    activeStream = null;
  }
  camVideo.srcObject = null;
  overlayCtx.clearRect(0, 0, overlayCanvas.width || 0, overlayCanvas.height || 0);
}

async function startCameraPreview() {
  if (activeStream || startingStream || sleepingByVisibility) return;
  startingStream = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: 320, height: 240, frameRate: { ideal: 20, max: 24 } },
      audio: false
    });
    if (sleepingByVisibility) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    activeStream = stream;
    camVideo.srcObject = stream;
    boostUntilMs = Date.now() + 4000;
    if (modelsReady) {
      camHint.textContent = '歪头 / 伸食指左右滑均可翻页';
    }
  } catch (err) {
    camHint.textContent = `摄像头未就绪: ${err.message || err.name}`;
  } finally {
    startingStream = false;
  }
}

function handleVisibilityUpdate(isHidden) {
  const autoSleep = currentSettings.cameraAutoSleep !== false;
  if (autoSleep && isHidden) {
    if (!sleepingByVisibility) {
      sleepingByVisibility = true;
      stopCameraStream();
      fsmBadge.textContent = '后台休眠省电中';
      camHint.textContent = '切走页面已灭灯休眠，切回自动恢复';
    }
    return;
  }

  if (!isHidden && sleepingByVisibility) {
    sleepingByVisibility = false;
    fsmBadge.textContent = modelsReady ? '正在唤醒...' : '加载视觉模型中...';
    startCameraPreview();
  }
}

function applyConfigFromSettings(rawSettings) {
  const s = { ...DEFAULT_SETTINGS, ...(rawSettings || {}) };
  currentSettings = s;
  headFsm.updateConfig({
    triggerDeg: s.headTiltTriggerDeg,
    resetDeg: s.headTiltResetDeg,
    holdMs: s.headHoldMs,
    cooldownMs: s.headCooldownMs
  });
  fingerFsm.updateConfig({
    swipeDistance: s.fingerSwipeDistance,
    cooldownMs: s.fingerCooldownMs,
    invertDirection: Boolean(s.fingerSwipeInvert)
  });

  if (s.cameraAutoSleep === false && sleepingByVisibility) {
    handleVisibilityUpdate(false);
  }
}

async function syncSettings() {
  try {
    const res = await chrome.runtime.sendMessage({ type: MSG_TYPES.GET_SETTINGS });
    if (res?.settings) {
      applyConfigFromSettings(res.settings);
      return;
    }
  } catch {
    // Fallback below
  }
  if (chrome.storage?.local) {
    const stored = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
    applyConfigFromSettings(stored[STORAGE_KEYS.SETTINGS]);
  }
}

async function createTaskWithFallback(Factory, vision, baseOptions, extraOptions) {
  try {
    return await Factory.createFromOptions(vision, {
      baseOptions: { ...baseOptions, delegate: 'GPU' },
      ...extraOptions
    });
  } catch {
    return await Factory.createFromOptions(vision, {
      baseOptions: { ...baseOptions, delegate: 'CPU' },
      ...extraOptions
    });
  }
}

async function initVisionModels() {
  try {
    camHint.textContent = '加载离线视觉模型中...';
    const wasmRoot = chrome.runtime.getURL('vendor/mediapipe/wasm');
    const vision = await FilesetResolver.forVisionTasks(wasmRoot);

    const [face, hand] = await Promise.all([
      createTaskWithFallback(
        FaceLandmarker,
        vision,
        { modelAssetPath: chrome.runtime.getURL('vendor/mediapipe/models/face_landmarker.task') },
        { runningMode: 'VIDEO', numFaces: 1 }
      ),
      createTaskWithFallback(
        HandLandmarker,
        vision,
        { modelAssetPath: chrome.runtime.getURL('vendor/mediapipe/models/hand_landmarker.task') },
        { runningMode: 'VIDEO', numHands: 1 }
      )
    ]);

    faceLandmarker = face;
    handLandmarker = hand;
    modelsReady = true;
    if (!sleepingByVisibility) {
      fsmBadge.textContent = '视觉就绪';
      camHint.textContent = '歪头 / 伸食指左右滑均可翻页';
    }
  } catch (err) {
    fsmBadge.textContent = '模型加载失败';
    camHint.textContent = `视觉初始化失败: ${err.message || err.name}`;
  }
}

function drawOverlay() {
  if (isCollapsed || sleepingByVisibility) return;
  const w = overlayCanvas.clientWidth || 204;
  const h = overlayCanvas.clientHeight || 120;
  if (overlayCanvas.width !== w || overlayCanvas.height !== h) {
    overlayCanvas.width = w;
    overlayCanvas.height = h;
  }
  overlayCtx.clearRect(0, 0, w, h);

  if (currentSettings.headTiltEnabled && lastEyePoints) {
    overlayCtx.fillStyle = 'rgba(74, 222, 128, 0.85)';
    for (const pt of lastEyePoints) {
      const px = (1 - pt.x) * w;
      const py = pt.y * h;
      overlayCtx.beginPath();
      overlayCtx.arc(px, py, 3, 0, Math.PI * 2);
      overlayCtx.fill();
    }
  }

  if (currentSettings.fingerSwipeEnabled && lastFingerState.pointing) {
    const trail = lastFingerState.trail || [];
    if (trail.length >= 2) {
      overlayCtx.strokeStyle = 'rgba(45, 212, 191, 0.75)';
      overlayCtx.lineWidth = 3;
      overlayCtx.lineCap = 'round';
      overlayCtx.beginPath();
      trail.forEach((pt, idx) => {
        const px = pt.x * w;
        const py = pt.y * h;
        if (idx === 0) overlayCtx.moveTo(px, py);
        else overlayCtx.lineTo(px, py);
      });
      overlayCtx.stroke();
    }

    if (typeof lastFingerState.x === 'number' && typeof lastFingerState.y === 'number') {
      const fx = lastFingerState.x * w;
      const fy = lastFingerState.y * h;
      overlayCtx.fillStyle = lastFingerState.locked ? '#fbbf24' : '#2dd4bf';
      overlayCtx.beginPath();
      overlayCtx.arc(fx, fy, 6, 0, Math.PI * 2);
      overlayCtx.fill();
      overlayCtx.strokeStyle = '#ffffff';
      overlayCtx.lineWidth = 1.5;
      overlayCtx.stroke();
    }
  }
}

function updateBadge(headRes, isEcoIdle) {
  if (sleepingByVisibility) {
    fsmBadge.textContent = '后台休眠省电中';
    return;
  }
  const now = Date.now();
  if (now < flashUntilMs && flashLabel) {
    fsmBadge.textContent = flashLabel;
    return;
  }
  if (!modelsReady) return;

  if (lastFingerState.pointing) {
    fsmBadge.textContent = lastFingerState.locked ? '手指已翻页 · 冷却' : '识别到食指 · 可滑动';
    return;
  }

  if (currentSettings.headTiltEnabled && headRes) {
    const delta = headRes.deltaDeg || 0;
    if (headRes.state === FSM_STATES.CALIBRATING) {
      fsmBadge.textContent = '校准零点中...';
      return;
    }
    if (headRes.state === FSM_STATES.LOCKED_WAIT_NEUTRAL) {
      fsmBadge.textContent = '歪头已触发 · 请回正';
      return;
    }
    if (headRes.state === FSM_STATES.HOLDING) {
      fsmBadge.textContent = `歪头确认中 (${delta.toFixed(0)}°)`;
      return;
    }
    if (isEcoIdle) {
      fsmBadge.textContent = '省电待命 (6fps)';
      return;
    }
    fsmBadge.textContent = `就绪 (${delta.toFixed(0)}°)`;
    return;
  }

  fsmBadge.textContent = isEcoIdle ? '省电待命 (6fps)' : '识别待命中';
}

function inferenceLoop() {
  const wallNow = Date.now();
  const ecoMode = currentSettings.cameraEcoMode !== false;
  const isEcoIdle = ecoMode && wallNow > boostUntilMs;
  const targetIntervalMs = isEcoIdle ? 165 : 50;

  if (!sleepingByVisibility && modelsReady && camVideo.readyState >= 2 && wallNow - lastInferWallMs >= targetIntervalMs) {
    lastInferWallMs = wallNow;
    inferTick += 1;

    let mpTs = Math.floor(performance.now());
    if (mpTs <= lastMediaPipeTs) mpTs = lastMediaPipeTs + 1;
    lastMediaPipeTs = mpTs;

    if (currentSettings.fingerSwipeEnabled && handLandmarker) {
      try {
        const handRes = handLandmarker.detectForVideo(camVideo, mpTs);
        const landmarks = handRes?.landmarks?.[0] || null;
        if (landmarks) {
          boostUntilMs = wallNow + 3500;
        }
        const swipeRes = fingerFsm.feedHand(landmarks, wallNow);
        lastFingerState = swipeRes;
        if (swipeRes.command) {
          const src = swipeRes.direction === 'left' ? '食指左滑' : '食指右滑';
          sendPageCommand(swipeRes.command, src);
        }
      } catch {
        // Keep inference loop resilient
      }
    } else {
      lastFingerState = { pointing: false, locked: false, trail: [] };
    }

    let latestHeadRes = null;
    if (currentSettings.headTiltEnabled && faceLandmarker && (isEcoIdle || inferTick % 2 === 0)) {
      try {
        const faceRes = faceLandmarker.detectForVideo(camVideo, mpTs);
        const faceLms = faceRes?.faceLandmarks?.[0] || null;
        if (faceLms) {
          lastEyePoints = [faceLms[33], faceLms[263]].filter(Boolean);
          const aspect = (camVideo.videoWidth || 320) / (camVideo.videoHeight || 240);
          const rawRoll = computeHeadRollDeg(faceLms, aspect);
          if (typeof rawRoll === 'number') {
            smoothedRoll = smoothedRoll === null ? rawRoll : smoothedRoll * 0.6 + rawRoll * 0.4;

            if (!autoCalibrated) {
              boostUntilMs = wallNow + 3500;
              autoCalibSamples.push(smoothedRoll);
              if (autoCalibSamples.length >= 6) {
                const avg = autoCalibSamples.reduce((a, b) => a + b, 0) / autoCalibSamples.length;
                headFsm.setBaseline(avg);
                autoCalibrated = true;
              }
            } else {
              latestHeadRes = headFsm.feedSample(smoothedRoll, wallNow);
              if (Math.abs(latestHeadRes.deltaDeg || 0) >= headFsm.triggerDeg * 0.55) {
                boostUntilMs = wallNow + 3500;
              }
              if (latestHeadRes.command) {
                const src = latestHeadRes.command === COMMANDS.NEXT_PAGE ? '向右歪头' : '向左歪头';
                sendPageCommand(latestHeadRes.command, src);
              }
            }
          }
        } else {
          lastEyePoints = null;
        }
      } catch {
        // Keep inference loop resilient
      }
    }

    drawOverlay();
    updateBadge(latestHeadRes, isEcoIdle);
  }

  requestAnimationFrame(inferenceLoop);
}

collapseBtn.addEventListener('click', () => setCollapsed(true));
miniDot.addEventListener('click', () => setCollapsed(false));
closeBtn.addEventListener('click', () => {
  stopCameraStream();
  notifyHost('CLOSE_WIDGET');
});

calibrateBtn.addEventListener('click', () => {
  boostUntilMs = Date.now() + 4000;
  autoCalibrated = false;
  autoCalibSamples = [];
  smoothedRoll = null;
  headFsm.startCalibration(700, Date.now());
  fsmBadge.textContent = '校准零点中...';
});

testPrevBtn.addEventListener('click', () => sendPageCommand(COMMANDS.PREV_PAGE, '浮窗测试'));
testNextBtn.addEventListener('click', () => sendPageCommand(COMMANDS.NEXT_PAGE, '浮窗测试'));

document.addEventListener('visibilitychange', () => {
  handleVisibilityUpdate(document.hidden);
});

window.addEventListener('message', (event) => {
  const data = event.data;
  if (data?.source === 'weread-remote-host' && data.type === 'HOST_VISIBILITY') {
    handleVisibilityUpdate(Boolean(data.hidden));
  }
});

window.addEventListener('pagehide', stopCameraStream);
window.addEventListener('beforeunload', stopCameraStream);

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName === 'local' && changes[STORAGE_KEYS.SETTINGS]) {
    applyConfigFromSettings(changes[STORAGE_KEYS.SETTINGS].newValue);
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === MSG_TYPES.OFFSCREEN_PUSH_SETTINGS && message.settings) {
    applyConfigFromSettings(message.settings);
  }
});

(async function init() {
  await syncSettings();
  await startCameraPreview();
  await initVisionModels();
  if (document.hidden) {
    handleVisibilityUpdate(true);
  }
  requestAnimationFrame(inferenceLoop);
})();
