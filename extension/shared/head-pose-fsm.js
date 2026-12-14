import { COMMANDS } from './protocol.js';

export const FSM_STATES = Object.freeze({
  CALIBRATING: 'CALIBRATING',
  IDLE: 'IDLE',
  HOLDING: 'HOLDING',
  LOCKED_WAIT_NEUTRAL: 'LOCKED_WAIT_NEUTRAL'
});

/**
 * Hysteresis state machine for head-tilt page turning.
 *
 * Design rules:
 * 1. Dynamic baseline calibration lets users sit or recline naturally.
 * 2. Both angle threshold (triggerDeg) and dwell duration (holdMs) must pass.
 * 3. After firing once, the head must return inside resetDeg AND wait cooldownMs
 *    before the next trigger is permitted (prevents continuous page flipping).
 */
export class HeadPoseStateMachine {
  constructor(options = {}) {
    this.triggerDeg = options.triggerDeg ?? 15;
    this.resetDeg = options.resetDeg ?? 6;
    this.holdMs = options.holdMs ?? 240;
    this.cooldownMs = options.cooldownMs ?? 900;

    this.baselineDeg = 0;
    this.state = FSM_STATES.IDLE;
    this.holdStartMs = 0;
    this.holdDirection = 0;
    this.lastTriggerMs = -Infinity;

    this._calibEndMs = 0;
    this._calibSamples = [];
  }

  updateConfig(options = {}) {
    if (typeof options.triggerDeg === 'number') this.triggerDeg = options.triggerDeg;
    if (typeof options.resetDeg === 'number') this.resetDeg = options.resetDeg;
    if (typeof options.holdMs === 'number') this.holdMs = options.holdMs;
    if (typeof options.cooldownMs === 'number') this.cooldownMs = options.cooldownMs;
  }

  setBaseline(angleDeg) {
    this.baselineDeg = angleDeg;
    this.state = FSM_STATES.IDLE;
    this.holdDirection = 0;
    this.holdStartMs = 0;
  }

  startCalibration(durationMs = 800, nowMs = Date.now()) {
    this.state = FSM_STATES.CALIBRATING;
    this._calibEndMs = nowMs + durationMs;
    this._calibSamples = [];
    this.holdDirection = 0;
    this.holdStartMs = 0;
  }

  /**
   * Feed a new head-roll angle sample (degrees).
   * Positive delta => tilt right => NEXT_PAGE.
   * Negative delta => tilt left  => PREV_PAGE.
   */
  feedSample(angleDeg, nowMs = Date.now()) {
    if (!Number.isFinite(angleDeg)) {
      return { state: this.state, deltaDeg: 0, command: null, baselineDeg: this.baselineDeg };
    }

    if (this.state === FSM_STATES.CALIBRATING) {
      this._calibSamples.push(angleDeg);
      if (nowMs >= this._calibEndMs) {
        const sum = this._calibSamples.reduce((acc, v) => acc + v, 0);
        this.baselineDeg = sum / Math.max(1, this._calibSamples.length);
        this.state = FSM_STATES.IDLE;
        this._calibSamples = [];
      }
      return {
        state: this.state,
        deltaDeg: angleDeg - this.baselineDeg,
        command: null,
        baselineDeg: this.baselineDeg
      };
    }

    const deltaDeg = angleDeg - this.baselineDeg;
    const absDelta = Math.abs(deltaDeg);
    const direction = deltaDeg > 0 ? 1 : -1;

    if (this.state === FSM_STATES.LOCKED_WAIT_NEUTRAL) {
      if (absDelta <= this.resetDeg && nowMs - this.lastTriggerMs >= this.cooldownMs) {
        this.state = FSM_STATES.IDLE;
      }
      return { state: this.state, deltaDeg, command: null, baselineDeg: this.baselineDeg };
    }

    if (this.state === FSM_STATES.IDLE) {
      if (absDelta >= this.triggerDeg) {
        this.state = FSM_STATES.HOLDING;
        this.holdDirection = direction;
        this.holdStartMs = nowMs;
      }
      return { state: this.state, deltaDeg, command: null, baselineDeg: this.baselineDeg };
    }

    if (this.state === FSM_STATES.HOLDING) {
      if (absDelta < this.triggerDeg || direction !== this.holdDirection) {
        this.state = FSM_STATES.IDLE;
        this.holdDirection = 0;
        this.holdStartMs = 0;
        return { state: this.state, deltaDeg, command: null, baselineDeg: this.baselineDeg };
      }

      if (nowMs - this.holdStartMs >= this.holdMs) {
        const command = this.holdDirection > 0 ? COMMANDS.NEXT_PAGE : COMMANDS.PREV_PAGE;
        this.state = FSM_STATES.LOCKED_WAIT_NEUTRAL;
        this.lastTriggerMs = nowMs;
        this.holdDirection = 0;
        this.holdStartMs = 0;
        return { state: this.state, deltaDeg, command, baselineDeg: this.baselineDeg };
      }
    }

    return { state: this.state, deltaDeg, command: null, baselineDeg: this.baselineDeg };
  }
}
