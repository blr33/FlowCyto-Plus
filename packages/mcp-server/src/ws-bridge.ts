import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import {
  hasDuplicateOriginHeader,
  isAllowedHost,
  isAllowedOrigin,
} from './security.js';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export type WsBridgeEventType =
  | 'workspace:update'
  | 'gate:propose'
  | 'plot:focus'
  | 'qc:highlight'
  | 'sample:load'
  | 'ping'
  | 'ack'
  | 'error';

export interface WsBridgeMessage {
  type: WsBridgeEventType;
  id?: string;
  timestamp?: string;
  payload?: unknown;
}

export interface CanvasWsBridgeOptions {
  port?: number;
  host?: string;
  maxPayloadBytes?: number;
  onMessage?: (msg: WsBridgeMessage) => void;
}

interface WsClient {
  id: string;
  socket: net.Socket;
  buffer: Buffer;
  closed: boolean;
}

/** Encode a single unmasked server-to-client RFC 6455 WebSocket frame. */
function encodeServerFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/** Encode a masked client-to-server RFC 6455 WebSocket frame. */
function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const maskKey = crypto.randomBytes(4);
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, masked]);
}

function encodeCloseFrame(code: number, reason = ''): Buffer {
  const reasonBuf = Buffer.from(reason, 'utf8');
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return encodeServerFrame(0x8, payload);
}

/**
 * Localhost WebSocket bridge (`127.0.0.1:47831`) connecting FlowCyto CLI (`--sync`),
 * MCP server, and Desktop/Web Studio with strict Origin/Host enforcement and payload limits.
 */
export class CanvasWsBridge {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly maxPayloadBytes: number;
  private readonly onMessage?: (msg: WsBridgeMessage) => void;
  private server: http.Server | null = null;
  private clients = new Set<WsClient>();
  private actualPort = 0;

  constructor(options: CanvasWsBridgeOptions = {}) {
    this.host = options.host ?? '127.0.0.1';
    this.requestedPort = options.port ?? 47831;
    this.maxPayloadBytes = options.maxPayloadBytes ?? 1_048_576; // 1 MiB
    this.onMessage = options.onMessage;
  }

  get port(): number {
    return this.actualPort;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  async start(): Promise<number> {
    if (this.server) return this.actualPort;

    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            bridge: 'flowcyto-ws-bridge',
            port: this.actualPort,
            clients: this.clients.size,
          }),
        );
        return;
      }
      res.writeHead(426, { 'Content-Type': 'text/plain' });
      res.end('Upgrade Required: connect via WebSocket');
    });

    server.on('upgrade', (req, socket: net.Socket, head) => {
      const origin = req.headers.origin;
      const host = req.headers.host;

      if (
        hasDuplicateOriginHeader(req.rawHeaders) ||
        !isAllowedOrigin(origin) ||
        !isAllowedHost(host)
      ) {
        socket.write(
          'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nForbidden Origin or Host',
        );
        socket.destroy();
        return;
      }

      const key = req.headers['sec-websocket-key'];
      const upgrade = (req.headers.upgrade ?? '').toLowerCase();
      if (!key || upgrade !== 'websocket') {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\nBad WebSocket Upgrade');
        socket.destroy();
        return;
      }

      const accept = crypto
        .createHash('sha1')
        .update(key + WS_MAGIC_GUID)
        .digest('base64');

      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          '\r\n',
        ].join('\r\n'),
      );

      const client: WsClient = {
        id: crypto.randomUUID(),
        socket,
        buffer: head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0),
        closed: false,
      };
      this.clients.add(client);

      socket.on('data', (chunk: Buffer) => {
        if (client.closed) return;
        client.buffer = Buffer.concat([client.buffer, chunk]);
        this.drainClientFrames(client);
      });

      const cleanup = () => {
        client.closed = true;
        this.clients.delete(client);
      };
      socket.on('close', cleanup);
      socket.on('error', cleanup);

      if (client.buffer.length > 0) {
        this.drainClientFrames(client);
      }
    });

    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off('error', reject);
        const addr = server.address();
        this.actualPort = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
        resolve();
      });
    });

    return this.actualPort;
  }

  private drainClientFrames(client: WsClient): void {
    while (client.buffer.length >= 2) {
      const b0 = client.buffer[0];
      const b1 = client.buffer[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (client.buffer.length < 4) return;
        payloadLen = client.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (client.buffer.length < 10) return;
        const bigLen = client.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this.closeClient(client, 1009, 'Payload exceeds maximum limit');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxPayloadBytes) {
        this.closeClient(client, 1009, 'Payload exceeds maximum limit');
        return;
      }

      const maskLen = masked ? 4 : 0;
      const totalFrameLen = offset + maskLen + payloadLen;
      if (client.buffer.length < totalFrameLen) {
        // Check if partial buffer already massively exceeds cap
        if (client.buffer.length > this.maxPayloadBytes + 16) {
          this.closeClient(client, 1009, 'Payload exceeds maximum limit');
        }
        return;
      }

      const maskKey = masked ? client.buffer.subarray(offset, offset + 4) : null;
      const payloadStart = offset + maskLen;
      const payload = Buffer.from(client.buffer.subarray(payloadStart, totalFrameLen));
      if (maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }
      client.buffer = client.buffer.subarray(totalFrameLen);

      if (opcode === 0x8) {
        // Close
        this.closeClient(client, 1000, 'Normal closure');
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        if (!client.closed) client.socket.write(encodeServerFrame(0xA, payload));
        continue;
      }
      if (opcode === 0xA) {
        // Pong
        continue;
      }
      if (opcode === 0x1) {
        // Text frame
        const text = payload.toString('utf8');
        this.handleTextMessage(client, text);
      }
    }
  }

  private handleTextMessage(sender: WsClient, text: string): void {
    let msg: WsBridgeMessage;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
        throw new Error('Missing message type');
      }
      msg = parsed as WsBridgeMessage;
    } catch {
      this.sendToClient(sender, {
        type: 'error',
        payload: { message: 'Invalid JSON bridge message' },
      });
      return;
    }

    if (msg.type === 'ping') {
      this.sendToClient(sender, {
        type: 'ack',
        id: msg.id,
        timestamp: new Date().toISOString(),
        payload: { pong: true },
      });
      return;
    }

    const enriched: WsBridgeMessage = {
      ...msg,
      id: msg.id ?? crypto.randomUUID(),
      timestamp: msg.timestamp ?? new Date().toISOString(),
    };

    const notified = this.broadcast(enriched, sender.id);
    this.onMessage?.(enriched);
    this.sendToClient(sender, {
      type: 'ack',
      id: enriched.id,
      timestamp: new Date().toISOString(),
      payload: { accepted: true, clientsNotified: notified },
    });
  }

  private sendToClient(client: WsClient, msg: WsBridgeMessage): void {
    if (client.closed || client.socket.destroyed) return;
    const frame = encodeServerFrame(0x1, Buffer.from(JSON.stringify(msg), 'utf8'));
    client.socket.write(frame);
  }

  private closeClient(client: WsClient, code: number, reason: string): void {
    if (client.closed) return;
    client.closed = true;
    this.clients.delete(client);
    if (!client.socket.destroyed) {
      client.socket.write(encodeCloseFrame(code, reason));
      client.socket.end();
    }
  }

  /** Broadcast a typed bridge event to all connected clients (optionally excluding one sender). */
  broadcast(msg: WsBridgeMessage, excludeClientId?: string): number {
    const enriched: WsBridgeMessage = {
      ...msg,
      id: msg.id ?? crypto.randomUUID(),
      timestamp: msg.timestamp ?? new Date().toISOString(),
    };
    const frame = encodeServerFrame(0x1, Buffer.from(JSON.stringify(enriched), 'utf8'));
    let count = 0;
    for (const c of this.clients) {
      if (excludeClientId && c.id === excludeClientId) continue;
      if (c.closed || c.socket.destroyed) continue;
      c.socket.write(frame);
      count++;
    }
    return count;
  }

  async stop(): Promise<void> {
    for (const c of [...this.clients]) {
      this.closeClient(c, 1001, 'Server shutting down');
    }
    this.clients.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
}

/**
 * Lightweight pure-Node RFC 6455 client helper to push a single event to `ws://127.0.0.1:47831`
 * and wait for the server's `ack` frame (used by CLI `--sync` and external MCP clients).
 */
export async function pushWsBridgeEvent(
  event: WsBridgeMessage,
  options: { host?: string; port?: number; origin?: string; timeoutMs?: number } = {},
): Promise<{ ok: boolean; statusCode?: number; ack?: WsBridgeMessage; error?: string }> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 47831;
  const timeoutMs = options.timeoutMs ?? 2000;

  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    let upgraded = false;
    let rxBuf = Buffer.alloc(0);

    const done = (result: {
      ok: boolean;
      statusCode?: number;
      ack?: WsBridgeMessage;
      error?: string;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };

    const timer = setTimeout(() => done({ ok: false, error: 'WebSocket bridge timeout' }), timeoutMs);

    socket.on('error', (err) => done({ ok: false, error: err.message }));

    socket.on('connect', () => {
      const key = crypto.randomBytes(16).toString('base64');
      const headers = [
        'GET / HTTP/1.1',
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
      ];
      if (options.origin !== undefined) {
        headers.push(`Origin: ${options.origin}`);
      }
      socket.write(headers.join('\r\n') + '\r\n\r\n');
    });

    socket.on('data', (chunk: Buffer) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      if (!upgraded) {
        const headerEnd = rxBuf.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        const headerStr = rxBuf.subarray(0, headerEnd).toString('utf8');
        const statusLine = headerStr.split('\r\n')[0] ?? '';
        const statusMatch = /^HTTP\/1\.1\s+(\d+)/.exec(statusLine);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
        if (statusCode !== 101) {
          done({ ok: false, statusCode, error: statusLine });
          return;
        }
        upgraded = true;
        rxBuf = rxBuf.subarray(headerEnd + 4);
        const payload = Buffer.from(JSON.stringify(event), 'utf8');
        socket.write(encodeClientFrame(0x1, payload));
      }

      if (upgraded && rxBuf.length >= 2) {
        const opcode = rxBuf[0] & 0x0f;
        let len = rxBuf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (rxBuf.length < 4) return;
          len = rxBuf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (rxBuf.length < 10) return;
          len = Number(rxBuf.readBigUInt64BE(2));
          off = 10;
        }
        if (rxBuf.length < off + len) return;
        const body = rxBuf.subarray(off, off + len);
        if (opcode === 0x8) {
          const code = body.length >= 2 ? body.readUInt16BE(0) : 1000;
          done({ ok: false, statusCode: code, error: `Closed with code ${code}` });
          return;
        }
        if (opcode === 0x1) {
          try {
            const ack = JSON.parse(body.toString('utf8')) as WsBridgeMessage;
            done({ ok: true, statusCode: 101, ack });
          } catch {
            done({ ok: true, statusCode: 101 });
          }
        }
      }
    });
  });
}
