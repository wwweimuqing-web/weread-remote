import { FSM_STATES, HeadPoseStateMachine } from '../shared/head-pose-fsm.js';
import {
  FingerSwipeStateMachine,
  TwoFingerScrollMachine,
  HAND_GESTURES,
  HandActionHoldMachine,
  computeHeadRollDeg,
  detectHandSpecialGesture
} from '../shared/finger-swipe-fsm.js';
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
const holdFsm = new HandActionHoldMachine();
const scrollFsm = new TwoFingerScrollMachine();
let handBusyUntil = 0;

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
let lastHoldState = { gesture: HAND_GESTURES.NONE, holding: false, locked: false };
let laserX = 0.5;
let laserY = 0.5;
let laserPinching = false;
let laserActive = false;

function notifyHost(type, extra = {}) {
  window.parent.postMessage(
    { source: 'weread-remote-camera-widget', type, ...extra },
    '*'
  );
}

function hideLaserOnHost() {
  if (laserActive) {
    laserActive = false;
    laserPinching = false;
    notifyHost('LASER_CURSOR', { visible: false });
  }
}

function setCollapsed(collapsed) {
  isCollapsed = Boolean(collapsed);
  expandedBox.classList.toggle('collapsed-keepalive', isCollapsed);
  miniDot.classList.toggle('hidden', !isCollapsed);
  notifyHost('SET_COLLAPSED', { collapsed: isCollapsed });
}

function sendPageCommand(command, source) {
  boostUntilMs = Date.now() + 3500;
  const labelMap = {
    [COMMANDS.NEXT_PAGE]: '下一页',
    [COMMANDS.PREV_PAGE]: '上一页',
    [COMMANDS.CLOSE_THOUGHTS]: '关闭想法',
    [COMMANDS.SCROLL_THOUGHTS_DOWN]: '往下看',
    [COMMANDS.SCROLL_THOUGHTS_UP]: '往回看',
    [COMMANDS.CYCLE_THOUGHTS]: '看想法',
    [COMMANDS.MARK_UNDERLINE]: '我也划这句'
  };
  flashLabel = labelMap[command] || source;
  flashUntilMs = Date.now() + 950;
  chrome.runtime.sendMessage({
    type: MSG_TYPES.DISPATCH_COMMAND,
    command,
    source
  }).then(result => {
    if (result?.reason === 'panel_closed') flashLabel = '想法区未打开';
    else if (result?.action === 'scroll') flashLabel = result.delta > 0 ? '评论向下 ↓' : '评论向上 ↑';
    else if (!result?.ok) flashLabel = '未执行 · 请查看阅读页';
  }).catch(() => {});
}

function resetHands() {
  fingerFsm.reset();
  holdFsm.reset();
  scrollFsm.reset();
  lastHoldState = { gesture: HAND_GESTURES.NONE };
  lastFingerState = { pointing: false, trail: [] };
}

function stopCameraStream() {
  resetHands();
  hideLaserOnHost();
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
      camHint.textContent = currentSettings.laserPointerEnabled
        ? '激光笔已开：移动瞄准 · 捏合点想法'
        : '👌 看想法 · ✌️ 滚评论 · 🖐 关闭';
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
  if (s.laserPointerEnabled !== currentSettings.laserPointerEnabled ||
      s.pinchThoughtEnabled !== currentSettings.pinchThoughtEnabled ||
      s.reverseAirScroll !== currentSettings.reverseAirScroll) resetHands();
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
  holdFsm.cooldownMs = s.headCooldownMs;

  if (!s.laserPointerEnabled) {
    hideLaserOnHost();
  }
  if (modelsReady && !sleepingByVisibility) {
    camHint.textContent = s.laserPointerEnabled
      ? '激光笔已开：移动瞄准 · 捏合点想法'
      : '👌 看想法 · ✌️ 滚评论 · 🖐 关闭';
  }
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
      camHint.textContent = currentSettings.laserPointerEnabled
        ? '激光笔已开：移动瞄准 · 捏合点想法'
        : '👌 看想法 · ✌️ 滚评论 · 🖐 关闭';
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

  if (currentSettings.laserPointerEnabled && laserActive) {
    const lx = laserX * w;
    const ly = laserY * h;
    overlayCtx.fillStyle = laserPinching ? '#10b981' : '#2dd4bf';
    overlayCtx.beginPath();
    overlayCtx.arc(lx, ly, 6, 0, Math.PI * 2);
    overlayCtx.fill();
    return;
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

  if (currentSettings.laserPointerEnabled && laserActive) {
    fsmBadge.textContent = laserPinching ? '🚀 激光捏合点击！' : '🚀 激光笔磁吸瞄准中';
    return;
  }

  if (lastHoldState.gesture === HAND_GESTURES.TWO_FINGERS) {
    fsmBadge.textContent = '双指上下拨动评论';
    return;
  }
  if (lastHoldState.gesture === HAND_GESTURES.OPEN_PALM) {
    fsmBadge.textContent = lastHoldState.locked ? '请松手' : '张掌保持 · 关闭想法';
    return;
  }
  if (lastHoldState.gesture === HAND_GESTURES.OK_PINCH) {
    fsmBadge.textContent = lastHoldState.locked ? '👌 已触发 · 松手重置' : '👌 保持捏合看想法...';
    return;
  }
  if (lastHoldState.gesture === HAND_GESTURES.THUMBS_UP) {
    fsmBadge.textContent = lastHoldState.locked ? '👍 已跟划 · 松手重置' : '👍 保持点赞跟划...';
    return;
  }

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

    const needHand =
      currentSettings.fingerSwipeEnabled ||
      currentSettings.pinchThoughtEnabled !== false ||
      Boolean(currentSettings.laserPointerEnabled);

    if (needHand && handLandmarker) {
      try {
        const handRes = handLandmarker.detectForVideo(camVideo, mpTs);
        const landmarks = handRes?.landmarks?.[0] || null;
        if (landmarks) {
          boostUntilMs = wallNow + 3500;
        }

        if (currentSettings.laserPointerEnabled) {
          lastFingerState = { pointing: false, locked: false, trail: [] };
          lastHoldState = { gesture: HAND_GESTURES.NONE, holding: false, locked: false };
          if (landmarks) {
            const special = detectHandSpecialGesture(landmarks);
            laserX = laserActive ? laserX * 0.60 + special.cursorX * 0.40 : special.cursorX;
            laserY = laserActive ? laserY * 0.60 + special.cursorY * 0.40 : special.cursorY;
            laserPinching = Boolean(special.pinching);
            laserActive = true;
            notifyHost('LASER_CURSOR', {
              visible: true,
              x: laserX,
              y: laserY,
              pinching: laserPinching
            });
          } else {
            hideLaserOnHost();
          }
        } else {
          hideLaserOnHost();
          const special = landmarks
            ? detectHandSpecialGesture(landmarks)
            : { gesture: HAND_GESTURES.NONE, pinching: false };

          if (currentSettings.pinchThoughtEnabled !== false) {
            const holdRes = holdFsm.feed(special.gesture, wallNow);
            const twoFingers = special.gesture === HAND_GESTURES.TWO_FINGERS;
            lastHoldState = twoFingers ? special : holdRes;
            if (special.gesture !== HAND_GESTURES.NONE) handBusyUntil = wallNow + 300;
            const scroll = scrollFsm.feed(special, wallNow, currentSettings.reverseAirScroll);
            if (scroll) {
              sendPageCommand(scroll, '双指拨动');
            } else if (holdRes.command === COMMANDS.CLOSE_THOUGHTS) {
              sendPageCommand(COMMANDS.CLOSE_THOUGHTS, '张掌关闭');
            } else if (holdRes.command === COMMANDS.CYCLE_THOUGHTS) {
              sendPageCommand(COMMANDS.CYCLE_THOUGHTS, '👌 隔空看想法');
            } else if (holdRes.command === COMMANDS.MARK_UNDERLINE) {
              sendPageCommand(COMMANDS.MARK_UNDERLINE, '👍 隔空跟划');
            }
          } else {
            lastHoldState = { gesture: HAND_GESTURES.NONE, holding: false, locked: false };
          }

          if (
            currentSettings.fingerSwipeEnabled &&
            special.gesture === HAND_GESTURES.NONE &&
            wallNow >= handBusyUntil
          ) {
            const swipeRes = fingerFsm.feedHand(landmarks, wallNow);
            lastFingerState = swipeRes;
            if (swipeRes.command) {
              const src = swipeRes.direction === 'left' ? '食指左滑' : '食指右滑';
              sendPageCommand(swipeRes.command, src);
            }
          } else {
            fingerFsm.reset();
            lastFingerState = { pointing: false, locked: false, trail: [] };
          }
        }
      } catch {
        // Keep inference loop resilient
      }
    } else {
      hideLaserOnHost();
      lastFingerState = { pointing: false, locked: false, trail: [] };
      lastHoldState = { gesture: HAND_GESTURES.NONE, holding: false, locked: false };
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
              if (latestHeadRes.command && wallNow >= handBusyUntil && !lastFingerState.pointing) {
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
