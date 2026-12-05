/**
 * Orbita 鸿蒙端协议探针用的最小 WebSocket 服务。
 *
 * 目的（就四件事）：
 * 1. 打印每个连接的 Origin / User-Agent —— 决定电脑侧 403 口径要不要改；
 * 2. 回显小帧 —— 验证基本收发；
 * 3. 回 "SIZE:<n>:ok" —— 验证 384KB 单帧能否收；
 * 4. 可选：连上先发一条 host.hello（模拟 Orbita 服务的第一帧）。
 *
 * 用法（在仓库根目录跑，根 node_modules 里有 ws）：
 *   node mobile-harmony/probe-server/server.mjs
 * 手机与电脑同一网段，手机上填 <电脑局域网 IP>:47620。
 */
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PROBE_PORT ?? 47620);
const PATH = '/orbita';
const SEND_HELLO = process.env.PROBE_HELLO === '1';

const wss = new WebSocketServer({
  port: PORT,
  path: PATH,
  perMessageDeflate: false,
  maxPayload: 8 * 1024 * 1024,
});

wss.on('listening', () => {
  console.log(`[probe] listening ws://0.0.0.0:${PORT}${PATH}`);
  console.log('[probe] 手机填 <本机局域网 IP>:' + PORT + '，路径 /orbita');
});

wss.on('connection', (ws, req) => {
  const origin = req.headers.origin;
  const ua = req.headers['user-agent'];
  console.log(`[conn] origin=${origin === undefined ? '<absent>' : JSON.stringify(origin)} ua=${JSON.stringify(ua)}`);

  if (SEND_HELLO) {
    const nonce = Buffer.alloc(32, 7).toString('base64');
    ws.send(JSON.stringify({ v: 1, type: 'host.hello', nonce }));
    console.log('[probe] sent host.hello');
  }

  ws.on('message', (data, isBinary) => {
    const text = data.toString();
    const bytes = Buffer.byteLength(text);
    console.log(`[msg] bytes=${bytes} binary=${isBinary} head=${JSON.stringify(text.slice(0, 80))}`);
    if (text.startsWith('SIZE:')) {
      ws.send(`SIZE:${bytes}:ok`);
      return;
    }
    ws.send(text);
  });

  ws.on('close', (code, reason) => {
    console.log(`[close] code=${code} reason=${reason.toString()}`);
  });

  ws.on('error', (err) => {
    console.log(`[error] ${err.message}`);
  });
});