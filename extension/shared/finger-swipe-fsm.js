import { COMMANDS } from './protocol.js';

function dist2d(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

export const HAND_GESTURES = Object.freeze({
  NONE: 'NONE',
  OK_PINCH: 'OK_PINCH',
  THUMBS_UP: 'THUMBS_UP',
  TWO_FINGERS: 'TWO_FINGERS',
  OPEN_PALM: 'OPEN_PALM'
});

/**
 * Compute head roll angle (degrees) from MediaPipe FaceLandmarker outer eye corners
 * (indices 33 and 263). Sorted by raw x so user physical right-tilt is always positive.
 */
export function computeHeadRollDeg(faceLandmarks, aspectRatio = 4 / 3) {
  if (!Array.isArray(faceLandmarks) || faceLandmarks.length <= 263) {
    return null;
  }
  const pA = faceLandmarks[33];
  const pB = faceLandmarks[263];
  if (!pA || !pB || !Number.isFinite(pA.x) || !Number.isFinite(pA.y) || !Number.isFinite(pB.x) || !Number.isFinite(pB.y)) {
    return null;
  }

  const leftInRaw = pA.x <= pB.x ? pA : pB;
  const rightInRaw = pA.x <= pB.x ? pB : pA;

  const dx = (rightInRaw.x - leftInRaw.x) * aspectRatio;
  const dy = leftInRaw.y - rightInRaw.y;
  if (Math.abs(dx) < 1e-4) return null;

  return Math.atan2(dy, dx) * (180 / Math.PI);
}

/**
 * Filter hand poses to an extended index-finger pointing gesture.
 * Rejects fists, OK-pinches, open-hand chin rests, or holding cups.
 */
export function isPointingFingerGesture(handLandmarks) {
  if (!Array.isArray(handLandmarks) || handLandmarks.length < 21) {
    return { ok: false, tipMirroredX: 0, tipY: 0 };
  }

  const wrist = handLandmarks[0];
  const thumbTip = handLandmarks[4];
  const indexMcp = handLandmarks[5];
  const indexPip = handLandmarks[6];
  const indexTip = handLandmarks[8];
  const ringTip = handLandmarks[16];
  const pinkyTip = handLandmarks[20];

  if (!wrist || !thumbTip || !indexMcp || !indexPip || !indexTip || !ringTip || !pinkyTip) {
    return { ok: false, tipMirroredX: 0, tipY: 0 };
  }

  const palmScale = dist2d(wrist, indexMcp);
  if (palmScale < 0.055) {
    return { ok: false, tipMirroredX: 0, tipY: 0 };
  }

  // Exclude OK/pinch pose so thumb+index pinch never triggers horizontal page swipe
  if (dist2d(thumbTip, indexTip) <= palmScale * 0.40) {
    return { ok: false, tipMirroredX: 0, tipY: 0 };
  }

  const indexTipDist = dist2d(wrist, indexTip);
  const indexPipDist = dist2d(wrist, indexPip);
  const indexExtended = indexTipDist > indexPipDist * 1.14;

  const ringDist = dist2d(wrist, ringTip);
  const pinkyDist = dist2d(wrist, pinkyTip);
  const ringCurled = ringDist < indexTipDist * 0.86;
  const pinkyCurled = pinkyDist < indexTipDist * 0.84;

  const middleExtended = handLandmarks[12] && handLandmarks[10] &&
    dist2d(wrist, handLandmarks[12]) > dist2d(wrist, handLandmarks[10]) * 1.10;
  const ok = indexExtended && !middleExtended && ringCurled && pinkyCurled;
  return {
    ok,
    tipMirroredX: 1 - indexTip.x,
    tipY: indexTip.y
  };
}

/**
 * Detect discrete semantic hand gestures (OK_PINCH, THUMBS_UP, OPEN_PALM)
 * and compute normalized screen cursor coordinates for magnetic laser-pointer mode.
 */
export function detectHandSpecialGesture(handLandmarks) {
  if (!Array.isArray(handLandmarks) || handLandmarks.length < 21) {
    return { gesture: HAND_GESTURES.NONE, pinching: false, cursorX: 0.5, cursorY: 0.5 };
  }

  const wrist = handLandmarks[0];
  const thumbMcp = handLandmarks[2];
  const thumbIp = handLandmarks[3];
  const thumbTip = handLandmarks[4];
  const indexPip = handLandmarks[6];
  const indexTip = handLandmarks[8];
  const middleMcp = handLandmarks[9];
  const middlePip = handLandmarks[10];
  const middleTip = handLandmarks[12];
  const ringPip = handLandmarks[14];
  const ringTip = handLandmarks[16];
  const pinkyPip = handLandmarks[18];
  const pinkyTip = handLandmarks[20];

  const palmScale = dist2d(wrist, middleMcp);
  if (palmScale < 0.055) {
    return { gesture: HAND_GESTURES.NONE, pinching: false, cursorX: 0.5, cursorY: 0.5 };
  }

  const pinchDist = dist2d(thumbTip, indexTip);
  const pinching = pinchDist < palmScale * 0.36;

  // Map comfortable central camera region [0.16..0.84] to full viewport [0..1]
  const rawMidX = 1 - (thumbTip.x + indexTip.x) * 0.5;
  const rawMidY = (thumbTip.y + indexTip.y) * 0.5;
  const cursorX = clamp01((rawMidX - 0.16) / 0.68);
  const cursorY = clamp01((rawMidY - 0.16) / 0.68);

  const middleExtended = dist2d(wrist, middleTip) > dist2d(wrist, middlePip) * 1.12 &&
    dist2d(wrist, middleTip) > palmScale * 1.28;
  const ringExtended = dist2d(wrist, ringTip) > dist2d(wrist, ringPip) * 1.10 &&
    dist2d(wrist, ringTip) > palmScale * 1.18;
  const indexExtended = dist2d(wrist, indexTip) > dist2d(wrist, indexPip) * 1.13;
  const pinkyExtended = dist2d(wrist, pinkyTip) > dist2d(wrist, pinkyPip) * 1.10;

  if (pinching && middleExtended && ringExtended) {
    return { gesture: HAND_GESTURES.OK_PINCH, pinching: true, cursorX, cursorY };
  }

  const fourFingersCurled =
    dist2d(wrist, indexTip) < dist2d(wrist, indexPip) * 1.08 &&
    dist2d(wrist, middleTip) < dist2d(wrist, middlePip) * 1.08 &&
    dist2d(wrist, ringTip) < dist2d(wrist, ringPip) * 1.08 &&
    dist2d(wrist, pinkyTip) < dist2d(wrist, pinkyPip) * 1.08;

  const thumbUpward =
    !pinching &&
    thumbTip.y < thumbIp.y - palmScale * 0.12 &&
    thumbIp.y < thumbMcp.y &&
    dist2d(wrist, thumbTip) > palmScale * 1.02;

  if (thumbUpward && fourFingersCurled) {
    return { gesture: HAND_GESTURES.THUMBS_UP, pinching: false, cursorX, cursorY };
  }

  if (!pinching && indexExtended && middleExtended && !ringExtended && !pinkyExtended &&
      dist2d(wrist, ringTip) < dist2d(wrist, middleTip) * 0.87 &&
      dist2d(wrist, pinkyTip) < dist2d(wrist, middleTip) * 0.87) {
    return {
      gesture: HAND_GESTURES.TWO_FINGERS, pinching: false, cursorX, cursorY,
      x: 1 - (indexTip.x + middleTip.x) / 2, y: (indexTip.y + middleTip.y) / 2
    };
  }

  if (!pinching && indexExtended && middleExtended && ringExtended && pinkyExtended) {
    return { gesture: HAND_GESTURES.OPEN_PALM, pinching: false, cursorX, cursorY };
  }

  return { gesture: HAND_GESTURES.NONE, pinching, cursorX, cursorY };
}

/**
 * Hysteresis dwell-and-release state machine for discrete hand actions:
 * - OK_PINCH  (>=220ms) => CYCLE_THOUGHTS (magnetic focus + open/cycle WeRead thoughts)
 * - THUMBS_UP (>=280ms) => MARK_UNDERLINE ("我也划这句")
 */
export class HandActionHoldMachine {
  constructor(options = {}) {
    this.pinchHoldMs = options.pinchHoldMs ?? 220;
    this.thumbHoldMs = options.thumbHoldMs ?? 280;
    this.palmHoldMs = options.palmHoldMs ?? 500;
    this.cooldownMs = options.cooldownMs ?? 900;

    this.activeGesture = HAND_GESTURES.NONE;
    this.holdStartMs = 0;
    this.lockedUntilRelease = false;
    this.lastTriggerMs = -Infinity;
  }

  reset() {
    this.activeGesture = HAND_GESTURES.NONE;
    this.holdStartMs = 0;
    this.lockedUntilRelease = false;
  }

  feed(gesture, nowMs = Date.now()) {
    const actionable =
      gesture === HAND_GESTURES.OK_PINCH || gesture === HAND_GESTURES.THUMBS_UP ||
      gesture === HAND_GESTURES.OPEN_PALM;

    if (!actionable) {
      this.activeGesture = HAND_GESTURES.NONE;
      this.holdStartMs = 0;
      this.lockedUntilRelease = false;
      return { gesture: HAND_GESTURES.NONE, holding: false, locked: false, command: null };
    }

    if (this.lockedUntilRelease && (gesture === this.activeGesture || gesture !== HAND_GESTURES.OPEN_PALM)) {
      return { gesture, holding: false, locked: true, command: null };
    }

    if (gesture !== HAND_GESTURES.OPEN_PALM && nowMs - this.lastTriggerMs < this.cooldownMs) {
      return { gesture, holding: false, locked: true, command: null };
    }

    if (gesture !== this.activeGesture) {
      this.lockedUntilRelease = false;
      this.activeGesture = gesture;
      this.holdStartMs = nowMs;
      return { gesture, holding: true, locked: false, command: null };
    }

    const [requiredMs, command] = {
      [HAND_GESTURES.OK_PINCH]: [this.pinchHoldMs, COMMANDS.CYCLE_THOUGHTS],
      [HAND_GESTURES.THUMBS_UP]: [this.thumbHoldMs, COMMANDS.MARK_UNDERLINE],
      [HAND_GESTURES.OPEN_PALM]: [this.palmHoldMs, COMMANDS.CLOSE_THOUGHTS]
    }[gesture];

    if (nowMs - this.holdStartMs >= requiredMs) {
      this.lockedUntilRelease = true;
      this.lastTriggerMs = nowMs;
      return { gesture, holding: false, locked: true, command };
    }

    return { gesture, holding: true, locked: false, command: null };
  }
}

// Track the midpoint of two fingertips. Ignore short wobbles, sideways movement,
// dropped frames and the return stroke immediately following a flick.
export class TwoFingerScrollMachine {
  constructor() {
    this.lastTrigger = -Infinity;
    this.reset();
  }

  reset() {
    this.trail = [];
  }

  feed(pose, now, reverse = false) {
    if (pose.gesture !== HAND_GESTURES.TWO_FINGERS || now - this.lastTrigger < 450) {
      this.reset();
      return null;
    }
    const { x, y } = pose;
    if (now - this.trail.at(-1)?.t > 210) this.reset();
    this.trail = this.trail.filter(p => now - p.t <= 480);
    this.trail.push({ x, y, t: now });
    if (this.trail.length < 3) return null;
    const first = this.trail[0];
    const dy = y - first.y;
    if (now - first.t < 85 || Math.abs(dy) < 0.095 ||
        Math.abs(dy) < Math.abs(x - first.x) * 1.45) return null;
    const sign = Math.sign(dy);
    if (this.trail.some((p, i, a) => i && (p.y - a[i - 1].y) * sign < -0.035)) return null;
    this.lastTrigger = now;
    this.reset();
    return (dy > 0) !== reverse ? COMMANDS.SCROLL_THOUGHTS_DOWN : COMMANDS.SCROLL_THOUGHTS_UP;
  }
}

/**
 * Tracks a pointing fingertip trajectory and triggers horizontal swipe page turns
 * while blocking return-stroke false positives and vertical hand movements.
 */
export class FingerSwipeStateMachine {
  constructor(options = {}) {
    this.swipeDistance = options.swipeDistance ?? 0.16;
    this.minSpeed = options.minSpeed ?? 0.45;
    this.horizontalRatio = options.horizontalRatio ?? 1.35;
    this.windowMs = options.windowMs ?? 340;
    this.cooldownMs = options.cooldownMs ?? 850;
    this.invertDirection = Boolean(options.invertDirection);

    this.trail = [];
    this.lastSeenPointingMs = -Infinity;
    this.lastTriggerMs = -Infinity;
  }

  updateConfig(options = {}) {
    if (typeof options.swipeDistance === 'number') this.swipeDistance = options.swipeDistance;
    if (typeof options.minSpeed === 'number') this.minSpeed = options.minSpeed;
    if (typeof options.horizontalRatio === 'number') this.horizontalRatio = options.horizontalRatio;
    if (typeof options.windowMs === 'number') this.windowMs = options.windowMs;
    if (typeof options.cooldownMs === 'number') this.cooldownMs = options.cooldownMs;
    if (typeof options.invertDirection === 'boolean' && options.invertDirection !== this.invertDirection) {
      this.invertDirection = options.invertDirection;
      this.reset();
    }
  }

  reset() {
    this.trail = [];
    this.lastSeenPointingMs = -Infinity;
  }

  feedHand(handLandmarks, nowMs = Date.now()) {
    this.trail = this.trail.filter((pt) => nowMs - pt.t <= this.windowMs);

    const gesture = isPointingFingerGesture(handLandmarks);
    if (!gesture.ok) {
      if (nowMs - this.lastSeenPointingMs > 120) {
        this.trail = [];
      }
      return { pointing: false, locked: false, command: null, trail: [] };
    }

    this.lastSeenPointingMs = nowMs;

    if (nowMs - this.lastTriggerMs < this.cooldownMs) {
      this.trail = [];
      return {
        pointing: true,
        locked: true,
        x: gesture.tipMirroredX,
        y: gesture.tipY,
        command: null,
        trail: []
      };
    }

    const currentPt = { x: gesture.tipMirroredX, y: gesture.tipY, t: nowMs };
    this.trail.push(currentPt);

    for (let i = 0; i < this.trail.length - 1; i += 1) {
      const anchor = this.trail[i];
      const dtSec = (nowMs - anchor.t) / 1000;
      if (dtSec < 0.05) continue;

      const dx = currentPt.x - anchor.x;
      const dy = currentPt.y - anchor.y;
      const absDx = Math.abs(dx);
      const absDy = Math.abs(dy);

      if (absDx < this.swipeDistance) continue;
      if (absDx < absDy * this.horizontalRatio) continue;
      if (absDx / dtSec < this.minSpeed) continue;

      let monotonic = true;
      const sign = dx > 0 ? 1 : -1;
      for (let j = i + 1; j < this.trail.length; j += 1) {
        const stepDx = (this.trail[j].x - this.trail[j - 1].x) * sign;
        if (stepDx < -0.04) {
          monotonic = false;
          break;
        }
      }
      if (!monotonic) continue;

      const movedRight = dx > 0;
      let command;
      if (!this.invertDirection) {
        command = movedRight ? COMMANDS.PREV_PAGE : COMMANDS.NEXT_PAGE;
      } else {
        command = movedRight ? COMMANDS.NEXT_PAGE : COMMANDS.PREV_PAGE;
      }

      this.lastTriggerMs = nowMs;
      this.trail = [];
      return {
        pointing: true,
        locked: true,
        x: currentPt.x,
        y: currentPt.y,
        direction: movedRight ? 'right' : 'left',
        command,
        trail: []
      };
    }

    return {
      pointing: true,
      locked: false,
      x: currentPt.x,
      y: currentPt.y,
      command: null,
      trail: [...this.trail]
    };
  }
}
