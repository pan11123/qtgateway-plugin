import { z } from 'zod';
import {
  defineGatewayTool,
  PluginConfigurationSchema,
  prepareUpdate,
  resolveVersion,
  runAuditedGatewayWrite,
  runGatewayRead,
  targetSchema,
  type GatewayToolDeps,
  type McpToolDefinition,
} from './helpers.js';
import { configPageDetailSchema, pageView } from './inspection.js';
import { intervalSchema, nodeSchedule, requireDevicePolling, schedule, southboundCapabilities } from './scheduling.js';

export const PointPayloadSchema = z.object({
  name: z.string().min(1).describe('点位名称（建议中文语义名）'),
  isEnabled: z.boolean().optional(),
  readEnabled: z.boolean().optional(),
  writeEnabled: z.boolean().optional(),
  pluginConfiguration: PluginConfigurationSchema.nullable().optional(),
  dataType: z
    .enum(['boolean', 'int16', 'uint16', 'int32', 'uint32', 'int64', 'uint64', 'float', 'double', 'string', 'bytes'])
    .optional(),
  multiplier: z.number().nullable().optional(),
  decimalPlaces: z.number().int().nullable().optional(),
  unit: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  offset: z.number().nullable().optional(),
  readExpression: z.string().nullable().optional(),
  writeExpression: z.string().nullable().optional(),
});

const newPointDefaults = { isEnabled: true, readEnabled: true, writeEnabled: false, dataType: 'float' };

/**
 * 构建网关南向节点、逻辑设备、点位配置及设备写入工具（7 个）。
 *
 * @param deps 目标网关解析器与可选审计依赖
 * @returns 工具定义数组
 */
export function createSouthboundToolDefinitions(deps: GatewayToolDeps): McpToolDefinition[] {
  return [
    defineGatewayTool({
      name: 'gateway_query_southbound',
      title: '查询南向采集配置',
      description: '查询网关南向节点、逻辑设备、点位列表或单个详情与节点运行状态。',
      minScope: 'readOnly',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        target: targetSchema,
        detail: configPageDetailSchema,
        resource: z.enum(['nodes', 'nodeDetail', 'nodeRuntime', 'devices', 'deviceDetail', 'points', 'pointDetail']),
        nodeId: z.number().int().positive().optional(),
        deviceId: z.number().int().positive().optional(),
        pointId: z.number().int().positive().optional(),
        keyword: z.string().optional(),
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(1).max(200).default(50),
      },
      execute: ({ target, detail, resource, nodeId, deviceId, pointId, keyword, page, pageSize }) =>
        runGatewayRead(deps, target, (client) => {
          switch (resource) {
            case 'nodes':
              return client.southboundNodes({ keyword, page, pageSize });
            case 'nodeDetail':
              if (!nodeId) throw new Error('必须提供 nodeId');
              return client.getSouthboundNode(nodeId);
            case 'nodeRuntime':
              if (!nodeId) throw new Error('必须提供 nodeId');
              return client.southboundNodeRuntimeStatus(nodeId);
            case 'devices':
              if (!nodeId) throw new Error('必须提供 nodeId');
              return client.logicalDevices(nodeId, { keyword, page, pageSize });
            case 'deviceDetail':
              if (!nodeId || !deviceId) throw new Error('必须提供 nodeId 与 deviceId');
              return client.getLogicalDevice(nodeId, deviceId);
            case 'points':
              if (!nodeId || !deviceId) throw new Error('必须提供 nodeId 与 deviceId');
              return client.points(nodeId, deviceId, { keyword, page, pageSize });
            case 'pointDetail':
              if (!pointId) throw new Error('必须提供 pointId');
              return client.getPoint(pointId);
          }
        }).then(result => pageView(result, detail)),
    }),

    defineGatewayTool({
      name: 'gateway_save_southbound_node',
      title: '保存南向节点',
      description: '创建或修改南向节点。节点级轮询新建必填周期，更新省略则保留，其他调度方式不填。修改时传所见版本。',
      minScope: 'configure',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        target: targetSchema,
        nodeId: z.number().int().positive().optional().describe('传入时为修改，省略为新建'),
        name: z.string().min(1),
        pluginConfiguration: PluginConfigurationSchema.optional().describe('新建必填。更新时省略则保留，传入时须提供完整插件配置'),
        collectionIntervalMilliseconds: intervalSchema.nullish().describe('节点级轮询周期，修改影响本节点全部设备'),
        isEnabled: z.boolean().optional(),
        timeoutMilliseconds: z.number().int().positive().optional(),
        retryCount: z.number().int().min(0).optional(),
        retryDelayMilliseconds: z.number().int().min(0).optional(),
        version: z.number().int().nonnegative().optional(),
      },
      execute: ({ target, nodeId, version, ...body }, context) =>
        runAuditedGatewayWrite(deps, context, {
          target,
          requiredScope: 'configure',
          toolName: 'gateway_save_southbound_node',
          action: nodeId ? 'update' : 'create',
          summary: `${nodeId ? `更新南向节点 #${nodeId}` : '新建南向节点'}（${body.name}）`,
          call: async (client) => {
            if (!nodeId && !body.pluginConfiguration) throw new Error('新建南向节点必须提供 pluginConfiguration');
            const update = nodeId ? await prepareUpdate(nodeId, version, body,
              ['pluginConfiguration', 'isEnabled', 'timeoutMilliseconds', 'retryCount', 'retryDelayMilliseconds',
                'runtimePolicy', 'collectionIntervalMilliseconds'],
              () => client.getSouthboundNode(nodeId),
              (row, key) => key === 'collectionIntervalMilliseconds' ? row[key] ?? null : row[key]) : undefined;
            const input = update?.body ?? body;
            const { pluginId } = PluginConfigurationSchema.parse(input.pluginConfiguration);
            const mode = schedule(await southboundCapabilities(client), pluginId);
            const interval = input.collectionIntervalMilliseconds;
            if (mode === 'node-batch' && !intervalSchema.safeParse(interval).success) {
              throw new Error('节点轮询必须提供 1000～86400000 毫秒的节点采集周期');
            }
            if (mode !== 'node-batch' && interval != null) throw new Error('该插件不接受节点采集周期');
            if (!nodeId || !update) return client.createSouthboundNode({
              isEnabled: true, timeoutMilliseconds: 5000, retryCount: 3, retryDelayMilliseconds: 1000, ...body,
            });
            const saved = await client.updateSouthboundNode(nodeId, { ...input, version: update.version });
            if (mode !== 'node-batch') return saved;
            // 此时写入已受理，回查失败时不能让调用方误以为可以重新提交。
            try {
              const current = await client.getSouthboundNode(nodeId);
              const check = z.object({ id: z.literal(nodeId), version: z.number(), name: z.string(),
                collectionIntervalMilliseconds: intervalSchema }).parse(current);
              if (check.version !== (saved as { version: number }).version || check.version <= update.version ||
                  check.name !== body.name.trim() || check.collectionIntervalMilliseconds !== interval) throw new Error();
              return current;
            } catch {
              throw new Error(`节点 #${nodeId} 已提交，回查未能确认版本、名称或周期，请重新查询，勿重复写入`);
            }
          },
        }),
    }),

    defineGatewayTool({
      name: 'gateway_save_logical_device',
      title: '保存逻辑设备',
      description: '在指定南向节点下创建或修改单台逻辑设备。批量改采集周期用 gateway_set_collection_interval，批量启用用 gateway_batch_enable。',
      minScope: 'configure',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        target: targetSchema,
        nodeId: z.number().int().positive(),
        deviceId: z.number().int().positive().optional().describe('传入时为修改，省略为新建'),
        name: z.string().min(1),
        collectionIntervalMilliseconds: intervalSchema.nullish().describe('设备级轮询新建必填，节点级轮询与事件驱动留空'),
        isEnabled: z.boolean().optional(),
        pluginConfiguration: PluginConfigurationSchema.nullable().optional(),
        description: z.string().nullable().optional(),
        version: z.number().int().nonnegative().optional(),
      },
      execute: ({ target, nodeId, deviceId, version, ...body }, context) =>
        runAuditedGatewayWrite(deps, context, {
          target,
          requiredScope: 'configure',
          toolName: 'gateway_save_logical_device',
          action: deviceId ? 'update' : 'create',
          summary: `${deviceId ? `更新逻辑设备 #${deviceId}` : `在节点 #${nodeId} 新建逻辑设备`}（${body.name}）`,
          call: async (client) => {
            const update = deviceId ? await prepareUpdate(deviceId, version, body,
              ['collectionIntervalMilliseconds', 'isEnabled', 'pluginConfiguration', 'description'],
              () => client.getLogicalDevice(nodeId, deviceId)) : undefined;
            const input = update?.body ?? body;
            const mode = await nodeSchedule(client, nodeId);
            if (input.collectionIntervalMilliseconds != null) requireDevicePolling(mode);
            if (mode === 'device' && !intervalSchema.safeParse(input.collectionIntervalMilliseconds).success) {
              throw new Error('设备级轮询必须提供 1000～86400000 毫秒的设备采集周期');
            }
            if (!deviceId || !update) return client.createLogicalDevice(nodeId, {
              isEnabled: true, ...body, collectionIntervalMilliseconds: body.collectionIntervalMilliseconds ?? null,
            });
            return client.updateLogicalDevice(nodeId, deviceId, { ...input, version: update.version });
          },
        }),
    }),

    defineGatewayTool({
      name: 'gateway_save_points',
      title: '保存采集点位',
      description: '在指定逻辑设备下创建单个点位、批量创建点位（1-1000 个）或更新单个点位。',
      minScope: 'configure',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        target: targetSchema,
        nodeId: z.number().int().positive(),
        deviceId: z.number().int().positive(),
        mode: z.enum(['createOne', 'batchCreate', 'updateOne']),
        pointId: z.number().int().positive().optional().describe('mode=updateOne 时必填'),
        version: z.number().int().nonnegative().optional(),
        point: PointPayloadSchema.optional().describe('mode=createOne 或 updateOne 时必填'),
        points: z.array(PointPayloadSchema).min(1).max(1000).optional().describe('mode=batchCreate 时必填'),
      },
      execute: ({ target, nodeId, deviceId, mode, pointId, version, point, points }, context) =>
        runAuditedGatewayWrite(deps, context, {
          target,
          requiredScope: 'configure',
          toolName: 'gateway_save_points',
          action: mode,
          summary:
            mode === 'batchCreate'
              ? `在设备 #${deviceId} 批量创建 ${points?.length ?? 0} 个点位`
              : `${mode === 'updateOne' ? `更新点位 #${pointId}` : `在设备 #${deviceId} 新建点位`}（${point?.name ?? ''}）`,
          call: async (client) => {
            if (mode === 'batchCreate') {
              if (!points?.length) throw new Error('批量建点必须提供 points 数组');
              return client.batchCreatePoints(nodeId, deviceId, points.map(p => ({ ...newPointDefaults, ...p })));
            }
            if (!point) throw new Error('必须提供 point 配置');
            if (mode === 'createOne') {
              return client.createPoint(nodeId, deviceId, { ...newPointDefaults, ...point });
            }
            if (!pointId) throw new Error('更新点位必须提供 pointId');
            const update = await prepareUpdate(pointId, version, point, Object.keys(PointPayloadSchema.shape),
              () => client.getPoint(pointId));
            return client.updatePoint(nodeId, deviceId, pointId, { ...update.body, version: update.version });
          },
        }),
    }),

    defineGatewayTool({
      name: 'gateway_control_southbound',
      title: '启停南向节点或逻辑设备',
      description: '启动或停止南向节点或逻辑设备。start 仅需 configure 权限；stop 会中断现场采集，需要 full 权限且需人工确认。',
      minScope: 'configure',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      inputSchema: {
        target: targetSchema,
        objectType: z.enum(['node', 'device']),
        action: z.enum(['start', 'stop']),
        nodeId: z.number().int().positive(),
        deviceId: z.number().int().positive().optional().describe('objectType=device 时必填'),
        version: z.number().int().nonnegative().optional(),
      },
      isHighRisk: (input) => input.action === 'stop',
      buildApprovalReason: async (input) => {
        let gatewayName = input.target ?? '默认网关';
        let label = input.objectType === 'node' ? `南向节点 #${input.nodeId}` : `逻辑设备 #${input.deviceId}`;
        try {
          const resolved = await deps.resolver.resolve(input.target);
          gatewayName = resolved.name;
          if (input.objectType === 'node') {
            const node = (await resolved.call((c) => c.getSouthboundNode(input.nodeId))) as { name?: string };
            if (node.name) label = `南向节点「${node.name}」`;
          } else if (input.deviceId) {
            const device = (await resolved.call((c) => c.getLogicalDevice(input.nodeId, input.deviceId!))) as {
              name?: string;
            };
            if (device.name) label = `逻辑设备「${device.name}」`;
          }
        } catch {
          // 预查失败保留基础编号提示
        }
        return `即将在网关「${gatewayName}」停止运行中的${label}，停止后将中断相关现场数据采集，请确认是否继续。`;
      },
      execute: ({ target, objectType, action, nodeId, deviceId, version }, context) =>
        runAuditedGatewayWrite(deps, context, {
          target,
          requiredScope: action === 'stop' ? 'full' : 'configure',
          toolName: 'gateway_control_southbound',
          action: `${objectType}.${action}`,
          summary: `${action === 'start' ? '启动' : '停止'}${objectType === 'node' ? `南向节点 #${nodeId}` : `逻辑设备 #${deviceId}`}`,
          call: async (client) => {
            if (objectType === 'node') {
              const ver = await resolveVersion(version, () => client.getSouthboundNode(nodeId));
              return action === 'start' ? client.startSouthboundNode(nodeId, ver) : client.stopSouthboundNode(nodeId, ver);
            }
            if (!deviceId) throw new Error('操作逻辑设备必须提供 deviceId');
            const ver = await resolveVersion(version, () => client.getLogicalDevice(nodeId, deviceId));
            return action === 'start'
              ? client.startLogicalDevice(nodeId, deviceId, ver)
              : client.stopLogicalDevice(nodeId, deviceId, ver);
          },
        }),
    }),

    defineGatewayTool({
      name: 'gateway_delete_southbound',
      title: '删除南向配置对象',
      description: '删除南向节点、逻辑设备或点位（不可逆操作，需要 full 权限且强制人工确认）。',
      minScope: 'full',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      inputSchema: {
        target: targetSchema,
        objectType: z.enum(['node', 'device', 'point']),
        nodeId: z.number().int().positive(),
        deviceId: z.number().int().positive().optional().describe('objectType 为 device 或 point 时必填'),
        pointId: z.number().int().positive().optional().describe('objectType=point 时必填'),
        version: z.number().int().nonnegative().optional(),
      },
      isHighRisk: () => true,
      buildApprovalReason: async (input) => {
        let gatewayName = input.target ?? '默认网关';
        let summary =
          input.objectType === 'node'
            ? `南向节点 #${input.nodeId}`
            : input.objectType === 'device'
              ? `逻辑设备 #${input.deviceId}`
              : `点位 #${input.pointId}`;
        let impactHint = '';
        try {
          const resolved = await deps.resolver.resolve(input.target);
          gatewayName = resolved.name;
          if (input.objectType === 'node') {
            const [node, impact] = (await Promise.all([
              resolved.call((c) => c.getSouthboundNode(input.nodeId)),
              resolved.call((c) => c.southboundNodeDeletionImpact(input.nodeId)),
            ])) as [
              { name?: string },
              { logicalDeviceCount?: number; pointCount?: number; memoryVariableCount?: number; subscriptionCount?: number; canDelete?: boolean },
            ];
            if (node.name) summary = `南向节点「${node.name}」`;
            impactHint = `删除影响：逻辑设备 ${impact.logicalDeviceCount ?? 0} 台、点位 ${impact.pointCount ?? 0} 个、内存变量 ${impact.memoryVariableCount ?? 0} 个、北向订阅 ${impact.subscriptionCount ?? 0} 条${impact.canDelete === false ? '（存在引用，网关将拒绝删除）' : ''}。`;
          } else if (input.objectType === 'device' && input.deviceId) {
            const [device, impact] = (await Promise.all([
              resolved.call((c) => c.getLogicalDevice(input.nodeId, input.deviceId!)),
              resolved.call((c) => c.logicalDeviceDeletionImpact(input.nodeId, input.deviceId!)),
            ])) as [
              { name?: string },
              { pointCount?: number; memoryVariableCount?: number; subscriptionCount?: number; canDelete?: boolean },
            ];
            if (device.name) summary = `逻辑设备「${device.name}」`;
            impactHint = `删除影响：点位 ${impact.pointCount ?? 0} 个、内存变量 ${impact.memoryVariableCount ?? 0} 个、北向订阅 ${impact.subscriptionCount ?? 0} 条${impact.canDelete === false ? '（存在订阅引用，无法删除）' : ''}。`;
          } else if (input.objectType === 'point' && input.pointId) {
            const point = (await resolved.call((c) => c.getPoint(input.pointId!))) as { name?: string };
            if (point.name) summary = `点位「${point.name}」`;
          }
        } catch {
          // 预查失败不阻碍生成确认提示
        }
        return `即将在网关「${gatewayName}」永久删除${summary}（不可恢复）。${impactHint}请确认是否执行删除。`;
      },
      execute: ({ target, objectType, nodeId, deviceId, pointId, version }, context) =>
        runAuditedGatewayWrite(deps, context, {
          target,
          requiredScope: 'full',
          toolName: 'gateway_delete_southbound',
          action: `delete.${objectType}`,
          summary:
            objectType === 'node'
              ? `删除南向节点 #${nodeId}`
              : objectType === 'device'
                ? `删除逻辑设备 #${deviceId}`
                : `删除点位 #${pointId}`,
          call: async (client) => {
            if (objectType === 'node') {
              const ver = await resolveVersion(version, () => client.getSouthboundNode(nodeId));
              return client.deleteSouthboundNode(nodeId, ver);
            }
            if (!deviceId) throw new Error('必须提供 deviceId');
            if (objectType === 'device') {
              const ver = await resolveVersion(version, () => client.getLogicalDevice(nodeId, deviceId));
              return client.deleteLogicalDevice(nodeId, deviceId, ver);
            }
            if (!pointId) throw new Error('删除点位必须提供 pointId');
            const ver = await resolveVersion(version, () => client.getPoint(pointId));
            return client.deletePoint(nodeId, deviceId, pointId, ver);
          },
        }),
    }),

    defineGatewayTool({
      name: 'gateway_write_point',
      title: '向现场设备写入点位',
      description: '向现场真实设备测试写入单个点位，按协议写入确认返回并触发后台异步回采（高风险物理写入，需要 full 权限且强制人工确认）。',
      minScope: 'full',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      inputSchema: {
        target: targetSchema,
        pointId: z.number().int().positive(),
        value: z.union([z.number(), z.string(), z.boolean()]).describe('待写入的业务值'),
        version: z.number().int().nonnegative().optional(),
      },
      isHighRisk: () => true,
      buildApprovalReason: async (input) => {
        let gatewayName = input.target ?? '默认网关';
        let detail = `点位 #${input.pointId}`;
        try {
          const resolved = await deps.resolver.resolve(input.target);
          gatewayName = resolved.name;
          const point = (await resolved.call((c) => c.getPoint(input.pointId))) as {
            name?: string;
            address?: string;
            dataType?: string;
            unit?: string | null;
          };
          const name = point.name ?? `#${input.pointId}`;
          const meta = [point.dataType, point.address, point.unit].filter(Boolean).join(' / ');
          detail = meta ? `点位「${name}」（${meta}）` : `点位「${name}」`;
        } catch {
          // 预查失败保留基础提示
        }
        return `即将在网关「${gatewayName}」向真实设备写入 ${detail}，写入业务值：${JSON.stringify(input.value)}。该操作会直接作用于现场设备，请确认是否继续。`;
      },
      execute: ({ target, pointId, value, version }, context) =>
        runAuditedGatewayWrite(deps, context, {
          target,
          requiredScope: 'full',
          toolName: 'gateway_write_point',
          action: 'testWrite',
          summary: `向点位 #${pointId} 写入值 ${JSON.stringify(value)}`,
          call: async (client) => {
            const ver = await resolveVersion(version, () => client.getPoint(pointId));
            return client.testWritePoint(pointId, { value, confirmed: true, version: ver });
          },
        }),
    }),
  ];
}
