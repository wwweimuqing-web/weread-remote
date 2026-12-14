import { COMMANDS } from './protocol.js';

export const HEADSET_MODES = Object.freeze({
  SMART_TAP: 'smart_tap',
  SPLIT_PAUSE_NEXT: 'split_pause_next',
  STANDARD: 'standard'
});

/**
 * Routes Bluetooth headset MediaSession events to PREV_PAGE / NEXT_PAGE.
 *
 * - smart_tap: Single tap (pause/play/nexttrack) waits doubleTapMs (450ms) for a second tap;
 *   1 tap => NEXT_PAGE, 2 taps => PREV_PAGE. Native previoustrack => PREV_PAGE immediately.
 * - split_pause_next: pause/play => NEXT_PAGE immediately; nexttrack/previoustrack => PREV_PAGE.
 * - standard: nexttrack/pause/play => NEXT_PAGE; previoustrack => PREV_PAGE.
 */
export class MediaTapRouter {
  constructor(options = {}) {
    this.mode = options.mode || HEADSET_MODES.SMART_TAP;
    this.bounceMs = options.bounceMs ?? 80;
    this.doubleTapMs = options.doubleTapMs ?? 450;
    this.onCommand = typeof options.onCommand === 'function' ? options.onCommand : () => {};
    this.setTimer = options.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer || ((id) => clearTimeout(id));

    this.lastAcceptAt = -Infinity;
    this.pendingTimer = null;
  }

  setMode(mode) {
    if (Object.values(HEADSET_MODES).includes(mode)) {
      if (this.mode !== mode) {
        this.reset();
      }
      this.mode = mode;
    }
  }

  reset() {
    if (this.pendingTimer !== null) {
      this.clearTimer(this.pendingTimer);
      this.pendingTimer = null;
    }
    this.lastAcceptAt = -Infinity;
  }

  handleAction(action, nowMs = Date.now()) {
    if (action !== 'previoustrack' && nowMs - this.lastAcceptAt < this.bounceMs) {
      return { ignored: true, reason: 'bounce' };
    }
    this.lastAcceptAt = nowMs;

    if (action === 'previoustrack') {
      this.reset();
      this.onCommand(COMMANDS.PREV_PAGE, '耳机上一曲');
      return { command: COMMANDS.PREV_PAGE };
    }

    if (this.mode === HEADSET_MODES.SPLIT_PAUSE_NEXT) {
      if (action === 'nexttrack') {
        this.onCommand(COMMANDS.PREV_PAGE, '耳机双击(上一页)');
        return { command: COMMANDS.PREV_PAGE };
      }
      this.onCommand(COMMANDS.NEXT_PAGE, '耳机单击(下一页)');
      return { command: COMMANDS.NEXT_PAGE };
    }

    if (this.mode === HEADSET_MODES.STANDARD) {
      const src = action === 'nexttrack' ? '耳机下一曲' : '耳机单击';
      this.onCommand(COMMANDS.NEXT_PAGE, src);
      return { command: COMMANDS.NEXT_PAGE };
    }

    // HEADSET_MODES.SMART_TAP
    if (this.pendingTimer !== null) {
      this.clearTimer(this.pendingTimer);
      this.pendingTimer = null;
      this.onCommand(COMMANDS.PREV_PAGE, '耳机连按2下');
      return { command: COMMANDS.PREV_PAGE };
    }

    this.pendingTimer = this.setTimer(() => {
      this.pendingTimer = null;
      this.onCommand(COMMANDS.NEXT_PAGE, '耳机按1下');
    }, this.doubleTapMs);

    return { pending: true };
  }
}
