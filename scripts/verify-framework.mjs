import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { HeadPoseStateMachine } from '../extension/shared/head-pose-fsm.js';
import {
  FingerSwipeStateMachine,
  HAND_GESTURES,
  HandActionHoldMachine,
  TwoFingerScrollMachine,
  computeHeadRollDeg,
  detectHandSpecialGesture,
  isPointingFingerGesture
} from '../extension/shared/finger-swipe-fsm.js';
import { HEADSET_MODES, MediaTapRouter } from '../extension/shared/media-tap-router.js';
import {
  MiniMqttClient,
  encodeMqttPublish,
  parseMqttPackets
} from '../extension/shared/mini-mqtt.js';
import { COMMANDS, isSupportedReadingUrl } from '../extension/shared/protocol.js';
import { createBridgeServer } from '../server/lan-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT_DIR, 'extension');

async function collectJsFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'vendor') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectJsFiles(full)));
    } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
      files.push(full);
    }
  }
  return files;
}

async function assertNonEmptyFile(relPath) {
  const full = path.join(EXT_DIR, relPath);
  const stat = await fs.stat(full);
  assert.ok(stat.isFile() && stat.size > 0, `Missing or empty extension file: ${relPath}`);
  return full;
}

async function testManifestAndAssets() {
  const manifestPath = path.join(EXT_DIR, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));

  const pkg = JSON.parse(await fs.readFile(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  assert.equal(manifest.version, pkg.version, 'Plugin and project versions must agree');
  assert.equal(manifest.manifest_version, 3, 'manifest_version must be 3');
  assert.ok(manifest.background?.service_worker, 'background.service_worker is required');
  await assertNonEmptyFile(manifest.background.service_worker);

  if (manifest.side_panel?.default_path) {
    await assertNonEmptyFile(manifest.side_panel.default_path);
  }

  for (const iconPath of Object.values(manifest.icons || {})) {
    await assertNonEmptyFile(iconPath);
  }

  for (const cs of manifest.content_scripts || []) {
    for (const jsFile of cs.js || []) {
      const full = await assertNonEmptyFile(jsFile);
      const src = await fs.readFile(full, 'utf8');
      assert.ok(
        !/^\s*(import|export)\b/m.test(src),
        `Content script ${jsFile} must be a classic script without top-level import/export`
      );
    }
  }

  for (const war of manifest.web_accessible_resources || []) {
    for (const resPath of war.resources || []) {
      if (resPath.includes('*')) continue;
      await assertNonEmptyFile(resPath);
    }
  }

  await assertNonEmptyFile('vendor/uqr.mjs');
  await assertNonEmptyFile('vendor/mediapipe/vision_bundle.mjs');
  await assertNonEmptyFile('vendor/mediapipe/wasm/vision_wasm_internal.wasm');
  const faceModelStat = await fs.stat(await assertNonEmptyFile('vendor/mediapipe/models/face_landmarker.task'));
  const handModelStat = await fs.stat(await assertNonEmptyFile('vendor/mediapipe/models/hand_landmarker.task'));
  assert.ok(faceModelStat.size > 1_000_000, 'face_landmarker.task size looks invalid');
  assert.ok(handModelStat.size > 1_000_000, 'hand_landmarker.task size looks invalid');

  await assertNonEmptyFile('offscreen/offscreen.html');
  const offscreenPath = await assertNonEmptyFile('offscreen/offscreen.js');
  const offscreenSrc = await fs.readFile(offscreenPath, 'utf8');
  assert.ok(
    !/\bchrome\.storage\b/.test(offscreenSrc),
    'offscreen/offscreen.js must NOT access chrome.storage (MV3 Offscreen lacks chrome.storage API)'
  );
  await assertNonEmptyFile('pages/permissions.html');
  await assertNonEmptyFile('pages/permissions.js');

  console.log('PASS [1/9] Manifest & extension assets integrity check');
}

async function testJsSyntax() {
  const files = await collectJsFiles(ROOT_DIR);
  assert.ok(files.length > 0, 'No JS files found to check');
  for (const filePath of files) {
    execFileSync(process.execPath, ['--check', filePath], { stdio: 'pipe' });
  }
  console.log(`PASS [2/9] JS syntax check (${files.length} files clean)`);
}

function testHeadPoseStateMachine() {
  const fsm = new HeadPoseStateMachine({
    triggerDeg: 15,
    resetDeg: 6,
    holdMs: 240,
    cooldownMs: 900
  });

  // 1. Dynamic baseline calibration around 5 deg (e.g., reclined posture)
  let t = 1000;
  fsm.startCalibration(800, t);
  for (let i = 0; i <= 8; i += 1) {
    fsm.feedSample(5, t + i * 100);
  }
  assert.equal(fsm.baselineDeg, 5, 'Baseline should calibrate to 5 deg');

  // 2. Small wobble (< 15 deg delta) must not trigger
  t = 2000;
  assert.equal(fsm.feedSample(15, t).command, null); // delta = 10
  assert.equal(fsm.feedSample(15, t + 400).command, null);

  // 3. Brief tilt >= 15 deg for < 240ms then returning must not trigger
  t = 3000;
  assert.equal(fsm.feedSample(23, t).command, null); // delta = 18
  assert.equal(fsm.feedSample(23, t + 150).command, null);
  assert.equal(fsm.feedSample(5, t + 200).command, null);

  // 4. Sustained right tilt >= 240ms fires NEXT_PAGE once, and stays locked while held
  t = 4000;
  assert.equal(fsm.feedSample(23, t).command, null);
  const firedRight = fsm.feedSample(23, t + 250);
  assert.equal(firedRight.command, COMMANDS.NEXT_PAGE, 'Should fire NEXT_PAGE after holdMs');

  for (let ms = 300; ms <= 2200; ms += 200) {
    assert.equal(
      fsm.feedSample(23, t + ms).command,
      null,
      'Must never re-trigger while still tilted without returning to neutral'
    );
  }

  // 5. Return to neutral before cooldown finishes -> still locked until cooldown passes
  assert.equal(fsm.feedSample(7, t + 500).command, null); // delta = 2 <= 6, but 500-250 < 900ms

  // 6. After returning to neutral AND cooldown elapsed, sustained left tilt fires PREV_PAGE
  t = 6000;
  assert.equal(fsm.feedSample(6, t).command, null); // unlock at neutral after cooldown
  assert.equal(fsm.feedSample(-14, t + 50).command, null); // delta = -19
  const firedLeft = fsm.feedSample(-14, t + 310);
  assert.equal(firedLeft.command, COMMANDS.PREV_PAGE, 'Should fire PREV_PAGE after return & cooldown');

  console.log('PASS [3/9] HeadPoseStateMachine hysteresis unit tests');
}

function waitForSocketOpen(ws) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket open timeout')), 2000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function testLanBridgeEndToEnd() {
  const bridge = await createBridgeServer({ port: 0 });
  const baseUrl = `http://127.0.0.1:${bridge.port}`;
  let hostWs;
  let remoteWs;

  try {
    const statusRes = await fetch(`${baseUrl}/api/status?room=test01`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.ok, true);
    assert.ok(statusJson.remoteUrl.includes('/remote?room=test01'), 'remoteUrl mismatch');
    assert.ok(statusJson.qrSvg.includes('<svg'), 'qrSvg must contain <svg');

    const remotePageRes = await fetch(`${baseUrl}/remote?room=test01`);
    assert.equal(remotePageRes.status, 200);
    const remoteHtml = await remotePageRes.text();
    assert.ok(remoteHtml.includes('data-remote-ready="true"'), 'Mobile remote HTML marker missing');

    new Function(remoteHtml.match(/<script>([\s\S]+?)<\/script>/)[1]);
    const receivedCommands = [];
    const motion = { dx: 0.15, dy: -0.08, first: true };
    let sawRemoteConnected = false;

    hostWs = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws?role=host&room=test01`);
    await waitForSocketOpen(hostWs);

    const completionPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for WS commands')), 1500);
      hostWs.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'ROOM_STATE' && msg.remotesCount >= 1) {
          sawRemoteConnected = true;
        }
        if (msg.type === 'COMMAND') {
          receivedCommands.push(msg.command);
          if (msg.command === COMMANDS.PAD_MOVE) assert.deepEqual(msg.motion, motion);
          if (receivedCommands.length === 3 && sawRemoteConnected) {
            clearTimeout(timer);
            resolve();
          }
        }
      });
    });

    remoteWs = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws?role=remote&room=test01`);
    await waitForSocketOpen(remoteWs);

    remoteWs.send(JSON.stringify({ type: 'COMMAND', command: COMMANDS.NEXT_PAGE, source: '测试手机' }));
    remoteWs.send(JSON.stringify({ type: 'COMMAND', command: COMMANDS.PREV_PAGE, source: '测试手机' }));

    remoteWs.send(JSON.stringify({ type: 'COMMAND', command: COMMANDS.PAD_MOVE, motion, clientId: 'phone', seq: 3 }));
    await completionPromise;
    assert.deepEqual(receivedCommands, [COMMANDS.NEXT_PAGE, COMMANDS.PREV_PAGE, COMMANDS.PAD_MOVE]);
    assert.equal(sawRemoteConnected, true);
    const reply = { type: 'REMOTE_RESULT', clientId: 'phone', seq: 3, reviewsOpen: true };
    const ack = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No phone feedback')), 1500);
      remoteWs.on('message', raw => {
        const data = JSON.parse(String(raw));
        if (data.type === 'REMOTE_RESULT') {
          clearTimeout(timer);
          resolve(data);
        }
      });
    });
    hostWs.send(JSON.stringify(reply));
    assert.deepEqual(await ack, reply);

    console.log('PASS [4/9] LAN Bridge HTTP + WebSocket end-to-end tests');
  } finally {
    hostWs?.close();
    remoteWs?.close();
    await bridge.close();
  }
}

function testMediaTapRouter() {
  const fired = [];
  let timerSeq = 1;
  const timers = new Map();

  const router = new MediaTapRouter({
    mode: HEADSET_MODES.SMART_TAP,
    bounceMs: 80,
    doubleTapMs: 450,
    onCommand: (command, source) => fired.push({ command, source }),
    setTimer: (fn) => {
      const id = timerSeq++;
      timers.set(id, fn);
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    }
  });

  // 1. Single tap + <80ms OS bounce ignored -> firing timer yields NEXT_PAGE
  router.handleAction('pause', 1000);
  const bounce = router.handleAction('play', 1030);
  assert.equal(bounce.ignored, true, 'Rapid <80ms OS bounce should be ignored');
  assert.equal(timers.size, 1);
  [...timers.values()][0]();
  timers.clear();
  assert.deepEqual(fired.map((x) => x.command), [COMMANDS.NEXT_PAGE]);

  // 2. Double tap at 200ms cancels pending single tap and fires PREV_PAGE immediately
  fired.length = 0;
  router.handleAction('pause', 2000);
  assert.equal(timers.size, 1);
  router.handleAction('pause', 2200);
  assert.equal(timers.size, 0, 'Pending single-tap timer must be cancelled on double tap');
  assert.deepEqual(fired.map((x) => x.command), [COMMANDS.PREV_PAGE]);

  // 3. split_pause_next: pause => NEXT_PAGE immediately, nexttrack => PREV_PAGE immediately
  fired.length = 0;
  router.setMode(HEADSET_MODES.SPLIT_PAUSE_NEXT);
  router.handleAction('pause', 3000);
  router.handleAction('nexttrack', 3200);
  assert.deepEqual(fired.map((x) => x.command), [COMMANDS.NEXT_PAGE, COMMANDS.PREV_PAGE]);

  console.log('PASS [5/9] MediaTapRouter smart single/double-tap & split mode unit tests');
}

function makeSyntheticHand(tipMirroredX, tipY, { pointing = true } = {}) {
  const lms = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.7, z: 0 }));
  const rawX = 1 - tipMirroredX;
  lms[0] = { x: rawX, y: tipY + 0.25, z: 0 }; // wrist
  lms[5] = { x: rawX, y: tipY + 0.14, z: 0 }; // index MCP
  lms[6] = { x: rawX, y: tipY + 0.08, z: 0 }; // index PIP
  lms[8] = pointing
    ? { x: rawX, y: tipY, z: 0 } // extended index tip
    : { x: rawX, y: tipY + 0.18, z: 0 }; // curled fist
  lms[16] = { x: rawX + 0.03, y: tipY + 0.17, z: 0 }; // ring curled
  lms[20] = { x: rawX + 0.05, y: tipY + 0.18, z: 0 }; // pinky curled
  return lms;
}

function testFingerSwipeAndHeadGeometry() {
  // 1. Head roll geometry: right tilt > 0, left tilt < 0, order-invariant
  const faceRightTilt = [];
  faceRightTilt[33] = { x: 0.4, y: 0.52 };
  faceRightTilt[263] = { x: 0.6, y: 0.46 };
  const rollRight = computeHeadRollDeg(faceRightTilt, 4 / 3);
  assert.ok(rollRight > 10, `Expected positive right-tilt angle, got ${rollRight}`);

  const faceSwapped = [];
  faceSwapped[33] = faceRightTilt[263];
  faceSwapped[263] = faceRightTilt[33];
  assert.equal(computeHeadRollDeg(faceSwapped, 4 / 3), rollRight, 'Eye order must not flip sign');

  const faceLeftTilt = [];
  faceLeftTilt[33] = { x: 0.4, y: 0.46 };
  faceLeftTilt[263] = { x: 0.6, y: 0.52 };
  assert.ok(computeHeadRollDeg(faceLeftTilt, 4 / 3) < -10, 'Expected negative left-tilt angle');

  // 2. Finger pose filter
  assert.equal(isPointingFingerGesture(makeSyntheticHand(0.5, 0.3, { pointing: true })).ok, true);
  assert.equal(isPointingFingerGesture(makeSyntheticHand(0.5, 0.3, { pointing: false })).ok, false);

  // 3. FingerSwipeStateMachine: natural swipe left => NEXT_PAGE, return stroke locked, vertical ignored
  const fsm = new FingerSwipeStateMachine({
    swipeDistance: 0.16,
    cooldownMs: 850,
    invertDirection: false
  });

  // Natural swipe left (mirrored X goes 0.65 -> 0.40 in 180ms)
  assert.equal(fsm.feedHand(makeSyntheticHand(0.65, 0.4), 1000).command, null);
  assert.equal(fsm.feedHand(makeSyntheticHand(0.53, 0.4), 1090).command, null);
  const swipeLeftRes = fsm.feedHand(makeSyntheticHand(0.40, 0.4), 1180);
  assert.equal(swipeLeftRes.command, COMMANDS.NEXT_PAGE, 'Natural left swipe must trigger NEXT_PAGE');

  // Return stroke right within cooldown (300ms later) MUST NOT trigger PREV_PAGE
  assert.equal(fsm.feedHand(makeSyntheticHand(0.45, 0.4), 1300).command, null);
  assert.equal(fsm.feedHand(makeSyntheticHand(0.68, 0.4), 1480).command, null);

  // After cooldown, vertical lift MUST NOT trigger
  assert.equal(fsm.feedHand(makeSyntheticHand(0.5, 0.7), 2500).command, null);
  assert.equal(fsm.feedHand(makeSyntheticHand(0.52, 0.3), 2680).command, null);

  // Invert mode: swipe right => NEXT_PAGE
  fsm.updateConfig({ invertDirection: true });
  assert.equal(fsm.feedHand(makeSyntheticHand(0.35, 0.4), 3200).command, null);
  const swipeRightInvert = fsm.feedHand(makeSyntheticHand(0.60, 0.4), 3380);
  assert.equal(swipeRightInvert.command, COMMANDS.NEXT_PAGE, 'Inverted right swipe must trigger NEXT_PAGE');

  console.log('PASS [6/9] MediaPipe head-roll geometry & FingerSwipeStateMachine unit tests');
}

function testUniversalSiteMatching() {
  assert.equal(isSupportedReadingUrl('https://weread.qq.com/web/reader/abc'), true);
  assert.equal(isSupportedReadingUrl('https://www.qidian.com/chapter/1001/2002/'), true);
  assert.equal(isSupportedReadingUrl('https://www.jjwxc.net/onebook.php?novelid=1'), true);
  assert.equal(isSupportedReadingUrl('https://fanqienovel.com/reader/123'), true);
  assert.equal(isSupportedReadingUrl('https://archiveofourown.org/works/123'), true);

  assert.equal(isSupportedReadingUrl('http://127.0.0.1:8787/remote'), false);
  assert.equal(isSupportedReadingUrl('chrome://extensions/'), false);
  assert.equal(isSupportedReadingUrl('https://www.biquge-demo.com/book/1.html', []), false);
  assert.equal(
    isSupportedReadingUrl('https://www.biquge-demo.com/book/1.html', ['https://www.biquge-demo.com']),
    true
  );

  console.log('PASS [7/9] Builtin & custom reading site URL matching unit tests');
}

async function testMiniMqttProtocol() {
  // 1. Coalesced / split-frame MQTT parser test
  const p1 = encodeMqttPublish('t/a', '{"n":1}');
  const p2 = encodeMqttPublish('t/b', '{"n":2}');
  const combined = new Uint8Array(p1.length + p2.length);
  combined.set(p1, 0);
  combined.set(p2, p1.length);

  const half = parseMqttPackets(combined.subarray(0, p1.length + 3));
  assert.equal(half.packets.length, 1);
  assert.equal(half.packets[0].topic, 't/a');
  const tailCombined = new Uint8Array(half.rest.length + (combined.length - p1.length - 3));
  tailCombined.set(half.rest, 0);
  tailCombined.set(combined.subarray(p1.length + 3), half.rest.length);
  const tail = parseMqttPackets(tailCombined);
  assert.equal(tail.packets.length, 1);
  assert.equal(tail.packets[0].topic, 't/b');

  // 2. End-to-end MiniMqttClient host <-> remote test against minimal WS MQTT broker
  const subscribers = new Map();
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const { port } = wss.address();

  wss.on('connection', (ws) => {
    const clientTopics = new Set();
    ws.on('message', (raw) => {
      const buf = new Uint8Array(raw);
      let off = 0;
      while (off + 2 <= buf.length) {
        const type = buf[off] >> 4;
        let mul = 1;
        let rem = 0;
        let lb = 0;
        while (off + 1 + lb < buf.length) {
          const c = buf[off + 1 + lb];
          rem += (c & 0x7f) * mul;
          lb += 1;
          if ((c & 0x80) === 0) break;
          mul *= 128;
        }
        const total = 1 + lb + rem;
        const body = buf.subarray(off + 1 + lb, off + total);

        if (type === 1) {
          ws.send(Buffer.from([0x20, 0x02, 0x00, 0x00]));
        } else if (type === 8) {
          const pidH = body[0];
          const pidL = body[1];
          const tl = (body[2] << 8) | body[3];
          const topic = Buffer.from(body.subarray(4, 4 + tl)).toString('utf8');
          clientTopics.add(topic);
          if (!subscribers.has(topic)) subscribers.set(topic, new Set());
          subscribers.get(topic).add(ws);
          ws.send(Buffer.from([0x90, 0x03, pidH, pidL, 0x00]));
        } else if (type === 3) {
          const tl = (body[0] << 8) | body[1];
          const topic = Buffer.from(body.subarray(2, 2 + tl)).toString('utf8');
          const msgStr = Buffer.from(body.subarray(2 + tl)).toString('utf8');
          const pkt = encodeMqttPublish(topic, msgStr, false);
          for (const sub of subscribers.get(topic) || []) {
            if (sub.readyState === WebSocket.OPEN) sub.send(pkt);
          }
        } else if (type === 12) {
          ws.send(Buffer.from([0xd0, 0x00]));
        }
        off += total;
      }
    });
    ws.on('close', () => {
      for (const topic of clientTopics) {
        subscribers.get(topic)?.delete(ws);
      }
    });
  });

  const brokerUrl = `ws://127.0.0.1:${port}/mqtt`;
  let hostClient;
  let remoteClient;

  try {
    const received = [];
    const hostReady = new Promise((resolve) => {
      hostClient = new MiniMqttClient({
        brokers: [brokerUrl],
        WebSocketImpl: WebSocket,
        onConnect: () => {
          hostClient.subscribe('weread-remote/v1/testroom99/cmd');
          setTimeout(resolve, 60);
        },
        onMessage: (_topic, data) => {
          if (data?.command) received.push(data.command);
        }
      });
      hostClient.connect();
    });
    await hostReady;

    const remoteDone = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('MiniMqttClient delivery timeout')), 1500);
      remoteClient = new MiniMqttClient({
        brokers: [brokerUrl],
        WebSocketImpl: WebSocket,
        onConnect: () => {
          remoteClient.publish('weread-remote/v1/testroom99/cmd', {
            type: 'COMMAND',
            command: COMMANDS.NEXT_PAGE
          });
          setTimeout(() => {
            if (received.includes(COMMANDS.NEXT_PAGE)) {
              clearTimeout(timer);
              resolve();
            }
          }, 120);
        }
      });
      remoteClient.connect();
    });

    await remoteDone;
    assert.deepEqual(received, [COMMANDS.NEXT_PAGE]);
    console.log('PASS [8/9] MiniMqttClient framing & end-to-end pub/sub unit tests');
  } finally {
    hostClient?.close();
    remoteClient?.close();
    for (const c of wss.clients) c.terminate();
    await new Promise((resolve) => wss.close(resolve));
  }
}

function testHandSpecialGestures() {
  // 1. OK_PINCH: thumb (4) & index (8) pinched, middle (12) & ring (16) extended
  const okLms = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.7, z: 0 }));
  okLms[0] = { x: 0.5, y: 0.8 }; // wrist
  okLms[5] = { x: 0.45, y: 0.65 }; // index MCP
  okLms[6] = { x: 0.44, y: 0.58 };
  okLms[9] = { x: 0.5, y: 0.65 }; // middle MCP (palmScale = 0.15)
  okLms[4] = { x: 0.46, y: 0.54 }; // thumb tip
  okLms[8] = { x: 0.47, y: 0.54 }; // index tip pinched close to thumb
  okLms[10] = { x: 0.5, y: 0.56 };
  okLms[12] = { x: 0.5, y: 0.42 }; // middle extended
  okLms[14] = { x: 0.54, y: 0.57 };
  okLms[16] = { x: 0.55, y: 0.44 }; // ring extended
  okLms[18] = { x: 0.58, y: 0.60 };
  okLms[20] = { x: 0.59, y: 0.66 };

  const detOk = detectHandSpecialGesture(okLms);
  assert.equal(detOk.gesture, HAND_GESTURES.OK_PINCH);
  assert.equal(detOk.pinching, true);
  assert.equal(
    isPointingFingerGesture(okLms).ok,
    false,
    'OK_PINCH must not be mistaken for pointing index swipe'
  );

  // 2. THUMBS_UP: thumb pointing upward, 4 fingers curled
  const thumbLms = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.65, z: 0 }));
  thumbLms[0] = { x: 0.5, y: 0.72 }; // wrist
  thumbLms[9] = { x: 0.42, y: 0.60 }; // middle MCP
  thumbLms[2] = { x: 0.48, y: 0.58 };
  thumbLms[3] = { x: 0.48, y: 0.50 };
  thumbLms[4] = { x: 0.48, y: 0.42 }; // thumb tip high above wrist & IP
  thumbLms[6] = { x: 0.40, y: 0.62 };
  thumbLms[8] = { x: 0.44, y: 0.64 }; // index curled
  thumbLms[10] = { x: 0.40, y: 0.65 };
  thumbLms[12] = { x: 0.44, y: 0.67 }; // middle curled
  thumbLms[14] = { x: 0.41, y: 0.68 };
  thumbLms[16] = { x: 0.45, y: 0.70 }; // ring curled
  thumbLms[18] = { x: 0.42, y: 0.71 };
  thumbLms[20] = { x: 0.46, y: 0.72 }; // pinky curled

  const detThumb = detectHandSpecialGesture(thumbLms);
  assert.equal(detThumb.gesture, HAND_GESTURES.THUMBS_UP);

  // 3. HandActionHoldMachine dwell + release hysteresis
  const hold = new HandActionHoldMachine({ pinchHoldMs: 220, thumbHoldMs: 280, cooldownMs: 900 });
  assert.equal(hold.feed(HAND_GESTURES.OK_PINCH, 1000).command, null);
  assert.equal(hold.feed(HAND_GESTURES.OK_PINCH, 1150).command, null);
  assert.equal(hold.feed(HAND_GESTURES.OK_PINCH, 1230).command, COMMANDS.CYCLE_THOUGHTS);
  assert.equal(hold.feed(HAND_GESTURES.OK_PINCH, 1600).command, null, 'Must lock until released');

  // Release & wait cooldown -> THUMBS_UP fires MARK_UNDERLINE
  assert.equal(hold.feed(HAND_GESTURES.NONE, 2200).command, null);
  assert.equal(hold.feed(HAND_GESTURES.THUMBS_UP, 2300).command, null);
  assert.equal(hold.feed(HAND_GESTURES.THUMBS_UP, 2600).command, COMMANDS.MARK_UNDERLINE);

  const palm = structuredClone(okLms);
  palm[4] = { x: 0.32, y: 0.57 };
  palm[8] = { x: 0.44, y: 0.43 };
  palm[20] = { x: 0.6, y: 0.49 };
  assert.equal(detectHandSpecialGesture(palm).gesture, HAND_GESTURES.OPEN_PALM);
  assert.equal(hold.feed(HAND_GESTURES.OPEN_PALM, 2700).command, null);
  assert.equal(hold.feed(HAND_GESTURES.OPEN_PALM, 3100).command, null);
  assert.equal(hold.feed(HAND_GESTURES.OPEN_PALM, 3200).command, COMMANDS.CLOSE_THOUGHTS);
  assert.equal(hold.feed(HAND_GESTURES.OPEN_PALM, 4500).command, null);
  const v = structuredClone(palm);
  v[16].y = 0.68;
  v[20].y = 0.67;
  const pose = detectHandSpecialGesture(v);
  assert.equal(pose.gesture, HAND_GESTURES.TWO_FINGERS);
  assert.equal(isPointingFingerGesture(v).ok, false);
  const scroll = new TwoFingerScrollMachine();
  const stroke = (start, dx, dy, reverse = false) => [0, 1, 2].map(n =>
    scroll.feed({ ...pose, x: pose.x + dx * n, y: pose.y + dy * n }, start + n * 65, reverse)
  ).filter(Boolean);
  assert.deepEqual(stroke(0, 0.12, 0.06), [], 'No horizontal drift');
  assert.deepEqual(stroke(800, 0, 0.01), [], 'No jitter');
  assert.deepEqual(stroke(1500, 0, 0.06), [COMMANDS.SCROLL_THOUGHTS_DOWN]);
  assert.deepEqual(stroke(1700, 0, -0.06), [], 'Block return stroke');
  assert.deepEqual(stroke(2400, 0, -0.06), [COMMANDS.SCROLL_THOUGHTS_UP]);
  assert.deepEqual(stroke(3200, 0, 0.06, true), [COMMANDS.SCROLL_THOUGHTS_UP]);
  assert.equal(scroll.feed(pose, 4100), null);
  assert.equal(scroll.feed({ gesture: HAND_GESTURES.NONE }, 4150), null);
  assert.equal(scroll.feed({ ...pose, y: pose.y - 0.2 }, 4200), null);

  console.log('PASS [9/9] OK-pinch, thumbs-up, palm close and two-finger scrolling');
}

async function main() {
  await testManifestAndAssets();
  await testJsSyntax();
  testHeadPoseStateMachine();
  await testLanBridgeEndToEnd();
  testMediaTapRouter();
  testFingerSwipeAndHeadGeometry();
  testUniversalSiteMatching();
  await testMiniMqttProtocol();
  testHandSpecialGestures();
  console.log('\nAll verification checks PASSED.');
}

main().catch((err) => {
  console.error('\nVerification FAILED:', err);
  process.exit(1);
});
