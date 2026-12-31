import { z } from 'zod';
import type { GatewayClient } from '../gateway-client.js';

export const intervalSchema = z.number().int().min(1000).max(86400000);

const plugin = z.object({ manifest: z.object({ pluginId: z.string(), capabilities: z.array(z.string()) }) });

/** 调度归属只由插件声明决定，不能从插件名称、共享会话或某一层的空周期推断。 */
export async function southboundCapabilities(client: GatewayClient) {
  const plugins = z.array(plugin).parse(await client.southboundPlugins());
  return new Map(plugins.map(({ manifest }) => [manifest.pluginId.toLowerCase(), manifest.capabilities]));
}

export function schedule(capabilities: Map<string, string[]>, pluginId?: string) {
  const declared = pluginId && capabilities.get(pluginId.toLowerCase());
  if (!declared) throw new Error(`无法核实南向插件 ${pluginId ?? ''} 的调度能力`);
  const node = declared.includes('node-batch');
  const event = declared.includes('event-driven');
  if (node && event) throw new Error(`南向插件 ${pluginId} 同时声明节点轮询和事件驱动`);
  if (!node && !event && !declared.includes('collection')) throw new Error(`南向插件 ${pluginId} 未声明采集能力`);
  return event ? 'event-driven' : node ? 'node-batch' : 'device';
}

/** 从所属节点读取调度方式，设备配置可能没有独立的插件文档。 */
export async function nodeSchedule(client: GatewayClient, nodeId: number) {
  const node = z.object({
    id: z.literal(nodeId), pluginConfiguration: z.object({ pluginId: z.string() }),
  }).parse(await client.getSouthboundNode(nodeId));
  return schedule(await southboundCapabilities(client), node.pluginConfiguration.pluginId);
}

export function requireDevicePolling(mode: ReturnType<typeof schedule>) {
  if (mode === 'node-batch') throw new Error('采集周期由节点统一管理，修改会影响全部设备，不能只为选中设备设置周期');
  if (mode === 'event-driven') throw new Error('事件驱动插件不设置采集周期');
}
