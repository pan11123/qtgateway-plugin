import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createGatewayMcpServer,
  createStandaloneTargetResolver,
  type GatewayToolAuditEvent,
  type McpScope,
} from '../src/index.js';
import { startMiniFakeGateway } from './mini-fake-gateway.js';

let gateway: Awaited<ReturnType<typeof startMiniFakeGateway>>;

beforeAll(async () => {
  gateway = await startMiniFakeGateway();
});

afterAll(async () => {
  await gateway.close();
});

async function openInMemoryClient(
  scope: McpScope,
  onGatewayWrite?: (event: GatewayToolAuditEvent) => void,
) {
  const resolver = createStandaloneTargetResolver([
    { id: 'gw-1', name: '1号网关', url: gateway.baseUrl, username: 'center', password: 'secret' },
  ]);
  const server = createGatewayMcpServer({ resolver, scope, onGatewayWrite });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
      resolver.close();
    },
  };
}

describe('createGatewayMcpServer 三档权限与工具执行', () => {
  it('readOnly 档位只暴露只读诊断工具，不暴露写/删/启停工具', async () => {
    const conn = await openInMemoryClient('readOnly');
    try {
      const { tools } = await conn.client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toContain('gateway_list_targets');
      expect(names).toContain('gateway_get_runtime_overview');
      expect(names).toContain('gateway_query_southbound');
      expect(names).not.toContain('gateway_save_southbound_node');
      expect(names).not.toContain('gateway_control_southbound');
      expect(names).not.toContain('gateway_delete_southbound');
      expect(names).not.toContain('gateway_write_point');

      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
      }

      const res = await conn.client.callTool({
        name: 'gateway_get_runtime_overview',
        arguments: { resource: 'systemStatus' },
      });
      const text = (res.content as Array<{ type: 'text'; text: string }>)[0]?.text ?? '{}';
      expect(JSON.parse(text)).toMatchObject({ nodeId: 'gw-mini', version: 'v0.3.0' });
    } finally {
      await conn.close();
    }
  });

  it('configure 档位允许保存与启动配置，但隐藏删除/写设备点位并在服务端拦截 stop', async () => {
    const events: GatewayToolAuditEvent[] = [];
    const conn = await openInMemoryClient('configure', (e) => events.push(e));
    try {
      const { tools } = await conn.client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toContain('gateway_save_southbound_node');
      expect(names).toContain('gateway_control_southbound');
      expect(names).not.toContain('gateway_delete_southbound');
      expect(names).not.toContain('gateway_write_point');

      // 允许创建节点
      const saveRes = await conn.client.callTool({
        name: 'gateway_save_southbound_node',
        arguments: {
          name: 'plc-new',
          pluginConfiguration: { pluginId: 'modbusTcp', schemaId: 'modbusTcp.node', schemaVersion: 1, values: {} },
        },
      });
      expect(saveRes.isError).not.toBe(true);
      expect(events.at(-1)).toMatchObject({ toolName: 'gateway_save_southbound_node', succeeded: true });

      // 允许启动节点
      const startRes = await conn.client.callTool({
        name: 'gateway_control_southbound',
        arguments: { objectType: 'node', action: 'start', nodeId: 1 },
      });
      expect(startRes.isError).not.toBe(true);

      // 拦截停止节点
      const stopRes = await conn.client.callTool({
        name: 'gateway_control_southbound',
        arguments: { objectType: 'node', action: 'stop', nodeId: 1 },
      });
      expect(stopRes.isError).toBe(true);
      const stopPayload = JSON.parse((stopRes.content as Array<{ text: string }>)[0]?.text ?? '{}') as { ok: boolean; error: string };
      expect(stopPayload.ok).toBe(false);
      expect(stopPayload.error).toContain('full 权限');
    } finally {
      await conn.close();
    }
  });

  it('full 档位开放全部工具，高风险工具标注 destructiveHint=true 且可正常执行', async () => {
    const conn = await openInMemoryClient('full');
    try {
      const { tools } = await conn.client.listTools();
      const writePoint = tools.find((t) => t.name === 'gateway_write_point');
      const deleteSb = tools.find((t) => t.name === 'gateway_delete_southbound');
      expect(writePoint?.annotations?.destructiveHint).toBe(true);
      expect(deleteSb?.annotations?.destructiveHint).toBe(true);

      const writeRes = await conn.client.callTool({
        name: 'gateway_write_point',
        arguments: { pointId: 10, value: 268 },
      });
      expect(writeRes.isError).not.toBe(true);
      const parsed = JSON.parse((writeRes.content as Array<{ text: string }>)[0]?.text ?? '{}') as {
        ok: boolean;
        data: { pointId: number; success: boolean; requestedValue: string; writtenRawValue: string | null };
      };
      expect(parsed).toMatchObject({
        ok: true,
        data: { pointId: 10, success: true, requestedValue: '268', writtenRawValue: '268' },
      });
    } finally {
      await conn.close();
    }
  });
});
