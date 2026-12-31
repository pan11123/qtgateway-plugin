import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { GatewayError, type GatewayClient } from '../gateway-client.js';
import { configId, decodeValues, readSubscriptions, subscriptionSchema, templateSchema } from './device-configuration.js';
import { assertScope, defineGatewayTool, formatToolError, runAuditedGatewayWrite, targetSchema, type GatewayToolDeps } from './helpers.js';
import { mapLimited } from './inspection.js';
import { PointPayloadSchema } from './southbound.js';
import { variableField, variableFields } from './variable-template.js';

const identity = { id: configId, version: configId };
const subscriptionFields = { logicalDeviceId: configId, mappingTemplateId: configId, deviceName: z.string().min(1), isEnabled: z.boolean() };
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const change = z.union([
  z.strictObject({ kind: z.literal('point'), ...identity, nodeId: configId, logicalDeviceId: configId, patch: z.strictObject(PointPayloadSchema.shape).partial() }),
  z.strictObject({ kind: z.literal('variable'), ...identity, logicalDeviceId: configId, patch: z.strictObject(variableFields).partial() }),
  z.strictObject({ kind: z.literal('subscription'), ...identity, applicationId: configId, patch: z.strictObject(subscriptionFields).partial() }),
  z.strictObject({ kind: z.literal('fieldValues'), ...identity, templateId: configId, templateVersion: configId,
    valueMappings: z.array(z.strictObject({ southboundValue: scalar, northboundValue: scalar })) }),
  z.strictObject({ kind: z.literal('stopDevice'), ...identity, nodeId: configId }),
  z.strictObject({ kind: z.literal('stopNode'), ...identity }),
  z.strictObject({ kind: z.literal('stopApplication'), ...identity }),
]);
type Change = z.infer<typeof change>;
type Row = Record<string, unknown>;
type Plan = { diff: Row; label: string; affectedSubscriptionIds?: number[]; write: (client: GatewayClient) => Promise<unknown> };

function disables(item: Change) {
  return item.kind.startsWith('stop') || ('patch' in item && item.patch.isEnabled === false);
}

function checkVersion(item: Change, row: Row) {
  if (row.id !== item.id || row.version !== item.version)
    throw new GatewayError(409, 'VERSION_CONFLICT', `${item.kind} #${item.id} 标识或版本不符，请重新查询`, null, null);
}

function difference(before: Row, changes: Row) {
  const diff: Row = {};
  for (const [key, after] of Object.entries(changes)) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after)) diff[key] = { before: before[key], after };
  }
  if (!Object.keys(diff).length) throw new Error('清单含未指定改动或与现状相同的对象，请去掉后预览');
  return diff;
}

async function plan(client: GatewayClient, item: Change, subscriptions: Awaited<ReturnType<typeof readSubscriptions>>): Promise<Plan> {
  const { id, version } = item;
  if (item.kind === 'fieldValues') {
    const template = templateSchema.parse(await client.getMappingTemplate(item.templateId));
    if (template.id !== item.templateId || template.version !== item.templateVersion) throw new Error('模板标识或版本不符');
    const field = template.fields.find(f => f.id === id);
    if (!field) throw new Error('字段不属于指定模板');
    checkVersion(item, field);
    if (new Set(item.valueMappings.map(v => v.northboundValue)).size !== item.valueMappings.length) throw new Error('北向枚举值不能重复');
    const expectedValueVersions = Object.fromEntries(field.valueMappings.map(v => [v.id, v.version]));
    return {
      label: template.name + '/' + field.northboundFieldName,
      diff: difference({ valueMappings: decodeValues(field) }, { valueMappings: item.valueMappings }),
      affectedSubscriptionIds: subscriptions.filter(s => s.mappingTemplateId === template.id).map(s => s.id),
      write: c => c.replaceMappingFieldValues(template.id, id, { templateVersion: template.version, version, expectedValueVersions, valueMappings: item.valueMappings }),
    };
  }
  if (item.kind === 'subscription') {
    const s = subscriptionSchema.parse(await client.getNorthboundSubscription(item.applicationId, id));
    checkVersion(item, s);
    if (s.northboundApplicationId !== item.applicationId) throw new Error('订阅归属不符');
    const current = z.object(subscriptionFields).parse(s);
    return { label: s.deviceName, diff: difference(current, item.patch),
      write: c => c.updateNorthboundSubscription(item.applicationId, id, { ...current, ...item.patch, version }) };
  }
  if (item.kind === 'variable' || item.kind === 'point') {
    const row = z.record(z.string(), z.unknown()).parse(await (item.kind === 'point' ? client.getPoint(id) : client.getMemoryVariable(id)));
    checkVersion(item, row);
    if (row.logicalDeviceId !== item.logicalDeviceId) throw new Error('指定对象的设备归属不符');
    const current: Row = {};
    for (const key of Object.keys(item.kind === 'point' ? PointPayloadSchema.shape : variableFields)) {
      current[key] = item.kind === 'point' ? row[key] : variableField(row, key);
      if (current[key] === undefined) throw new Error(`详情缺少 ${key}，无法保留原值`);
    }
    const body = { ...current, ...item.patch };
    return { label: String(row.name), diff: difference(current, item.patch),
      write: c => item.kind === 'point' ? c.updatePoint(item.nodeId, item.logicalDeviceId, id, { ...body, version })
        : c.updateMemoryVariable(id, version, { ...body, logicalDeviceId: item.logicalDeviceId }) };
  }
  const row = await (item.kind === 'stopDevice' ? client.getLogicalDevice(item.nodeId, id)
    : item.kind === 'stopNode' ? client.getSouthboundNode(id) : client.getNorthboundApplication(id)) as Row;
  checkVersion(item, row);
  if (item.kind === 'stopDevice' && row.southboundNodeId !== item.nodeId) throw new Error('设备不属于指定节点');
  if (row.isEnabled !== true) throw new Error('对象未启用，请核对停用清单');
  return { label: String(row.name), diff: difference(row, { isEnabled: false }),
    write: c => item.kind === 'stopDevice' ? c.stopLogicalDevice(item.nodeId, id, version)
      : item.kind === 'stopNode' ? c.stopSouthboundNode(id, version) : c.stopNorthboundApplication(id, version) };
}

// HTTP 每次请求创建新的 MCP Server，按解析器隔离短期预览。仅重放已预览的写入正文，绝不重新获取版本覆盖它。
type Preview = { key: string; plans: Plan[]; expires: number };
const previews = new WeakMap<GatewayToolDeps['resolver'], Map<string, Preview>>();

export function changeListTool(deps: GatewayToolDeps) {
  const pending = previews.get(deps.resolver) ?? new Map<string, Preview>();
  previews.set(deps.resolver, pending);
  return defineGatewayTool({
    name: 'gateway_batch_update_configuration', title: '预览和逐项更新配置',
    description: '默认只预览。核对差异、影响范围和版本后用原 items、previewId 及 mode=apply 提交。id 是对象主键，fieldValues 使用字段 ID 和版本，整体替换该字段的值映射。停用需 full 和人工确认。首个失败后停止，已成功项不回滚。',
    minScope: 'configure', annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    inputSchema: { target: targetSchema, items: z.array(change).min(1).max(1000), mode: z.enum(['preview', 'apply']).default('preview'), previewId: z.string().optional() },
    isHighRisk: input => input.mode === 'apply' && input.items.some(disables),
    buildApprovalReason: async input => `网关「${input.target ?? '默认网关'}」将按预览修改 ${input.items.length} 项，包含停用 ${input.items.filter(disables).map(i => i.kind + '#' + i.id).join('、')}，可能中断采集或上报。`,
    execute: async ({ target, items, mode, previewId }, context) => {
      try {
        const resolved = await deps.resolver.resolve(target);
        const key = JSON.stringify([resolved.id, items]);
        for (const [token, value] of pending) if (value.expires <= Date.now()) pending.delete(token);
        if (mode === 'preview') {
          const ids = items.map(i => i.kind === 'fieldValues' ? 'template:' + i.templateId : i.kind + ':' + i.id);
          if (new Set(ids).size !== ids.length) throw new Error('对象重复，每个模板每次只能修改一个字段');
          const plans = await resolved.call(async client => {
            const owners = new Map<number, number>();
            for (const item of items) {
              if (item.kind !== 'point') continue;
              if (owners.has(item.logicalDeviceId) && owners.get(item.logicalDeviceId) !== item.nodeId)
                throw new Error('同一设备不能属于多个节点');
              owners.set(item.logicalDeviceId, item.nodeId);
            }
            await mapLimited([...owners], async ([deviceId, nodeId]) => {
              const owner = await client.getLogicalDevice(nodeId, deviceId) as Row;
              if (owner.id !== deviceId || owner.southboundNodeId !== nodeId) throw new Error('设备不属于指定节点');
            });
            const subscriptions = items.some(i => i.kind === 'fieldValues') ? await readSubscriptions(client) : [];
            return mapLimited(items, item => plan(client, item, subscriptions));
          });
          const token = randomUUID();
          if (pending.size >= 32) pending.delete(pending.keys().next().value!);
          pending.set(token, { key, plans, expires: Date.now() + 600000 });
          return { mode, previewId: token, gatewayName: resolved.name, items: plans.map(({ write, ...p }, i) => ({ ...items[i], ...p })) };
        }
        const preview = previewId && pending.get(previewId);
        if (!preview || preview.key !== key) throw new Error('网关或清单与预览不符，或预览已失效，请重新预览');
        const requiredScope = items.some(disables) ? 'full' : 'configure';
        assertScope(context.scope, requiredScope, '应用配置清单');
        pending.delete(previewId!);
        const results: Row[] = [];
        let failed = false;
        for (const [i, item] of items.entries()) {
          const { id, kind } = item;
          if (failed) { results.push({ id, kind, status: 'unexecuted' }); continue; }
          const entry = preview.plans[i]!;
          const result = await runAuditedGatewayWrite({ ...deps, resolver: { resolve: async () => resolved } }, context, {
            target, requiredScope, toolName: 'gateway_batch_update_configuration', action: kind,
            summary: `按清单修改 ${kind} #${id}（${entry.label}）`, call: async client => {
              const response = await entry.write(client) as Row;
              const saved = kind === 'subscription' ? response?.subscription as Row : response;
              if (kind === 'stopNode') {
                if (saved?.nodeId !== id || saved.desiredEnabled !== false) throw new Error('节点停用状态未确认，请回查，勿重复提交');
                return { desiredEnabled: false };
              }
              if (saved?.id !== id || typeof saved.version !== 'number' || saved.version <= item.version ||
                  (disables(item) && saved.isEnabled !== false))
                throw new Error('写入已提交但返回标识、版本或停用状态不符，请回查，勿重复提交');
              return { version: saved.version, missingFieldNames: response.missingFieldNames };
            },
          });
          failed = !result.ok;
          results.push(result.ok ? { id, kind, status: 'succeeded', ...result.data as Row } : { id, kind, status: 'failed', code: result.code, error: result.error });
        }
        const successCount = results.filter(r => r.status === 'succeeded').length;
        return { ok: !failed, gatewayName: resolved.name, items: results, successCount, failureCount: Number(failed),
          unexecutedCount: items.length - successCount - Number(failed), ...(failed && { error: '清单执行中止，请回查各项结果' }) };
      } catch (e) {
        return formatToolError(e);
      }
    },
  });
}
