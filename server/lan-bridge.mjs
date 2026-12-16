import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { WebSocketServer, WebSocket } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const MOBILE_HTML_PATH = path.join(ROOT_DIR, 'docs', 'index.html');

function isPrivateIpv4(ip) {
  if (ip.startsWith('192.168.') || ip.startsWith('10.')) return true;
  const parts = ip.split('.').map(Number);
  return parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31;
}

export function getBestLanIp() {
  const nets = os.networkInterfaces();
  const candidates = [];

  for (const [iface, entries] of Object.entries(nets)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      let score = 0;
      if (isPrivateIpv4(entry.address)) score += 10;
      if (iface === 'en0' || iface === 'en1') score += 5;
      if (entry.address.startsWith('192.168.')) score += 3;
      candidates.push({ address: entry.address, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.address || '127.0.0.1';
}

export async function createBridgeServer(options = {}) {
  const requestedPort = options.port ?? Number(process.env.PORT || 8787);
  const mobileHtml = await fs.readFile(MOBILE_HTML_PATH, 'utf8');
  const rooms = new Map();

  function getRoom(roomId) {
    const id = roomId || 'weread';
    if (!rooms.has(id)) {
      rooms.set(id, { hosts: new Set(), remotes: new Set() });
    }
    return { id, ...rooms.get(id) };
  }

  function buildRemoteUrl(port, roomId) {
    const lanIp = getBestLanIp();
    return {
      lanIp,
      remoteUrl: `http://${lanIp}:${port}/remote?room=${encodeURIComponent(roomId)}`
    };
  }

  function broadcastRoomState(roomId, port) {
    const room = getRoom(roomId);
    const { remoteUrl } = buildRemoteUrl(port, room.id);
    const payload = JSON.stringify({
      type: 'ROOM_STATE',
      roomId: room.id,
      hostConnected: room.hosts.size > 0,
      remotesCount: room.remotes.size,
      remoteUrl
    });

    for (const client of [...room.hosts, ...room.remotes]) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    const addr = server.address();
    const activePort = typeof addr === 'object' && addr ? addr.port : requestedPort;
    const url = new URL(req.url || '/', `http://127.0.0.1:${activePort}`);

    if (url.pathname === '/api/status') {
      const roomId = (url.searchParams.get('room') || 'weread').trim() || 'weread';
      const room = getRoom(roomId);
      const { lanIp, remoteUrl } = buildRemoteUrl(activePort, roomId);
      const qrSvg = await QRCode.toString(remoteUrl, {
        type: 'svg',
        margin: 1,
        color: { dark: '#e2e8f0', light: '#00000000' }
      });

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      });
      res.end(
        JSON.stringify({
          ok: true,
          lanIp,
          port: activePort,
          roomId,
          remoteUrl,
          qrSvg,
          hostConnected: room.hosts.size > 0,
          remotesCount: room.remotes.size
        })
      );
      return;
    }

    if (url.pathname === '/remote' || url.pathname === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(mobileHtml);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const addr = server.address();
    const activePort = typeof addr === 'object' && addr ? addr.port : requestedPort;
    const url = new URL(req.url || '/', `http://127.0.0.1:${activePort}`);
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const role = url.searchParams.get('role') === 'host' ? 'host' : 'remote';
      const roomId = (url.searchParams.get('room') || 'weread').trim() || 'weread';
      const room = getRoom(roomId);

      if (role === 'host') {
        room.hosts.add(ws);
      } else {
        room.remotes.add(ws);
      }

      broadcastRoomState(roomId, activePort);

      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }

        if (msg.type === 'PING') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'PONG', ts: Date.now() }));
          }
          return;
        }

        if (role === 'host' && msg.type === 'REMOTE_RESULT') {
          for (const remote of room.remotes) {
            if (remote.readyState === WebSocket.OPEN && remote.clientId === msg.clientId) {
              remote.send(JSON.stringify(msg));
            }
          }
          return;
        }

        if (role === 'remote' && msg.type === 'COMMAND' && msg.command) {
          ws.clientId = msg.clientId;
          const outbound = JSON.stringify({
            clientId: msg.clientId,
            seq: msg.seq,
            type: 'COMMAND',
            command: msg.command,
            motion: msg.motion,
            source: msg.source || '手机遥控',
            ts: Date.now()
          });
          for (const host of room.hosts) {
            if (host.readyState === WebSocket.OPEN) {
              host.send(outbound);
            }
          }
        }
      });

      ws.on('close', () => {
        room.hosts.delete(ws);
        room.remotes.delete(ws);
        broadcastRoomState(roomId, activePort);
        if (room.hosts.size === 0 && room.remotes.size === 0) {
          rooms.delete(roomId);
        }
      });
    });
  });

  await new Promise((resolve) => {
    server.listen(requestedPort, '0.0.0.0', resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;

  async function close() {
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }

  return {
    server,
    wss,
    port: actualPort,
    lanIp: getBestLanIp(),
    close
  };
}

const isCliEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCliEntry) {
  const bridge = await createBridgeServer();
  const demoUrl = `http://${bridge.lanIp}:${bridge.port}/remote?room=weread`;
  console.log('\n[WeRead Remote] 本地局域网桥接服务已启动');
  console.log(`- 状态接口: http://127.0.0.1:${bridge.port}/api/status`);
  console.log(`- 手机直连: ${demoUrl} (房间号请以 Chrome 侧边栏二维码为准)\n`);
  try {
    const termQr = await QRCode.toString(demoUrl, { type: 'terminal', small: true });
    console.log(termQr);
  } catch {
    // Optional terminal QR
  }
}
