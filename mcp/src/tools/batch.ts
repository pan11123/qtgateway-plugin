import { z } from 'zod';
import { defineGatewayTool, runAuditedGatewayWrite, targetSchema, type GatewayToolDeps } from './helpers.js';
import { intervalSchema, nodeSchedule, requireDevicePolling } from './scheduling.js';

const id = z.number().int().positive();
const count = z.number().int().nonnegative();
const targets = z.array(z.object({ id, version: count })).min(1).max(1000)
  .describe('从配置列表选取的对象 ID 及各自版本，不可重复。');
const annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };

function selection(items: z.infer<typeof targets>) {
  const ids = items.map(item => item.id);
  if (new Set(ids).size !== ids.length) throw new Error('批量操作不能包含重复 ID');
  return { ids, versions: Object.fromEntries(items.map(item => [item.id, item.version])) };
}

const batchResponse = z.object({
  items: z.array(z.object({ targetId: id, success: z.boolean(), errorCode: z.string().nullish(), errorMessage: z.string().nullish() })),
  successCount: count, failureCount: count,
});

function incomplete() {
  return { code: 'BATCH_RESULT_INCOMPLETE', error: '批量响应与请求不符，请先回读配置核对实际结果，勿直接重试整批。' };
}

function checkBatch(value: unknown, ids: number[]) {
  const parsed = batchResponse.safeParse(value);
  if (!parsed.success) return incomplete();
  const { items, successCount, failureCount } = parsed.data;
  const failures = items.filter(item => !item.success);
  if (items.length !== ids.length || items.some((item, i) => item.targetId !== ids[i]) ||
      failureCount !== failures.length || successCount + failureCount !== items.length) return incomplete();
  if (failureCount) {
    const first = failures[0]!;
    return {
      code: first.errorCode || 'BATCH_ACTION_FAILED',
      error: `成功 ${successCount} 项，失败 ${failureCount} 项。#${first.targetId} ${first.errorMessage || '操作失败'}，请核对逐项结果。`,
    };
  }
}

const subscriptionResponse = z.object({
  items: z.array(z.object({ logicalDeviceId: id, outcome: z.enum(['created', 'skipped', 'failed']) })).min(1),
  createdCount: count, skippedCount: count, failedCount: count,
});

/** 已订阅设备正常跳过，创建失败需保留其他设备的结果，避免整批重试。 */
export function checkNodeSubscriptions(value: unknown) {
  const parsed = subscriptionResponse.safeParse(value);
  if (!parsed.success) return incomplete();
  const { items, createdCount, skippedCount, failedCount } = parsed.data;
  if (new Set(items.map(item => item.logicalDeviceId)).size !== items.length ||
      items.filter(i => i.outcome === 'created').length !== createdCount ||
      items.filter(i => i.outcome === 'skipped').length !== skippedCount ||
      items.filter(i => i.outcome === 'failed').length !== failedCount) return incomplete();
  if (failedCount) return {
    code: 'SUBSCRIPTION_BATCH_FAILED',
    error: `已创建 ${createdCount} 项，跳过 ${skippedCount} 项，失败 ${failedCount} 项，请核对失败设备。`,
  };
}

/** 一次提交整节点或指定设备的采集周期，禁止省略选择范围或逐台补写。 */
export function collectionIntervalTool(deps: GatewayToolDeps) {
  return defineGatewayTool({
    name: 'gateway_set_collection_interval',
    title: '批量设置采集周期',
    description: '同一轮询节点只改采集周期。整节点含停用设备，传 allDevices=true、nodeVersion、expectedDeviceCount；选定设备只传 devices 版本清单，另需测速操作权限。两种模式互斥，先用 gateway_query_southbound 的 compact 列表核对。',
    minScope: 'configure', annotations,
    inputSchema: {
      target: targetSchema, nodeId: id, collectionIntervalMilliseconds: intervalSchema,
      allDevices: z.literal(true).optional(),
      nodeVersion: count.optional(),
      expectedDeviceCount: id.optional().describe('节点列表的 logicalDeviceCount，含停用设备'),
      devices: targets.optional(),
    },
    execute: ({ target, nodeId, allDevices, nodeVersion, expectedDeviceCount, devices, collectionIntervalMilliseconds }, context) =>
      runAuditedGatewayWrite(deps, context, {
        target, requiredScope: 'configure', toolName: 'gateway_set_collection_interval',
        action: allDevices ? 'node.setInterval' : 'devices.setInterval',
        summary: `节点 #${nodeId} ${allDevices ? '全部' : '选中'} ${expectedDeviceCount ?? devices?.length ?? 0} 台设备采集周期设为 ${collectionIntervalMilliseconds} 毫秒`,
        call: async client => {
          if (allDevices) {
            if (devices || nodeVersion === undefined || !expectedDeviceCount) {
              throw new Error('整节点设置须提供 nodeVersion 和 expectedDeviceCount，不能同时指定 devices');
            }
            if (await nodeSchedule(client, nodeId) === 'event-driven') throw new Error('事件驱动插件不设置采集周期');
            const result = await client.setNodeInterval(nodeId, nodeVersion, expectedDeviceCount, collectionIntervalMilliseconds);
            if (!result || typeof result !== 'object') return result;
            return { ...result, nodeId, expectedDeviceCount, collectionIntervalMilliseconds };
          }
          if (!devices || nodeVersion !== undefined || expectedDeviceCount !== undefined) {
            throw new Error('指定设备时只传 devices 清单，整节点设置须显式传 allDevices=true');
          }
          const { ids, versions } = selection(devices);
          requireDevicePolling(await nodeSchedule(client, nodeId));
          return client.setDeviceIntervals(nodeId, ids, versions, collectionIntervalMilliseconds);
        },
        checkResult: result => {
          if (allDevices) return checkBatch(result, [nodeId]);
          const valid = z.object({
            southboundNodeId: z.literal(nodeId), updatedCount: z.literal(devices?.length),
            collectionIntervalMilliseconds: z.literal(collectionIntervalMilliseconds),
          }).safeParse(result);
          if (!valid.success) return incomplete();
        },
      }),
  });
}

/** 批量启用指定配置对象，每项独立返回执行结果。 */
export function batchEnableTool(deps: GatewayToolDeps) {
  return defineGatewayTool({
    name: 'gateway_batch_enable',
    title: '批量启用配置对象',
    description: '按配置列表中的 ID 和版本一次启用同类南向节点、逻辑设备、点位或北向应用。逐项提交，失败不回滚已成功项。仅支持启用。',
    minScope: 'configure', annotations,
    inputSchema: {
      target: targetSchema, objectType: z.enum(['node', 'device', 'point', 'application']),
      items: targets, action: z.literal('start').optional(),
    },
    execute: ({ target, objectType, items }, context) =>
      runAuditedGatewayWrite(deps, context, {
        target, requiredScope: 'configure', toolName: 'gateway_batch_enable', action: objectType + '.start',
        summary: `批量启用 ${items.length} 个${({ node: '南向节点', device: '逻辑设备', point: '点位', application: '北向应用' })[objectType]}`,
        call: client => {
          const { ids, versions } = selection(items);
          return client.batchEnable(objectType, ids, versions);
        },
        checkResult: result => checkBatch(result, items.map(item => item.id)),
      }),
  });
}
