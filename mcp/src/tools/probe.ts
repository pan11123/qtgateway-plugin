import { z } from 'zod';
import { GatewayError, type GatewayClient } from '../gateway-client.js';
import { PluginConfigurationSchema, targetSchema } from './helpers.js';

export const probeSchema = {
  target: targetSchema,
  probeTarget: z.enum(['southboundNode', 'northboundEndpoint', 'pointTestRead']),
  nodeId: z.number().int().positive().optional().describe('按已保存的节点配置探测，与候选配置二选一'),
  applicationId: z.number().int().positive().optional().describe('测试已保存北向应用，可附候选配置'),
  pointId: z.number().int().positive().optional(),
  pointIds: z.array(z.number().int().positive()).min(1).max(100).optional().describe('批量主动试读，按输入顺序逐点报告'),
  pluginConfiguration: PluginConfigurationSchema.optional(),
  timeoutMilliseconds: z.number().int().positive().optional(),
  retryCount: z.number().int().min(0).optional(),
  retryDelayMilliseconds: z.number().int().min(0).optional(),
};
type Probe = z.infer<z.ZodObject<typeof probeSchema>>;

const pointResult = z.object({ pointId: z.number(), success: z.boolean() }).passthrough();
const connectionResult = z.object({
  isSuccess: z.boolean().optional(), success: z.boolean().optional(), stage: z.string().optional(),
  errorCode: z.string().nullish(), errorMessage: z.string().nullish(), error: z.string().nullish(),
}).passthrough();

async function testPoints(client: GatewayClient, pointId?: number, pointIds?: number[]) {
  if (!!pointId === !!pointIds) throw new Error('试读必须指定 pointId 或 pointIds，不能同时传入');
  const ids = pointIds ?? [pointId!];
  if (new Set(ids).size !== ids.length) throw new Error('pointIds 不能重复');
  const batch = pointIds ? await client.testReadPoints(ids) : undefined;
  const items: z.infer<typeof pointResult>[] = [];
  if (batch !== undefined) {
    items.push(...z.array(pointResult).parse(batch));
  } else {
    // 旧版使用既有单点路由，按顺序访问，避免并发挤占同一现场总线。
    for (const id of ids) {
      try {
        items.push(pointResult.parse(await client.testReadPoint(id)));
      } catch (error) {
        if (!pointIds || !(error instanceof GatewayError) || ![404, 409, 422].includes(error.status ?? 0)) throw error;
        items.push({ pointId: id, success: false, errorCode: error.code, error: error.message });
      }
    }
  }
  if (items.length !== ids.length || items.some((item, i) => item.pointId !== ids[i])) {
    throw new Error('试读结果不完整或顺序与请求不一致');
  }
  const failure = items.find(item => !item.success);
  return {
    stage: 'pointRead', success: !failure,
    ...(pointIds ? { mode: batch === undefined ? 'individual' : 'batch', items,
      failedCount: items.filter(item => !item.success).length, errorCode: failure?.errorCode, error: failure?.error }
      : items[0]),
  };
}

/** 已保存配置优先由网关解析。仅在缺少对应路由时才由 MCP 读回配置，北向密码始终由网关补齐。 */
export async function probe(client: GatewayClient, input: Probe) {
  const { probeTarget, applicationId, nodeId, pointId, pointIds } = input;
  const overrides = input.timeoutMilliseconds || input.retryCount !== undefined || input.retryDelayMilliseconds !== undefined;
  if (probeTarget === 'pointTestRead') {
    if (nodeId || applicationId || input.pluginConfiguration || overrides)
      throw new Error('点位试读只接受 pointId 或 pointIds，通信参数沿用节点配置');
    return testPoints(client, pointId, pointIds);
  }
  const north = probeTarget === 'northboundEndpoint';
  if (pointId || pointIds || (north ? nodeId : applicationId)) throw new Error('探测对象与提供的 ID 不匹配');
  if (north && overrides) throw new Error('北向连接时限由插件配置指定');
  const id = north ? applicationId : nodeId;
  let configuration = input.pluginConfiguration;
  let options = input;
  let result: unknown;
  if (!north && nodeId && configuration) throw new Error('nodeId 与候选配置不能同时传入');
  if (id && !configuration) {
    if (overrides)
      throw new Error('按 ID 测试使用已保存的连接参数，修改超时或重试请提供候选配置');
    result = await client.testSavedConnection(probeTarget, id);
    if (result === undefined) {
      const saved = z.object({
        pluginConfiguration: PluginConfigurationSchema, timeoutMilliseconds: z.number().optional(),
        retryCount: z.number().optional(), retryDelayMilliseconds: z.number().optional(),
      }).parse(await (north ? client.getNorthboundApplication(id) : client.getSouthboundNode(id)));
      configuration = saved.pluginConfiguration;
      options = { ...input, ...saved };
    }
  }
  if (result === undefined) {
    if (!configuration) throw new Error('请提供已保存的对象 ID 或 pluginConfiguration');
    if (north) {
      const timeout = Math.min(30000, Number(configuration.values.connectTimeoutSeconds) * 1000 || 10000) + 3000;
      const body = { pluginConfiguration: configuration };
      result = applicationId
        ? await client.testNorthboundEndpoint(applicationId, body, timeout)
        : await client.testUnsavedNorthboundEndpoint(body, timeout);
    } else {
      const { timeoutMilliseconds = 5000, retryCount = 3, retryDelayMilliseconds = 1000 } = options;
      const timeout = Math.min(30000, timeoutMilliseconds * (1 + retryCount) + retryDelayMilliseconds * retryCount);
      result = await client.testSouthboundNodeConnection({
        pluginConfiguration: configuration, timeoutMilliseconds, retryCount, retryDelayMilliseconds,
      }, timeout + 3000);
    }
  }
  const parsed = connectionResult.parse(result);
  const success = north ? parsed.isSuccess : parsed.success;
  if (success === undefined) throw new Error('网关未返回连接测试结论');
  const stage = north ? 'mqttHandshake' : configuration?.pluginId === 'modbusTcp' ? 'tcp' : 'connection';
  return { ...parsed, stage: parsed.stage ?? stage, success };
}

/** 主动探测的业务失败也应标记为工具错误，并保留逐点结果。 */
export function probeFailure(value: unknown) {
  const result = connectionResult.parse(value);
  if (!result.success) return {
    code: result.errorCode || 'PROBE_FAILED',
    error: result.error || result.errorMessage || '探测未成功，请查看分项结果',
  };
}
