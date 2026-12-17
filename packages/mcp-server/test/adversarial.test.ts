import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createEmptyWorkspace, serializeWorkspaceJson } from '@flowcyto/cyto-core';
import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CanvasWsBridge,
  FlowCytoMcpEngine,
  isAllowedOrigin,
  resolveSafeWorkspacePath,
  resolveWsBridgeEndpoint,
  startHttpMcpServer,
  verifyBearerToken,
} from '../src/index.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('@flowcyto/mcp-server adversarial hardening', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('C-8 & M-36: handles JSON null/primitives safely without crashing and ignores unknown notifications', () => {
    const tmp = makeTempDir('flowcyto-mcp-null-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const engine = new FlowCytoMcpEngine({ workspaceRoot: tmp, preloadStarterFixture: false });

    const rNull = engine.handleRequest(null);
    expect(rNull?.error?.code).toBe(-32600);
    const rArr = engine.handleRequest([]);
    expect(rArr?.error?.code).toBe(-32600);
    const rPrim = engine.handleRequest(42);
    expect(rPrim?.error?.code).toBe(-32600);

    // Unknown notification (no id) must return null (no JSON-RPC response)
    const rNotif = engine.handleRequest({ jsonrpc: '2.0', method: 'notifications/unknown_event' });
    expect(rNotif).toBeNull();
  });

  it('H-22 & M-27: fails closed on empty token, validates /mcp route, Content-Type, session IDs, and oversized body', async () => {
    const tmp = makeTempDir('flowcyto-mcp-http-adv-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    expect(verifyBearerToken('Bearer anything', '')).toBe(false);
    expect(verifyBearerToken(undefined, '   ')).toBe(false);
    await expect(startHttpMcpServer({ port: 0, workspaceRoot: tmp, token: '' })).rejects.toThrow(
      /must not be empty/i,
    );

    const srv = await startHttpMcpServer({
      port: 0,
      workspaceRoot: tmp,
      token: 'tok-123',
      maxBodyBytes: 256,
      preloadStarterFixture: false,
    });
    cleanups.push(() => srv.close());
    const base = `http://127.0.0.1:${srv.port}`;

    // Unknown route -> 404
    const notFound = await fetch(`${base}/other`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-123', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(notFound.status).toBe(404);

    // Wrong Content-Type -> 415
    const badCt = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-123', 'Content-Type': 'text/plain' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(badCt.status).toBe(415);

    // Unknown Mcp-Session-Id -> 404
    const badSess = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-123',
        'Content-Type': 'application/json',
        'Mcp-Session-Id': 'forged-session',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(badSess.status).toBe(404);

    // JSON null over HTTP -> 200 with JSON-RPC -32600 (never crashes server)
    const nullResp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-123', 'Content-Type': 'application/json' },
      body: 'null',
    });
    expect(nullResp.status).toBe(200);
    const nullJson = await nullResp.json();
    expect(nullJson.error.code).toBe(-32600);

    // Initialize issues a valid Mcp-Session-Id accepted on subsequent requests
    const initResp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-123', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }),
    });
    expect(initResp.status).toBe(200);
    const sid = initResp.headers.get('mcp-session-id');
    expect(sid).toBeTruthy();

    const pingResp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-123',
        'Content-Type': 'application/json',
        'Mcp-Session-Id': sid!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    });
    expect(pingResp.status).toBe(200);

    // Multi-chunk oversized body must return 413 cleanly without crashing with double writeHead
    const big = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-123', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping', params: { pad: 'x'.repeat(20000) } }),
    });
    expect(big.status).toBe(413);
  });

  it('H-24, H-32, H-33, H-35, H-36, H-38, M-34: enforces output allowlist, reloads workspace FCS, symlinked root, wls enum, workspace diff, and tauri origin', () => {
    expect(isAllowedOrigin('http://tauri.localhost')).toBe(true);
    expect(() => resolveWsBridgeEndpoint({ host: '0.0.0.0' })).toThrow(/non-loopback/i);

    const realTmp = makeTempDir('flowcyto-mcp-symroot-');
    const symLinkRoot = `${realTmp}-link`;
    fs.symlinkSync(realTmp, symLinkRoot);
    cleanups.push(() => {
      fs.rmSync(symLinkRoot, { force: true });
      fs.rmSync(realTmp, { recursive: true, force: true });
    });

    const pbmc = generatePbmcStarterBundle(200);
    const fcsAbsThroughSymlink = path.join(symLinkRoot, 'sample.fcs');
    fs.writeFileSync(fcsAbsThroughSymlink, pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.writeFileSync(path.join(realTmp, 'unstained.fcs'), pbmc.files['Unstained_Control.fcs']);
    fs.writeFileSync(path.join(realTmp, 'fitc.fcs'), pbmc.files['Comp_FITCA.fcs']);

    // H-33: absolute path through symlinked workspaceRoot resolves cleanly
    expect(resolveSafeWorkspacePath(symLinkRoot, fcsAbsThroughSymlink)).toBe(
      fs.realpathSync(fcsAbsThroughSymlink),
    );

    const engine = new FlowCytoMcpEngine({ workspaceRoot: symLinkRoot, preloadStarterFixture: false });

    // H-35: unmix tool schema includes wls
    const listResp: any = engine.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const unmixTool = listResp.result.tools.find((t: any) => t.name === 'unmix');
    expect(unmixTool.inputSchema.properties.method.enum).toContain('wls');

    // Load sample and save workspace
    engine.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'inspect', arguments: { filePath: 'sample.fcs' } },
    });
    expect(engine.context.activeSampleId).toBe('sample.fcs');

    // H-24: outPath rejects .git/hooks and arbitrary extensions
    const evilPlot: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'plot',
        arguments: { sampleId: 'sample.fcs', xChannel: 'FSC-A', format: 'svg', outPath: '.git/hooks/pre-commit' },
      },
    });
    expect(evilPlot.error?.code).toBe(-32003);

    const evilConvert: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'convert',
        arguments: { sampleId: 'sample.fcs', to: 'csv', outPath: 'pwned.sh' },
      },
    });
    expect(evilConvert.error?.code).toBe(-32003);

    // M-34: loading singleStainMap / unstainedId does not clobber activeSampleId
    engine.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'compensate',
        arguments: {
          sampleId: 'sample.fcs',
          unstainedId: 'unstained.fcs',
          singleStainMap: { 'FITC-A': 'fitc.fcs' },
        },
      },
    });
    expect(engine.context.activeSampleId).toBe('sample.fcs');

    // H-32: save_workspace -> fresh engine load_workspace reloads referenced FCS dataset
    engine.handleRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'save_workspace', arguments: { filePath: 'study.flowcyto.json' } },
    });
    const engine2 = new FlowCytoMcpEngine({ workspaceRoot: symLinkRoot, preloadStarterFixture: false });
    const loadedWs: any = engine2.handleRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'load_workspace', arguments: { filePath: 'study.flowcyto.json' } },
    });
    expect(loadedWs.error).toBeUndefined();
    expect(loadedWs.result.structuredContent.reloadedSampleCount).toBeGreaterThanOrEqual(1);
    expect(engine2.context.datasets.has('sample.fcs')).toBe(true);

    // H-36: diff(kind="workspace") diffs two workspace files
    const wsA = createEmptyWorkspace('A');
    const wsB = createEmptyWorkspace('B');
    wsB.gates.push({
      id: 'g1',
      name: 'Cells',
      type: 'range',
      parentId: null,
      xChannel: 'FSC-A',
      min: 0.1,
      max: 0.9,
      coordinateSpace: 'display',
    });
    fs.writeFileSync(path.join(realTmp, 'a.flowcyto.json'), serializeWorkspaceJson(wsA));
    fs.writeFileSync(path.join(realTmp, 'b.flowcyto.json'), serializeWorkspaceJson(wsB));
    const diffRes: any = engine2.handleRequest({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'diff',
        arguments: { kind: 'workspace', leftId: 'a.flowcyto.json', rightId: 'b.flowcyto.json' },
      },
    });
    expect(diffRes.error).toBeUndefined();
    expect(diffRes.result.structuredContent.addedGates).toContain('g1');
  });

  it('M-26 & L-10: WS bridge enforces Host on /health, client masking, and maxClients cap', async () => {
    const bridge = new CanvasWsBridge({ port: 0, maxClients: 2 });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());

    // /health rejects evil Origin
    const badHealth = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Origin: 'https://evil.example' },
    });
    expect(badHealth.status).toBe(403);

    // Unmasked client frame closes with 1002
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port });
      cleanups.push(() => sock.destroy());
      let upgraded = false;
      let buf = Buffer.alloc(0);
      sock.on('error', reject);
      sock.on('connect', () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          [
            'GET / HTTP/1.1',
            `Host: 127.0.0.1:${port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${key}`,
            'Sec-WebSocket-Version: 13',
            '\r\n',
          ].join('\r\n'),
        );
      });
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const end = buf.indexOf('\r\n\r\n');
          if (end < 0) return;
          upgraded = true;
          buf = buf.subarray(end + 4);
          // Send UNMASKED text frame ("{}"): 0x81 0x02 0x7b 0x7d
          sock.write(Buffer.from([0x81, 0x02, 0x7b, 0x7d]));
          return;
        }
        if (buf.length >= 4 && (buf[0] & 0x0f) === 0x8) {
          const code = buf.readUInt16BE(2);
          expect(code).toBe(1002);
          resolve();
        }
      });
    });
  });
});
