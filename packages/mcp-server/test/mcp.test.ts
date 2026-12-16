import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CanvasWsBridge,
  isAllowedOrigin,
  pushWsBridgeEvent,
  resolveSafeWorkspacePath,
  startHttpMcpServer,
  type RunningHttpMcpServer,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_BIN = path.resolve(__dirname, '../dist/index.js');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Connect a raw RFC 6455 WS client to verify live broadcasts and raw header edge cases. */
function connectRawWs(options: {
  port: number;
  rawHeaders?: string[];
  origin?: string;
}): Promise<{ statusCode: number; socket: net.Socket; messages: unknown[] }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: options.port });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const messages: unknown[] = [];

    socket.on('error', reject);
    socket.on('connect', () => {
      const key = crypto.randomBytes(16).toString('base64');
      const lines = options.rawHeaders ?? [
        'GET / HTTP/1.1',
        `Host: 127.0.0.1:${options.port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        ...(options.origin !== undefined ? [`Origin: ${options.origin}`] : []),
      ];
      socket.write(lines.join('\r\n') + '\r\n\r\n');
    });

    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buf.subarray(0, end).toString('utf8');
        const m = /^HTTP\/1\.1\s+(\d+)/.exec(head.split('\r\n')[0] ?? '');
        const statusCode = m ? Number(m[1]) : 0;
        buf = buf.subarray(end + 4);
        if (statusCode !== 101) {
          socket.destroy();
          resolve({ statusCode, socket, messages });
          return;
        }
        upgraded = true;
        resolve({ statusCode, socket, messages });
      }
      while (upgraded && buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) break;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) break;
        const body = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 0x1) {
          try {
            messages.push(JSON.parse(body.toString('utf8')));
          } catch {
            // ignore
          }
        }
      }
    });
  });
}

describe('@flowcyto/mcp-server', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('validates strict Origin allowlist and path-traversal containment', () => {
    expect(isAllowedOrigin(undefined)).toBe(true);
    expect(isAllowedOrigin('http://localhost')).toBe(true);
    expect(isAllowedOrigin('http://localhost:5173')).toBe(true);
    expect(isAllowedOrigin('http://127.0.0.1:47831')).toBe(true);
    expect(isAllowedOrigin('tauri://localhost')).toBe(true);
    expect(isAllowedOrigin('https://tauri.localhost')).toBe(true);

    expect(isAllowedOrigin('http://localhost.evil.com')).toBe(false);
    expect(isAllowedOrigin('http://127.0.0.1.evil.com')).toBe(false);
    expect(isAllowedOrigin('https://evil.example')).toBe(false);
    expect(isAllowedOrigin('null')).toBe(false);
    expect(isAllowedOrigin('http://localhost:5173, https://evil.example')).toBe(false);
    expect(isAllowedOrigin(['http://localhost:5173', 'https://evil.example'])).toBe(false);

    const tmpRoot = makeTempDir('flowcyto-mcp-sec-');
    const outsideDir = makeTempDir('flowcyto-mcp-out-');
    cleanups.push(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    });

    const insideFile = path.join(tmpRoot, 'safe.fcs');
    fs.writeFileSync(insideFile, 'ok');
    expect(resolveSafeWorkspacePath(tmpRoot, 'safe.fcs')).toBe(fs.realpathSync(insideFile));
    expect(() => resolveSafeWorkspacePath(tmpRoot, '../../etc/passwd')).toThrow(/Path traversal/);
    expect(() => resolveSafeWorkspacePath(tmpRoot, '/etc/passwd')).toThrow(/Path traversal/);

    const outsideSecret = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideSecret, 'secret');
    const escapeLink = path.join(tmpRoot, 'escape.fcs');
    fs.symlinkSync(outsideSecret, escapeLink);
    expect(() => resolveSafeWorkspacePath(tmpRoot, 'escape.fcs')).toThrow(/Symlink escape/);

    // Dangling symlink pointing outside rootDir must also be blocked!
    const danglingEscape = path.join(tmpRoot, 'dangling_escape.fcs');
    fs.symlinkSync(path.join(outsideDir, 'nonexistent_target.fcs'), danglingEscape);
    expect(() => resolveSafeWorkspacePath(tmpRoot, 'dangling_escape.fcs')).toThrow(
      /symlink/i,
    );

    // Dangling symlink pointing inside rootDir must also be blocked
    const danglingInternal = path.join(tmpRoot, 'dangling_internal.fcs');
    fs.symlinkSync(path.join(fs.realpathSync(tmpRoot), 'does_not_exist.fcs'), danglingInternal);
    expect(() => resolveSafeWorkspacePath(tmpRoot, 'dangling_internal.fcs')).toThrow(
      /Dangling symlink/,
    );
  });

  it('executes properly when invoked via a symlinked bin (npx / node_modules/.bin)', async () => {
    const tmp = makeTempDir('flowcyto-mcp-binlink-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const binLink = path.join(tmp, 'flowcyto-mcp-link.js');
    fs.symlinkSync(MCP_BIN, binLink);

    const proc = spawn(process.execPath, [binLink, '--no-ws', '--workspace-root', tmp], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    cleanups.push(() => {
      proc.kill();
    });

    const resp = await new Promise<any>((resolve, reject) => {
      let rx = '';
      const timer = setTimeout(() => reject(new Error('Symlinked flowcyto-mcp timed out')), 5000);
      proc.stdout.on('data', (chunk: Buffer) => {
        rx += chunk.toString('utf8');
        if (rx.includes('\n')) {
          clearTimeout(timer);
          resolve(JSON.parse(rx.split('\n')[0]));
        }
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    });
    expect(resp.result.serverInfo.name).toBe('flowcyto-mcp');
  });

  it('runs STDIO JSON-RPC E2E across tools, resources, prompts, and path-traversal blocking', async () => {
    const tmpRoot = makeTempDir('flowcyto-mcp-stdio-');
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const proc = spawn(process.execPath, [MCP_BIN, '--no-ws', '--workspace-root', tmpRoot], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    cleanups.push(() => {
      proc.kill();
    });

    const responses: any[] = [];
    let rx = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      rx += chunk.toString('utf8');
      const lines = rx.split('\n');
      rx = lines.pop() ?? '';
      for (const l of lines) {
        if (l.trim()) responses.push(JSON.parse(l));
      }
    });

    const sendRpc = async (req: object): Promise<any> => {
      const targetLen = responses.length + 1;
      proc.stdin.write(JSON.stringify(req) + '\n');
      const deadline = Date.now() + 5000;
      while (responses.length < targetLen && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      return responses[responses.length - 1];
    };

    const init = await sendRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    expect(init.result.serverInfo.name).toBe('flowcyto-mcp');

    const toolsList = await sendRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(toolsList.result.tools).toHaveLength(16);

    const inspectRes = await sendRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'inspect', arguments: { sampleId: 'PBMC_Healthy_Donor1.fcs' } },
    });
    expect(inspectRes.result.structuredContent.eventCount).toBe(1500);

    const resList = await sendRpc({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
    expect(resList.result.resources.map((r: any) => r.uri)).toContain('flowcyto://templates');

    const resRead = await sendRpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'resources/read',
      params: { uri: 'flowcyto://fluorophores' },
    });
    expect(JSON.parse(resRead.result.contents[0].text).length).toBeGreaterThanOrEqual(25);

    const promptsList = await sendRpc({ jsonrpc: '2.0', id: 6, method: 'prompts/list' });
    expect(promptsList.result.prompts).toHaveLength(3);

    const promptGet = await sendRpc({
      jsonrpc: '2.0',
      id: 7,
      method: 'prompts/get',
      params: { name: 'fmo-gating-audit', arguments: { channel: 'BV605-A' } },
    });
    expect(promptGet.result.messages[0].content.text).toContain('BV605-A');

    // Path traversal blocked via STDIO too
    const travRes = await sendRpc({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'inspect', arguments: { filePath: '../../etc/passwd' } },
    });
    expect(travRes.error).toBeDefined();
    expect(travRes.error.code).toBe(-32003);
    expect(travRes.error.message).toMatch(/traversal/i);
  });

  it('enforces Streamable HTTP auth, strict Origin/Host, payload caps, and live WS :47831 bridge sync', async () => {
    const tmpRoot = makeTempDir('flowcyto-mcp-http-');
    const pbmc = generatePbmcStarterBundle(400);
    fs.writeFileSync(path.join(tmpRoot, 'local.fcs'), pbmc.files['PBMC_Stimulated_Donor1.fcs']);

    const bridge = new CanvasWsBridge({ port: 0, maxPayloadBytes: 2048 });
    const wsPort = await bridge.start();
    const httpSrv: RunningHttpMcpServer = await startHttpMcpServer({
      port: 0,
      workspaceRoot: tmpRoot,
      token: 'secret-test-token',
      maxBodyBytes: 4096,
      wsBridge: bridge,
    });

    cleanups.push(async () => {
      await httpSrv.close();
      await bridge.stop();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    // 1. WS Bridge security: reject evil, spoofed localhost, null, and duplicate Origin headers with 403
    for (const badOrigin of [
      'https://evil.example',
      'http://localhost.evil.com',
      'http://127.0.0.1.evil.com',
      'null',
    ]) {
      const badRes = await pushWsBridgeEvent(
        { type: 'ping' },
        { port: wsPort, origin: badOrigin },
      );
      expect(badRes.ok).toBe(false);
      expect(badRes.statusCode).toBe(403);
    }

    const dupKey = crypto.randomBytes(16).toString('base64');
    const dupRes = await connectRawWs({
      port: wsPort,
      rawHeaders: [
        'GET / HTTP/1.1',
        `Host: 127.0.0.1:${wsPort}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${dupKey}`,
        'Sec-WebSocket-Version: 13',
        'Origin: http://localhost:5173',
        'Origin: https://evil.example',
      ],
    });
    expect(dupRes.statusCode).toBe(403);

    // 2. WS Bridge oversized payload rejected with RFC 6455 close 1009
    const bigRes = await pushWsBridgeEvent(
      { type: 'workspace:update', payload: { blob: 'x'.repeat(3000) } },
      { port: wsPort, origin: 'http://localhost:5173' },
    );
    expect(bigRes.ok).toBe(false);
    expect(bigRes.statusCode).toBe(1009);

    // 3. Connect legitimate Studio client on allowed origin and verify live broadcast from MCP HTTP mutation
    const studioClient = await connectRawWs({ port: wsPort, origin: 'http://localhost:5173' });
    expect(studioClient.statusCode).toBe(101);
    cleanups.push(() => {
      studioClient.socket.destroy();
    });

    const baseUrl = `http://127.0.0.1:${httpSrv.port}`;

    // Health endpoint
    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect((await health.json()).tools).toBe(16);

    // Reject missing/wrong Bearer token -> 401
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(unauth.status).toBe(401);

    // Reject evil Origin on HTTP MCP -> 403
    const evilOrigin = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-test-token',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(evilOrigin.status).toBe(403);

    // Reject spoofed localhost Origin on HTTP MCP -> 403
    const spoofOrigin = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-test-token',
        Origin: 'http://localhost.evil.com',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(spoofOrigin.status).toBe(403);

    // Reject oversized HTTP payload -> 413
    const tooBig = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-test-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'a'.repeat(5000) } }),
    });
    expect(tooBig.status).toBe(413);

    // Valid authenticated call to propose_gates loads safe local.fcs AND broadcasts over WS bridge!
    const proposeResp = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-test-token',
        Origin: 'tauri://localhost',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'propose_gates',
          arguments: { filePath: 'local.fcs', applyToWorkspace: true },
        },
      }),
    });
    expect(proposeResp.status).toBe(200);
    const proposeJson = await proposeResp.json();
    expect(proposeJson.result.structuredContent.proposedCount).toBeGreaterThan(0);

    // Wait briefly for Studio WS client to receive sample:load + gate:propose events
    const deadline = Date.now() + 2000;
    while (studioClient.messages.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const types = studioClient.messages.map((m: any) => m.type);
    expect(types).toContain('sample:load');
    expect(types).toContain('gate:propose');
  });
});
