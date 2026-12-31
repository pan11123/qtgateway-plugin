import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, expect } from 'vitest';
import {
  createGatewayMcpServer, createStandaloneTargetResolver, type GatewayToolAuditEvent, type McpScope,
} from '../src/index.js';
import { startMiniFakeGateway } from './mini-fake-gateway.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

export async function open(
  read?: Parameters<typeof startMiniFakeGateway>[0],
  write?: Parameters<typeof startMiniFakeGateway>[1],
  scope: McpScope = 'configure',
) {
  const gateway = await startMiniFakeGateway(read, write);
  const resolver = createStandaloneTargetResolver([
    { id: 'gw', name: '测试网关', url: gateway.baseUrl, username: 'u', password: 'p' },
  ]);
  const events: GatewayToolAuditEvent[] = [];
  const server = createGatewayMcpServer({ resolver, scope, onGatewayWrite: e => { events.push(e); } });
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  cleanup.push(async () => {
    await client.close();
    await server.close();
    resolver.close();
    await gateway.close();
  });
  await Promise.all([client.connect(a), server.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>, fail = false) => {
    const result = await client.callTool({ name: 'gateway_' + name, arguments: args });
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    expect(Boolean(result.isError), text.slice(0, 240)).toBe(fail);
    if (!fail || text.startsWith('{')) return JSON.parse(text);
    return { error: text };
  };
  return { call, events, requests: () => gateway.calls.filter(c => c.path !== '/api/auth/login') };
}
