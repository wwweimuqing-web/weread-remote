import {
  COMMANDS,
  DEFAULT_SETTINGS,
  MSG_TYPES
} from '../shared/protocol.js';
import { HEADSET_MODES, MediaTapRouter } from '../shared/media-tap-router.js';
import { CLOUD_MQTT_BROKERS, MiniMqttClient } from '../shared/mini-mqtt.js';

/**
 * Synthesize an 8-second, 8kHz 8-bit mono PCM WAV with imperceptible +/-1 LSB dither.
 * Satisfies Chromium's >=5s non-muted active audio requirement for MediaSession focus.
 */
function createSilentLoopBlobUrl(durationSec = 8) {
  const sampleRate = 8000;
  const numSamples = sampleRate * durationSec;
  const buffer = new ArrayBuffer(44 + numSamples);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate, true);
  view.setUint16(32, 1, true); // block align
  view.setUint16(34, 8, true); // 8-bit unsigned
  writeStr(36, 'data');
  view.setUint32(40, numSamples, true);

  for (let i = 0; i < numSamples; i += 1) {
    view.setUint8(44 + i, i % 2 === 0 ? 128 : 129);
  }

  return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
}

function dispatchToWeRead(command, source, motion) {
  return chrome.runtime.sendMessage({
    type: MSG_TYPES.DISPATCH_COMMAND,
    command,
    motion,
    source
  }).catch(() => {});
}

// Send only interaction state back to the remote, never the tab URL or text.
async function handleRemoteCommand(msg, reply) {
  const result = await dispatchToWeRead(msg.command, msg.source || '手机遥控', msg.motion);
  if (!msg.clientId || !result) return;
  if (msg.command === COMMANDS.PAD_MOVE && !msg.motion?.first) return;
  reply({
    type: 'REMOTE_RESULT', clientId: msg.clientId, seq: msg.seq,
    reviewsOpen: Boolean(result.reviewsOpen),
    issue: result.ok ? '' : result.reason || result.skipped || 'unavailable'
  });
}

class MediaSessionKeepAlive {
  constructor(onStatusChange) {
    this.onStatusChange = onStatusChange;
    this.enabled = false;
    this.audio = new Audio();
    this.audio.src = createSilentLoopBlobUrl(8);
    this.audio.loop = true;
    this.audio.volume = 0.02;
    this.active = false;
    this.tapRouter = new MediaTapRouter({
      mode: HEADSET_MODES.SMART_TAP,
      onCommand: (command, source) => dispatchToWeRead(command, source)
    });
  }

  async sync(settings) {
    this.tapRouter.setMode(settings.headsetMode || HEADSET_MODES.SMART_TAP);
    const nextEnabled = Boolean(settings.mediaKeysEnabled);

    if (!nextEnabled) {
      this.enabled = false;
      this.tapRouter.reset();
      this.audio.pause();
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'none';
      }
      this.active = false;
      this.onStatusChange({ mediaSessionActive: false });
      return;
    }

    this.enabled = true;
    this.bindHandlers();

    try {
      await this.audio.play();
      if ('mediaSession' in navigator) {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: '微信读书遥控待命中',
          artist: 'WeRead Remote',
          album: '按 1 下下一页 / 连按 2 下上一页'
        });
        navigator.mediaSession.playbackState = 'playing';
      }
      this.active = true;
      this.onStatusChange({ mediaSessionActive: true });
    } catch {
      this.active = false;
      this.onStatusChange({ mediaSessionActive: false });
    }
  }

  bindHandlers() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;

    ms.setActionHandler('nexttrack', () => {
      if (!this.enabled) return;
      this.tapRouter.handleAction('nexttrack');
    });

    ms.setActionHandler('previoustrack', () => {
      if (!this.enabled) return;
      this.tapRouter.handleAction('previoustrack');
    });

    const handleToggle = (actionName) => {
      if (!this.enabled) return;
      this.tapRouter.handleAction(actionName);
      // Keep audio alive so Chrome does not reclaim Offscreen or drop media focus.
      this.audio.play().catch(() => {});
      ms.playbackState = 'playing';
    };

    ms.setActionHandler('pause', () => handleToggle('pause'));
    ms.setActionHandler('play', () => handleToggle('play'));
  }
}

/** Abstract transport interface so LAN WebSocket and future WebRTC share one contract. */
class TransportAdapter {
  connect() {}
  disconnect() {}
}

class LanWebSocketTransport extends TransportAdapter {
  constructor(onStatusChange) {
    super();
    this.onStatusChange = onStatusChange;
    this.ws = null;
    this.enabled = false;
    this.host = '';
    this.roomId = '';
    this.retryMs = 1500;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
  }

  sync(settings) {
    const nextEnabled = Boolean(settings.lanEnabled);
    const nextHost = (settings.lanBridgeHost || '127.0.0.1:8787').trim();
    const nextRoom = (settings.roomId || 'weread').trim();

    if (
      nextEnabled === this.enabled &&
      nextHost === this.host &&
      nextRoom === this.roomId &&
      this.ws &&
      this.ws.readyState <= WebSocket.OPEN
    ) {
      return;
    }

    this.enabled = nextEnabled;
    this.host = nextHost;
    this.roomId = nextRoom;
    this.disconnect();

    if (this.enabled) {
      this.connect();
    } else {
      this.onStatusChange({ lanConnected: false, remotesCount: 0, lanError: '' });
    }
  }

  connect() {
    if (!this.enabled || !this.host || !this.roomId) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const url = `ws://${this.host}/ws?role=host&room=${encodeURIComponent(this.roomId)}`;
    let socket;
    try {
      socket = new WebSocket(url);
    } catch (err) {
      this.onStatusChange({ lanConnected: false, lanError: err.message });
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;

    socket.addEventListener('open', () => {
      if (this.ws !== socket) return;
      this.retryMs = 1500;
      this.onStatusChange({ lanConnected: true, lanError: '' });
      this.startHeartbeat(socket);
    });

    socket.addEventListener('message', (event) => {
      if (this.ws !== socket) return;
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'COMMAND' && msg.command) {
          handleRemoteCommand(msg, result => {
            if (this.ws === socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(result));
          });
        } else if (msg.type === 'ROOM_STATE') {
          this.onStatusChange({
            lanConnected: true,
            remotesCount: msg.remotesCount ?? 0,
            lanRemoteUrl: msg.remoteUrl || ''
          });
        }
      } catch {
        // Ignore malformed packets
      }
    });

    socket.addEventListener('close', () => {
      if (this.ws !== socket) return;
      this.stopHeartbeat();
      this.onStatusChange({ lanConnected: false, remotesCount: 0 });
      if (this.enabled) this.scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      if (this.ws !== socket) return;
      this.onStatusChange({ lanConnected: false, lanError: '本地桥接未启动或端口不可达' });
    });
  }

  startHeartbeat(socket) {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'PING' }));
      }
    }, 10000);
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  scheduleReconnect() {
    if (!this.enabled || this.reconnectTimer) return;
    const delay = this.retryMs;
    this.retryMs = Math.min(5000, Math.round(this.retryMs * 1.5));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  disconnect() {
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}

class CloudMqttTransport extends TransportAdapter {
  constructor(onStatusChange) {
    super();
    this.onStatusChange = onStatusChange;
    this.client = null;
    this.enabled = false;
    this.roomId = '';
    this.remotes = new Map();
    this.presenceTimer = null;
  }

  sync(settings) {
    const nextEnabled = Boolean(settings.lanEnabled) && (settings.remoteMode || 'cloud') !== 'lan';
    const nextRoom = (settings.roomId || '').trim();

    if (nextEnabled === this.enabled && nextRoom === this.roomId && this.client) {
      return;
    }

    this.enabled = nextEnabled;
    this.roomId = nextRoom;
    this.disconnect();

    if (this.enabled && this.roomId) {
      this.connect();
    } else {
      this.onStatusChange({ cloudConnected: false, cloudBroker: '', cloudError: '' });
    }
  }

  connect() {
    if (!this.enabled || !this.roomId) return;
    const cmdTopic = `weread-remote/v1/${this.roomId}/cmd`;
    const hostTopic = `weread-remote/v1/${this.roomId}/host`;

    this.client = new MiniMqttClient({
      brokers: CLOUD_MQTT_BROKERS,
      clientIdPrefix: 'wr_host_',
      keepAliveSec: 30,
      onConnect: ({ brokerUrl }) => {
        this.client?.subscribe(cmdTopic);
        this.client?.publish(hostTopic, { type: 'HOST_ONLINE', ts: Date.now() }, { retain: true });
        this.onStatusChange({
          cloudConnected: true,
          cloudBroker: brokerUrl,
          cloudError: ''
        });
        this._startPresenceLoop(hostTopic);
      },
      onDisconnect: ({ error }) => {
        this._stopPresenceLoop();
        this.remotes.clear();
        this.onStatusChange({
          cloudConnected: false,
          remotesCount: 0,
          cloudError: error || '云端通道重连中...'
        });
      },
      onMessage: (_topic, msg) => {
        if (!msg || typeof msg !== 'object') return;
        const cid = msg.clientId || 'mobile';
        this.remotes.set(cid, Date.now());
        if (msg.command !== COMMANDS.PAD_MOVE) this._pruneAndEmitCount();

        if (msg.type === 'COMMAND' && msg.command) {
          const client = this.client;
          handleRemoteCommand(msg, result => client?.publish(hostTopic, result));
        }
      }
    });

    this.client.connect();
  }

  _pruneAndEmitCount() {
    const now = Date.now();
    for (const [cid, lastSeen] of this.remotes.entries()) {
      if (now - lastSeen > 65000) {
        this.remotes.delete(cid);
      }
    }
    this.onStatusChange({ remotesCount: this.remotes.size });
  }

  _startPresenceLoop(hostTopic) {
    this._stopPresenceLoop();
    this.presenceTimer = setInterval(() => {
      if (this.client?.connected) {
        this.client.publish(hostTopic, { type: 'HOST_ONLINE', ts: Date.now() }, { retain: true });
        this._pruneAndEmitCount();
      }
    }, 25000);
  }

  _stopPresenceLoop() {
    if (this.presenceTimer) {
      clearInterval(this.presenceTimer);
      this.presenceTimer = null;
    }
  }

  disconnect() {
    this._stopPresenceLoop();
    this.remotes.clear();
    if (this.client) {
      this.client.close();
      this.client = null;
    }
  }
}

/** Reserved adapter slot for future direct peer-to-peer WebRTC DataChannel support. */
export class WebRtcTransportStub extends TransportAdapter {
  connect() {
    throw new Error('WebRtcTransportStub: not yet configured.');
  }
}

function updateRuntimeStatus(patch) {
  chrome.runtime.sendMessage({
    type: MSG_TYPES.UPDATE_RUNTIME_STATUS,
    patch
  }).catch(() => {});
}

const mediaKeepAlive = new MediaSessionKeepAlive(updateRuntimeStatus);
const lanTransport = new LanWebSocketTransport(updateRuntimeStatus);
const cloudTransport = new CloudMqttTransport(updateRuntimeStatus);

async function applySettings(rawSettings) {
  const settings = { ...DEFAULT_SETTINGS, ...(rawSettings || {}) };
  await mediaKeepAlive.sync(settings);

  const remoteActive = Boolean(settings.lanEnabled);
  const isLanMode = (settings.remoteMode || 'cloud') === 'lan';

  if (!remoteActive) {
    cloudTransport.sync({ ...settings, lanEnabled: false });
    lanTransport.sync({ ...settings, lanEnabled: false });
    updateRuntimeStatus({ remotesCount: 0 });
    return;
  }

  if (isLanMode) {
    cloudTransport.sync({ ...settings, lanEnabled: false });
    lanTransport.sync(settings);
  } else {
    lanTransport.sync({ ...settings, lanEnabled: false });
    cloudTransport.sync(settings);
  }
}

async function pullAndSync() {
  try {
    const res = await chrome.runtime.sendMessage({ type: MSG_TYPES.GET_SETTINGS });
    await applySettings(res?.settings || {});
  } catch {
    await applySettings({});
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === MSG_TYPES.OFFSCREEN_PUSH_SETTINGS) {
    applySettings(message.settings).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message?.type === 'OFFSCREEN_RELOAD_CONFIG') {
    pullAndSync().then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});

pullAndSync();
