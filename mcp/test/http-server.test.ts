import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStandaloneTargetResolver, startMcpHttpServer } from '../src/index.js';
import { startMiniFakeGateway } from './mini-fake-gateway.js';

let gateway: Awaited<ReturnType<typeof startMiniFakeGateway>>;
let httpServer: Awaited<ReturnType<typeof startMcpHttpServer>>;
let resolver: ReturnType<typeof createStandaloneTargetResolver>;

const TOKEN_READONLY = 'tok-readonly-123';
const TOKEN_CONFIGURE = 'tok-configure-456';

beforeAll(async () => {
  gateway = await startMiniFakeGateway();
  resolver = createStandaloneTargetResolver([
    { id: 'gw-1', name: '1号网关', url: gateway.baseUrl, username: 'center', password: 'secret' },
  ]);
  httpServer = await startMcpHttpServer({
    resolver,
    tokens: [
      { name: 'cloud-readonly', token: TOKEN_READONLY, scope: 'readOnly' },
      { name: 'cloud-config', token: TOKEN_CONFIGURE, scope: 'configure' },
    ],
    port: 0,
  });
});

afterAll(async () => {
  await httpServer.close();
  resolver.close();
  await gateway.close();
});

describe('startMcpHttpServer Streamable HTTP 鉴权与无状态调用', () => {
  it('GET /health 免鉴权，缺少或错误 Bearer Token 访问 /mcp 返回 401', async () => {
    const health = await fetch(`${httpServer.url}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok' });

    const noAuth = await fetch(`${httpServer.url}/mcp`, { method: 'POST', body: '{}' });
    expect(noAuth.status).toBe(401);

    const badAuth = await fetch(`${httpServer.url}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-token' },
      body: '{}',
    });
    expect(badAuth.status).toBe(401);
  });

  it('不同 Bearer Token 按权限档位暴露不同工具并支持连续无状态请求', async () => {
    const roTransport = new StreamableHTTPClientTransport(new URL(`${httpServer.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TOKEN_READONLY}` } },
    });
    const roClient = new Client({ name: 'cloud-ro', version: '1.0.0' });
    await roClient.connect(roTransport);
    const roTools = (await roClient.listTools()).tools.map((t) => t.name);
    expect(roTools).toContain('gateway_query_southbound');
    expect(roTools).not.toContain('gateway_save_southbound_node');
    const roCall = await roClient.callTool({
      name: 'gateway_get_runtime_overview',
      arguments: { resource: 'systemStatus' },
    });
    expect(roCall.isError).not.toBe(true);
    await roClient.close();

    const cfgTransport = new StreamableHTTPClientTransport(new URL(`${httpServer.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TOKEN_CONFIGURE}` } },
    });
    const cfgClient = new Client({ name: 'cloud-cfg', version: '1.0.0' });
    await cfgClient.connect(cfgTransport);
    const cfgTools = (await cfgClient.listTools()).tools.map((t) => t.name);
    expect(cfgTools).toContain('gateway_save_southbound_node');
    expect(cfgTools).not.toContain('gateway_write_point');
    await cfgClient.close();
  });
});
