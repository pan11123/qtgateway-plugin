import { z } from 'zod';
import {
  defineGatewayTool,
  PluginConfigurationSchema,
  resolveVersion,
  runAuditedGatewayWrite,
  runGatewayRead,
  targetSchema,
  type GatewayToolDeps,
  type McpToolDefinition,
} from './helpers.js';

/**
 * 构建北向应用与逻辑设备订阅工具（5 个）。
 *
 * @param deps 目标网关解析器与可选审计依赖
 * @returns 工具定义数组
 */
export function createNorthboundToolDefinitions(deps: GatewayToolDeps): McpToolDefinition[] {
  return [
    defineGatewayTool({
      name: 'gateway_query_northbound',
      title: '查询北向应用与订阅',
      description: '查询网关北向应用列表/详情、可订阅的南向逻辑设备选项、以及北向应用的设备订阅列表。',
      minScope: 'readOnly',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        target: targetSchema,
        resource: z.enum(['applications', 'applicationDetail', 'subscriptionOptions', 'subscriptions', 'subscriptionDetail']),
        applicationId: z.number().int().positive().optional(),
        subscriptionId: z.number().int().positive().optional(),
        keyword: z.string().optional(),
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(1).max(200).default(50),
      },
      execute: ({ target, resource, applicationId, subscriptionId, keyword, page, pageSize }) =>
        runGatewayRead(deps, target, (client) => {
          switch (resource) {
            case 'applications':
              return client.northboundApplications({ keyword, page, pageSize });
            case 'applicationDetail':
              if (!applicationId) throw new Error('必须提供 applicationId');
              return client.getNorthboundApplication(applicationId);
            case 'subscriptionOptions':
              return client.subscriptionLogicalDevices();
            case 'subscriptions':
              if (!applicationId) throw new Error('必须提供 applicationId');
              return client.northboundSubscriptions(applicationId, { page, pageSize });
            case 'subscriptionDetail':
              if (!applicationId || !subscriptionId) throw new Error('必须提供 applicationId 与 subscriptionId');
              return client.getNorthboundSubscription(applicationId, subscriptionId);
          }
        }),
    }),

    defineGatewayTool({
      name: 'gateway_save_northbound_application',
      title: '保存北向应用',
      description: '创建或修改北向应用；修改时可传入 clearPassword=true 清除密码。',
      minScope: 'configure',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        target: targetSchema,
        applicationId: z.number().int().positive().optional().describe('传入时为修改，省略为新建'),
        name: z.string().min(1),
        description: z.string().nullable().optional(),
        pluginConfiguration: PluginConfigurationSchema,
        clearPassword: z.boolean().default(false),
        version: z.number().int().nonnegative().optional(),
      },
      execute: ({ target, applicationId, name, description, pluginConfiguration, clearPassword, version }, context) =>
        runAuditedGatewayWrite(deps, context, {
          target,
          requiredScope: 'configure',
          toolName: 'gateway_save_northbound_application',
          action: applicationId ? 'update' : 'create',
          summary: `${applicationId ? `更新北向应用 #${applicationId}` : '新建北向应用'}（${name}）`,
          call: async (client) => {
            if (!applicationId) {
              return client.createNorthboundApplication({ name, description: description ?? null, pluginConfiguration });
            }
            const ver = await resolveVersion(version, () => client.getNorthboundApplication(applicationId));
            return client.updateNorthboundApplication(applicationId, {
              name,
              description: description ?? null,
              pluginConfiguration,
              clearPassword,
              version: ver,
            });
          },
        }),
    }),

    defineGatewayTool({
      name: 'gateway_save_northbound_subscription',
      title: '保存北向订阅',
      description: '创建/更新单条北向逻辑设备订阅，或按南向节点批量订阅全部设备。',
      minScope: 'configure',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        target: targetSchema,
        applicationId: z.number().int().positive(),
        mode: z.enum(['createOne', 'updateOne', 'subscribeNode']),
        subscriptionId: z.number().int().positive().optional(),
        logicalDeviceId: z.number().int().positive().optional(),
        southboundNodeId: z.number().int().positive().optional(),
        mappingTemplateId: z.number().int().positive(),
        deviceName: z.string().optional().describe('对外设备标识，仅含字母/数字/下划线'),
        isEnabled: z.boolean().default(true),
        version: z.number().int().nonnegative().optional(),
      },
      execute: ({ target, applicationId, mode, subscriptionId, logicalDeviceId, southboundNodeId, mappingTemplateId, deviceName, isEnabled, version }, context) =>
        runAuditedGatewayWrite(deps, context, {
          target,
          requiredScope: 'configure',
          toolName: 'gateway_save_northbound_subscription',
          action: mode,
          summary:
            mode === 'subscribeNode'
              ? `北向应用 #${applicationId} 批量订阅南向节点 #${southboundNodeId}`
              : `${mode === 'updateOne' ? `更新订阅 #${subscriptionId}` : `北向应用 #${applicationId} 新增订阅`}（${deviceName ?? ''}）`,
          call: async (client) => {
            if (mode === 'subscribeNode') {
              if (!southboundNodeId) throw new Error('按节点订阅必须提供 southboundNodeId');
              return client.subscribeNorthboundNode(applicationId, { southboundNodeId, mappingTemplateId });
            }
            if (!logicalDeviceId || !deviceName) {
              throw new Error('单个订阅必须提供 logicalDeviceId 与 deviceName');
            }
            if (mode === 'createOne') {
              return client.createNorthboundSubscription(applicationId, {
                logicalDeviceId,
                mappingTemplateId,
                deviceName,
                isEnabled,
              });
            }
            if (!subscriptionId) throw new Error('更新订阅必须提供 subscriptionId');
            const ver = await resolveVersion(version, () =>
              client.getNorthboundSubscription(applicationId, subscriptionId),
            );
            return client.updateNorthboundSubscription(applicationId, subscriptionId, {
              logicalDeviceId,
              mappingTemplateId,
              deviceName,
              isEnabled,
              version: ver,
            });
          },
        }),
    }),

    defineGatewayTool({
      name: 'gateway_control_northbound',
      title: '启停北向应用',
      description: '启动或停止北向应用。start 仅需 configure 权限；stop 会中断数据上报，需要 full 权限且需人工确认。',
      minScope: 'configure',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      inputSchema: {
        target: targetSchema,
        applicationId: z.number().int().positive(),
        action: z.enum(['start', 'stop']),
        version: z.number().int().nonnegative().optional(),
      },
      isHighRisk: (input) => input.action === 'stop',
      buildApprovalReason: async (input) => {
        let gatewayName = input.target ?? '默认网关';
        let label = `北向应用 #${input.applicationId}`;
        try {
          const resolved = await deps.resolver.resolve(input.target);
          gatewayName = resolved.name;
          const app = (await resolved.call((c) => c.getNorthboundApplication(input.applicationId))) as {
            name?: string;
          };
          if (app.name) label = `北向应用「${app.name}」`;
        } catch {
          // 预查失败保留编号提示
        }
        return `即将在网关「${gatewayName}」停止运行中的${label}，停止后将中断向北向平台的数据上报与命令响应，请确认是否继续。`;
      },
      execute: ({ target, applicationId, action, version }, context) =>
        runAuditedGatewayWrite(deps, context, {
          target,
          requiredScope: action === 'stop' ? 'full' : 'configure',
          toolName: 'gateway_control_northbound',
          action,
          summary: `${action === 'start' ? '启动' : '停止'}北向应用 #${applicationId}`,
          call: async (client) => {
            const ver = await resolveVersion(version, () => client.getNorthboundApplication(applicationId));
            return action === 'start'
              ? client.startNorthboundApplication(applicationId, ver)
              : client.stopNorthboundApplication(applicationId, ver);
          },
        }),
    }),

    defineGatewayTool({
      name: 'gateway_delete_northbound',
      title: '删除北向应用或订阅',
      description: '删除北向应用或逻辑设备订阅（不可逆操作，需要 full 权限且强制人工确认）。',
      minScope: 'full',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      inputSchema: {
        target: targetSchema,
        objectType: z.enum(['application', 'subscription']),
        applicationId: z.number().int().positive(),
        subscriptionId: z.number().int().positive().optional().describe('objectType=subscription 时必填'),
        version: z.number().int().nonnegative().optional(),
      },
      isHighRisk: () => true,
      buildApprovalReason: async (input) => {
        let gatewayName = input.target ?? '默认网关';
        let summary =
          input.objectType === 'application'
            ? `北向应用 #${input.applicationId}`
            : `北向应用 #${input.applicationId} 的订阅 #${input.subscriptionId}`;
        let impactHint = '';
        try {
          const resolved = await deps.resolver.resolve(input.target);
          gatewayName = resolved.name;
          if (input.objectType === 'application') {
            const [app, impact] = (await Promise.all([
              resolved.call((c) => c.getNorthboundApplication(input.applicationId)),
              resolved.call((c) => c.northboundApplicationDeletionImpact(input.applicationId)),
            ])) as [{ name?: string }, { subscriptionCount?: number; canDelete?: boolean }];
            if (app.name) summary = `北向应用「${app.name}」`;
            impactHint = `当前关联订阅 ${impact.subscriptionCount ?? 0} 条${impact.canDelete === false ? '（存在订阅，网关将拒绝删除）' : ''}。`;
          } else if (input.subscriptionId) {
            const sub = (await resolved.call((c) =>
              c.getNorthboundSubscription(input.applicationId, input.subscriptionId!),
            )) as { deviceName?: string };
            if (sub.deviceName) summary = `北向订阅（设备标识 ${sub.deviceName}）`;
          }
        } catch {
          // 预查失败保留基础提示
        }
        return `即将在网关「${gatewayName}」永久删除${summary}（不可恢复）。${impactHint}请确认是否执行删除。`;
      },
      execute: ({ target, objectType, applicationId, subscriptionId, version }, context) =>
        runAuditedGatewayWrite(deps, context, {
          target,
          requiredScope: 'full',
          toolName: 'gateway_delete_northbound',
          action: `delete.${objectType}`,
          summary:
            objectType === 'application'
              ? `删除北向应用 #${applicationId}`
              : `删除北向应用 #${applicationId} 下的订阅 #${subscriptionId}`,
          call: async (client) => {
            if (objectType === 'application') {
              const ver = await resolveVersion(version, () => client.getNorthboundApplication(applicationId));
              return client.deleteNorthboundApplication(applicationId, ver);
            }
            if (!subscriptionId) throw new Error('删除订阅必须提供 subscriptionId');
            const ver = await resolveVersion(version, () =>
              client.getNorthboundSubscription(applicationId, subscriptionId),
            );
            return client.deleteNorthboundSubscription(applicationId, subscriptionId, ver);
          },
        }),
    }),
  ];
}
