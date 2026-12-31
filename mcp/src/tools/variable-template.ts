import { z } from 'zod';
import {
  defineGatewayTool,
  prepareUpdate,
  resolveVersion,
  runAuditedGatewayWrite,
  runGatewayRead,
  targetSchema,
  type GatewayToolDeps,
  type McpToolDefinition,
} from './helpers.js';
import { configPageDetailSchema, pageView } from './inspection.js';

const ControlTargetSchema = z.object({
  commandPointId: z.number().int().positive(),
  passThrough: z.boolean().optional().describe('原值透传时设为 true，单独选择一个命令点位，省略 variableValue 和 writeValue'),
  variableValue: z.unknown().optional(),
  writeValue: z.unknown().optional(),
});

export const variableFields = {
  name: z.string().min(1),
  dataType: z
    .enum(['boolean', 'int16', 'uint16', 'int32', 'uint32', 'int64', 'uint64', 'float', 'double', 'string'])
    .optional(),
  updateMode: z.enum(['change', 'interval', 'intervalOrChange']).optional(),
  intervalMilliseconds: z.number().int().min(100).max(86_400_000).nullable().optional(),
  expression: z.string().optional(),
  isEnabled: z.boolean().optional(),
  historyEnabled: z.boolean().optional(),
  unit: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  statePointId: z.number().int().positive().nullable().optional(),
  controlTargets: z.array(ControlTargetSchema).optional(),
};

// 详情以 JSON 字符串返回，写入接口接收原始 JSON 值，避免把布尔值、数字等二次编码为文本。
function storedJson(value: unknown): unknown {
  if (typeof value !== 'string') throw new Error('网关未返回原 JSON 配置，已取消更新');
  return JSON.parse(value);
}

export function variableField(row: Record<string, unknown>, key: string) {
  if (key !== 'controlTargets') return row[key];
  const targets = z.array(z.object({
    commandPointId: z.number().int().positive(), passThrough: z.boolean().optional(),
    variableValueJson: z.string().nullish(), writeValueJson: z.string().nullish(),
  })).parse(row.controlTargets);
  return targets.map(item => item.passThrough
    ? { commandPointId: item.commandPointId, passThrough: true }
    : {
        commandPointId: item.commandPointId,
        variableValue: storedJson(item.variableValueJson),
        writeValue: storedJson(item.writeValueJson),
      });
}

const MappingFieldSchema = z.object({
  southboundPointName: z.string().min(1),
  northboundFieldName: z.string().min(1),
  allowReporting: z.boolean().default(true),
  allowControl: z.boolean().default(false),
  sourceType: z.enum(['point', 'memoryVariable']).default('point'),
  valueMappings: z
    .array(
      z.object({
        southboundValue: z.unknown(),
        northboundValue: z.unknown(),
      }),
    )
    .default([]),
});

/**
 * 构建内存变量与字段映射模板工具（6 个）。
 *
 * @param deps 目标网关解析器与可选审计依赖
 * @returns 工具定义数组
 */
export function createVariableAndTemplateToolDefinitions(deps: GatewayToolDeps): McpToolDefinition[] {
  return [
    defineGatewayTool({
      name: 'gateway_query_memory_variables',
      title: '查询内存变量',
      description: '查询网关内存变量列表或单个内存变量详情（含依赖点位与控制目标）。',
      minScope: 'readOnly',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        target: targetSchema,
        detail: configPageDetailSchema,
        id: z.number().int().positive().optional().describe('传入时读取详情；省略时列表查询'),
        logicalDeviceId: z.number().int().positive().optional(),
        keyword: z.string().optional(),
        isEnabled: z.boolean().optional(),
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(1).max(200).default(50),
      },
      execute: ({ target, detail, id, logicalDeviceId, keyword, isEnabled, page, pageSize }) =>
        runGatewayRead(deps, target, (client) =>
          id
            ? client.getMemoryVariable(id)
            : client.memoryVariables({ logicalDeviceId, keyword, isEnabled, page, pageSize }),
        ).then(result => pageView(result, detail)),
    }),

    defineGatewayTool({
      name: 'gateway_save_memory_variable',
      title: '保存内存变量',
      description: '创建或更新内存变量。省略 controlTargets 保留原目标，传入数组整体替换，空数组清空。原值透传使用单个 passThrough 目标，HTTP 只写点可将 statePointId 设为 null，按厂家应答确认。',
      minScope: 'configure',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        target: targetSchema,
        id: z.number().int().positive().optional().describe('传入时为修改，省略为新建'),
        logicalDeviceId: z.number().int().positive(),
        ...variableFields,
        version: z.number().int().nonnegative().optional(),
      },
      execute: ({ target, id, version, ...body }, context) =>
        runAuditedGatewayWrite(deps, context, {
          target,
          requiredScope: 'configure',
          toolName: 'gateway_save_memory_variable',
          action: id ? 'update' : 'create',
          summary: `${id ? `更新内存变量 #${id}` : '新建内存变量'}（${body.name}）`,
          call: async (client) => {
            const defaults = {
              dataType: 'double', updateMode: 'change', expression: '', isEnabled: true, historyEnabled: false,
              intervalMilliseconds: null, unit: null, description: null, statePointId: null, controlTargets: [],
            };
            if (!id) {
              return client.createMemoryVariable({ ...defaults, ...body });
            }
            const update = await prepareUpdate(id, version, body, Object.keys(defaults),
              () => client.getMemoryVariable(id), variableField);
            // QtGateway 的更新内存变量接口把 version 放在查询串
            return client.updateMemoryVariable(id, update.version, update.body);
          },
        }),
    }),

    defineGatewayTool({
      name: 'gateway_delete_memory_variable',
      title: '删除内存变量',
      description: '删除内存变量（不可逆操作，需要 full 权限且强制人工确认）。',
      minScope: 'full',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      inputSchema: {
        target: targetSchema,
        id: z.number().int().positive(),
        version: z.number().int().nonnegative().optional(),
      },
      isHighRisk: () => true,
      buildApprovalReason: async (input) => {
        let gatewayName = input.target ?? '默认网关';
        let label = `内存变量 #${input.id}`;
        try {
          const resolved = await deps.resolver.resolve(input.target);
          gatewayName = resolved.name;
          const variable = (await resolved.call((c) => c.getMemoryVariable(input.id))) as { name?: string };
          if (variable.name) label = `内存变量「${variable.name}」`;
        } catch {
          // 忽略预查失败
        }
        return `即将在网关「${gatewayName}」永久删除${label}（不可恢复），请确认是否继续。`;
      },
      execute: ({ target, id, version }, context) =>
        runAuditedGatewayWrite(deps, context, {
          target,
          requiredScope: 'full',
          toolName: 'gateway_delete_memory_variable',
          action: 'delete',
          summary: `删除内存变量 #${id}`,
          call: async (client) => {
            const ver = await resolveVersion(version, () => client.getMemoryVariable(id));
            return client.deleteMemoryVariable(id, ver);
          },
        }),
    }),

    defineGatewayTool({
      name: 'gateway_query_mapping_templates',
      title: '查询字段映射模板',
      description: '查询字段映射模板列表或读取单个模板聚合详情（含五类 JSON 模板、字段映射与值映射）。',
      minScope: 'readOnly',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        target: targetSchema,
        detail: configPageDetailSchema,
        templateId: z.number().int().positive().optional(),
        keyword: z.string().optional(),
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(1).max(200).default(50),
      },
      execute: ({ target, detail, templateId, keyword, page, pageSize }) =>
        runGatewayRead(deps, target, (client) =>
          templateId ? client.getMappingTemplate(templateId) : client.mappingTemplates({ keyword, page, pageSize }),
        ).then(result => pageView(result, detail)),
    }),

    defineGatewayTool({
      name: 'gateway_save_mapping_template',
      title: '保存字段映射模板',
      description: '创建或更新字段映射模板。更新时省略 fields 保留字段和值映射，传入时整体替换，空数组表示清空。省略的报文模板保留原值。',
      minScope: 'configure',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        target: targetSchema,
        templateId: z.number().int().positive().optional().describe('传入时更新，省略时新建'),
        name: z.string().min(1).describe('物模型名称（建议中文设备类型名）'),
        description: z.string().nullable().optional(),
        dataTemplate: z.record(z.string(), z.unknown()).optional(),
        controlTemplate: z.record(z.string(), z.unknown()).optional(),
        controlResponseTemplate: z.record(z.string(), z.unknown()).optional(),
        queryTemplate: z.record(z.string(), z.unknown()).optional(),
        queryResponseTemplate: z.record(z.string(), z.unknown()).optional(),
        fields: z.array(MappingFieldSchema).optional(),
        version: z.number().int().nonnegative().optional(),
      },
      execute: ({ target, templateId, version, ...body }, context) =>
        runAuditedGatewayWrite(deps, context, {
          target,
          requiredScope: 'configure',
          toolName: 'gateway_save_mapping_template',
          action: templateId ? 'update' : 'create',
          summary: `${templateId ? `更新字段映射模板 #${templateId}` : '新建字段映射模板'}（${body.name}）`,
          call: async (client) => {
            const defaults = {
              description: null, dataTemplate: {}, controlTemplate: {}, controlResponseTemplate: {},
              queryTemplate: {}, queryResponseTemplate: {},
            };
            if (!templateId) {
              return client.createMappingTemplateDefinition({ ...defaults, fields: [], ...body });
            }
            const update = await prepareUpdate(templateId, version, body, Object.keys(defaults),
              () => client.getMappingTemplate(templateId),
              (row, key) => key === 'description' ? row.description : storedJson(row[key + 'Json']));
            const payload = { ...update.body, version: update.version };
            return body.fields === undefined
              ? client.updateMappingTemplate(templateId, payload)
              : client.updateMappingTemplateDefinition(templateId, payload);
          },
        }),
    }),

    defineGatewayTool({
      name: 'gateway_delete_mapping_template',
      title: '删除字段映射模板',
      description: '删除字段映射模板（不可逆操作，需要 full 权限且强制人工确认）。',
      minScope: 'full',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      inputSchema: {
        target: targetSchema,
        templateId: z.number().int().positive(),
        version: z.number().int().nonnegative().optional(),
      },
      isHighRisk: () => true,
      buildApprovalReason: async (input) => {
        let gatewayName = input.target ?? '默认网关';
        let label = `字段映射模板 #${input.templateId}`;
        try {
          const resolved = await deps.resolver.resolve(input.target);
          gatewayName = resolved.name;
          const tpl = (await resolved.call((c) => c.getMappingTemplate(input.templateId))) as { name?: string };
          if (tpl.name) label = `字段映射模板「${tpl.name}」`;
        } catch {
          // 忽略预查失败
        }
        return `即将在网关「${gatewayName}」永久删除${label}（不可恢复），请确认是否继续。`;
      },
      execute: ({ target, templateId, version }, context) =>
        runAuditedGatewayWrite(deps, context, {
          target,
          requiredScope: 'full',
          toolName: 'gateway_delete_mapping_template',
          action: 'delete',
          summary: `删除字段映射模板 #${templateId}`,
          call: async (client) => {
            const ver = await resolveVersion(version, () => client.getMappingTemplate(templateId));
            return client.deleteMappingTemplate(templateId, ver);
          },
        }),
    }),
  ];
}
