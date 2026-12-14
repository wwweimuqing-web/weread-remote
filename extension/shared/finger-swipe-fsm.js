import { COMMANDS } from './protocol.js';

function dist2d(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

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
 * Rejects fists, open-hand chin rests, or holding cups.
 */
export function isPointingFingerGesture(handLandmarks) {
  if (!Array.isArray(handLandmarks) || handLandmarks.length < 21) {
    return { ok: false, tipMirroredX: 0, tipY: 0 };
  }

  const wrist = handLandmarks[0];
  const indexMcp = handLandmarks[5];
  const indexPip = handLandmarks[6];
  const indexTip = handLandmarks[8];
  const ringTip = handLandmarks[16];
  const pinkyTip = handLandmarks[20];

  if (!wrist || !indexMcp || !indexPip || !indexTip || !ringTip || !pinkyTip) {
    return { ok: false, tipMirroredX: 0, tipY: 0 };
  }

  const palmScale = dist2d(wrist, indexMcp);
  if (palmScale < 0.055) {
    return { ok: false, tipMirroredX: 0, tipY: 0 };
  }

  const indexTipDist = dist2d(wrist, indexTip);
  const indexPipDist = dist2d(wrist, indexPip);
  const indexExtended = indexTipDist > indexPipDist * 1.14;

  const ringDist = dist2d(wrist, ringTip);
  const pinkyDist = dist2d(wrist, pinkyTip);
  const ringCurled = ringDist < indexTipDist * 0.86;
  const pinkyCurled = pinkyDist < indexTipDist * 0.84;

  const ok = indexExtended && ringCurled && pinkyCurled;
  return {
    ok,
    tipMirroredX: 1 - indexTip.x,
    tipY: indexTip.y
  };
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

      // Ensure trajectory from anchor -> current is roughly monotonic without large reversal.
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
