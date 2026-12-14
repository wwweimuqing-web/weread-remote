const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const CLOUD_MQTT_BROKERS = Object.freeze([
  'wss://broker-cn.emqx.io:8084/mqtt',
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt'
]);

function encodeVarLen(len) {
  const bytes = [];
  let value = len;
  do {
    let digit = value % 128;
    value = Math.floor(value / 128);
    if (value > 0) digit |= 0x80;
    bytes.push(digit);
  } while (value > 0);
  return bytes;
}

function encodeUtf8Str(str) {
  const raw = textEncoder.encode(str);
  return [(raw.length >> 8) & 0xff, raw.length & 0xff, ...raw];
}

function concatBytes(parts) {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function encodeMqttConnect(clientId, keepAliveSec = 30) {
  const varHeader = [
    0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, // "MQTT"
    0x04, // Protocol Level 4 (MQTT 3.1.1)
    0x02, // Clean Session
    (keepAliveSec >> 8) & 0xff,
    keepAliveSec & 0xff
  ];
  const payload = encodeUtf8Str(clientId);
  const body = new Uint8Array([...varHeader, ...payload]);
  const header = new Uint8Array([0x10, ...encodeVarLen(body.length)]);
  return concatBytes([header, body]);
}

export function encodeMqttSubscribe(topic, packetId = 1) {
  const body = new Uint8Array([
    (packetId >> 8) & 0xff,
    packetId & 0xff,
    ...encodeUtf8Str(topic),
    0x00 // QoS 0
  ]);
  const header = new Uint8Array([0x82, ...encodeVarLen(body.length)]);
  return concatBytes([header, body]);
}

export function encodeMqttPublish(topic, payloadStr, retain = false) {
  const topicBytes = encodeUtf8Str(topic);
  const payloadBytes = textEncoder.encode(payloadStr);
  const body = new Uint8Array(topicBytes.length + payloadBytes.length);
  body.set(topicBytes, 0);
  body.set(payloadBytes, topicBytes.length);
  const flags = retain ? 0x31 : 0x30;
  const header = new Uint8Array([flags, ...encodeVarLen(body.length)]);
  return concatBytes([header, body]);
}

export function encodeMqttPingReq() {
  return new Uint8Array([0xc0, 0x00]);
}

export function parseMqttPackets(buf) {
  const packets = [];
  let offset = 0;

  while (offset + 2 <= buf.length) {
    const firstByte = buf[offset];
    const type = firstByte >> 4;
    const flags = firstByte & 0x0f;

    let multiplier = 1;
    let remLen = 0;
    let lenBytes = 0;
    let completeHeader = false;

    while (offset + 1 + lenBytes < buf.length) {
      const encoded = buf[offset + 1 + lenBytes];
      remLen += (encoded & 0x7f) * multiplier;
      lenBytes += 1;
      if ((encoded & 0x80) === 0) {
        completeHeader = true;
        break;
      }
      multiplier *= 128;
      if (lenBytes > 4) {
        throw new Error('Malformed MQTT remaining length');
      }
    }

    if (!completeHeader) break;
    const totalLen = 1 + lenBytes + remLen;
    if (offset + totalLen > buf.length) break;

    const payloadStart = offset + 1 + lenBytes;
    const body = buf.subarray(payloadStart, payloadStart + remLen);

    if (type === 2 && body.length >= 2) {
      packets.push({ type: 'CONNACK', returnCode: body[1] });
    } else if (type === 3 && body.length >= 2) {
      const topicLen = (body[0] << 8) | body[1];
      let idx = 2 + topicLen;
      const topic = textDecoder.decode(body.subarray(2, idx));
      const qos = (flags >> 1) & 0x03;
      if (qos > 0) idx += 2;
      const message = textDecoder.decode(body.subarray(idx));
      packets.push({ type: 'PUBLISH', topic, message, retain: Boolean(flags & 0x01) });
    } else if (type === 9) {
      packets.push({ type: 'SUBACK' });
    } else if (type === 13) {
      packets.push({ type: 'PINGRESP' });
    }

    offset += totalLen;
  }

  return { packets, rest: buf.subarray(offset) };
}

/**
 * Lightweight zero-dependency MQTT v3.1.1 over WSS client for browser extensions and Node tests.
 */
export class MiniMqttClient {
  constructor(options = {}) {
    this.brokers = Array.isArray(options.brokers) && options.brokers.length
      ? options.brokers
      : [...CLOUD_MQTT_BROKERS];
    this.clientIdPrefix = options.clientIdPrefix || 'wr_';
    this.keepAliveSec = options.keepAliveSec ?? 30;
    this.WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket;
    this.onConnect = options.onConnect || (() => {});
    this.onDisconnect = options.onDisconnect || (() => {});
    this.onMessage = options.onMessage || (() => {});

    this.ws = null;
    this.connected = false;
    this.closedByUser = false;
    this.brokerIndex = 0;
    this.retryMs = 1500;
    this.packetId = 1;
    this.rxBuf = new Uint8Array(0);
    this.subscriptions = new Set();
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.connectTimer = null;
  }

  connect() {
    this.closedByUser = false;
    this._openNext();
  }

  _openNext() {
    if (this.closedByUser) return;
    this._clearTimers();
    this.connected = false;
    this.rxBuf = new Uint8Array(0);

    const brokerUrl = this.brokers[this.brokerIndex % this.brokers.length];
    let socket;
    try {
      socket = new this.WebSocketImpl(brokerUrl, 'mqtt');
      if ('binaryType' in socket) {
        socket.binaryType = 'arraybuffer';
      }
    } catch (err) {
      this.brokerIndex = (this.brokerIndex + 1) % this.brokers.length;
      this.onDisconnect({ error: err.message });
      this._scheduleReconnect();
      return;
    }

    this.ws = socket;
    const clientId = `${this.clientIdPrefix}${Math.random().toString(36).slice(2, 10)}`;

    this.connectTimer = setTimeout(() => {
      if (this.ws === socket && !this.connected) {
        try {
          socket.close();
        } catch {
          // Ignore timeout close
        }
      }
    }, 5000);

    const onOpen = () => {
      if (this.ws !== socket) return;
      socket.send(encodeMqttConnect(clientId, this.keepAliveSec));
    };

    const onMessage = async (event) => {
      if (this.ws !== socket) return;
      let chunk;
      if (event.data instanceof ArrayBuffer) {
        chunk = new Uint8Array(event.data);
      } else if (ArrayBuffer.isView(event.data)) {
        chunk = new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength);
      } else if (typeof Blob !== 'undefined' && event.data instanceof Blob) {
        chunk = new Uint8Array(await event.data.arrayBuffer());
      } else {
        return;
      }

      this.rxBuf = concatBytes([this.rxBuf, chunk]);
      const { packets, rest } = parseMqttPackets(this.rxBuf);
      this.rxBuf = rest;

      for (const pkt of packets) {
        if (pkt.type === 'CONNACK') {
          if (pkt.returnCode !== 0) {
            socket.close();
            return;
          }
          clearTimeout(this.connectTimer);
          this.connectTimer = null;
          this.connected = true;
          this.retryMs = 1500;
          this._startPing(socket);
          for (const topic of this.subscriptions) {
            socket.send(encodeMqttSubscribe(topic, this.packetId++));
          }
          this.onConnect({ brokerUrl });
        } else if (pkt.type === 'PUBLISH') {
          try {
            const parsed = JSON.parse(pkt.message);
            this.onMessage(pkt.topic, parsed);
          } catch {
            // Ignore non-JSON payload
          }
        }
      }
    };

    const onClose = () => {
      if (this.ws !== socket) return;
      this.ws = null;
      const wasConnected = this.connected;
      this.connected = false;
      this._clearTimers();
      if (!wasConnected) {
        this.brokerIndex = (this.brokerIndex + 1) % this.brokers.length;
      }
      this.onDisconnect({ error: '连接已断开' });
      if (!this.closedByUser) {
        this._scheduleReconnect();
      }
    };

    if (typeof socket.addEventListener === 'function') {
      socket.addEventListener('open', onOpen);
      socket.addEventListener('message', onMessage);
      socket.addEventListener('close', onClose);
      socket.addEventListener('error', () => {});
    } else {
      socket.on('open', onOpen);
      socket.on('message', (data) => onMessage({ data }));
      socket.on('close', onClose);
      socket.on('error', () => {});
    }
  }

  _startPing(socket) {
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.ws === socket && this.connected && socket.readyState === 1) {
        socket.send(encodeMqttPingReq());
      }
    }, Math.max(10, this.keepAliveSec - 10) * 1000);
  }

  _clearTimers() {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this.closedByUser || this.reconnectTimer) return;
    const delay = this.retryMs;
    this.retryMs = Math.min(6000, Math.round(this.retryMs * 1.5));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._openNext();
    }, delay);
  }

  subscribe(topic) {
    this.subscriptions.add(topic);
    if (this.ws && this.connected && this.ws.readyState === 1) {
      this.ws.send(encodeMqttSubscribe(topic, this.packetId++));
    }
  }

  publish(topic, payloadObj, { retain = false } = {}) {
    if (!this.ws || !this.connected || this.ws.readyState !== 1) return false;
    this.ws.send(encodeMqttPublish(topic, JSON.stringify(payloadObj), retain));
    return true;
  }

  close() {
    this.closedByUser = true;
    this.connected = false;
    this._clearTimers();
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.close();
      } catch {
        // Ignore
      }
    }
  }
}
