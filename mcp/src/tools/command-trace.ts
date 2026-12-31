import { z } from 'zod';
import type { GatewayClient } from '../gateway-client.js';
import { readConfiguration, type Configuration } from './device-configuration.js';
import { defineGatewayTool, runGatewayRead, targetSchema, type GatewayToolDeps } from './helpers.js';
import { readSamples } from './history-comparison.js';
import { allRows, mapLimited } from './inspection.js';
import { diagnostics } from './log-analysis.js';

const commandRecord = z.object({
  commandId: z.string(), correlationId: z.string().nullish(), source: z.string(), targetType: z.string(), targetId: z.string(),
  requestedAtUtc: z.string(), completedAtUtc: z.string().nullish(), operation: z.string(), status: z.string(),
  requestJson: z.string().nullish(), responseJson: z.string().nullish(), resultJson: z.string().nullish(),
  mqttExchange: z.object({
    applicationId: z.number().nullish(), commandId: z.string().nullish(), outboundPublished: z.boolean().nullish(),
    outboundPublishedAtUtc: z.string().nullish(),
  }).nullish(),
});

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function parseMessage(json?: string | null) {
  if (!json) return {};
  try {
    const raw = JSON.parse(json);
    return asObject(Array.isArray(raw) && raw.length === 1 ? raw[0] : raw);
  } catch {
    return {};
  }
}

const sensitive = /password|passwd|secret|token|credential|authorization|api[_-]?key|密码|凭据/i;
const isScalar = (v: unknown) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

function currentTargets(data: Configuration, applicationId: number, request: Record<string, unknown>) {
  const subscription = data.subscriptions.find(s => s.northboundApplicationId === applicationId && s.deviceName === request.deviceName);
  const params = asObject(request.params);
  return (subscription?.fields ?? []).flatMap(f => {
    const field = f.northboundFieldName;
    const requested = params[field];
    if (!f.allowControl || sensitive.test(field) || sensitive.test(f.southboundPointName) || !Object.hasOwn(params, field) || !isScalar(requested)) return [];
    const mapped = f.valueMappings.length ? f.valueMappings.find(m => m.northboundValue === requested)?.southboundValue : requested;
    const variable = f.sourceType === 'memoryVariable' ? data.variables.find(v => v.id === f.sourceId) : undefined;
    const matches = variable?.controlTargets.filter(t => t.passThrough || t.variableValue === mapped);
    const control = matches?.length === 1 ? matches[0] : undefined;
    const commandPointId = !isScalar(mapped) ? null : f.sourceType === 'point' ? f.sourceId : control?.commandPointId;
    const point = data.items.find(p => p.id === commandPointId);
    const feedbackPoint = variable ? data.items.find(p => p.id === variable.statePointId) : point;
    return [{ field, requested, mapped: mapped ?? null, commandPointId: commandPointId ?? null,
      writeValue: point ? (control && !control.passThrough ? control.writeValue : mapped) : null,
      address: point?.address, confirmation: point?.confirmation, statePointId: feedbackPoint?.id,
      variableName: variable?.name, statePointName: feedbackPoint?.readEnabled ? feedbackPoint.name : undefined }];
  });
}

async function traceOne(client: GatewayClient, row: z.infer<typeof commandRecord>, data: Configuration | undefined,
  applicationId: number, logicalDeviceId: number, followUpSeconds: number) {
  const gaps: string[] = [];
  const request = parseMessage(row.requestJson);
  const reply = parseMessage(row.responseJson);
  const fields = data && row.operation === 'control' ? currentTargets(data, applicationId, request) : [];
  if (!data) gaps.push('无法取得当前配置，不能核实字段和命令点');
  else if (!fields.length || fields.length < Object.keys(asObject(request.params)).length)
    gaps.push('仅展示能按当前订阅匹配的非敏感控制字段，其他字段无法核实');
  const result = parseMessage(row.resultJson);
  const published = row.mqttExchange?.outboundPublished ?? (result.ResponsePublished === true ? true : undefined);
  const replySuccess = typeof reply.success === 'boolean' ? reply.success : null;
  if (typeof published !== 'boolean') gaps.push('缺少 MQTT 回复发布证据');
  const start = Date.parse(row.completedAtUtc ?? row.requestedAtUtc);
  const end = start + followUpSeconds * 1000;
  const window = { fromUtc: new Date(start).toISOString(), toUtc: new Date(end).toISOString() };
  const nodeId = data?.devices[0]?.nodeId;
  // HTTP 插件只在节点的 http.write 记录业务应答。接口返回 200、渲染回复或命令受理都不能替代这条证据。
  const logs = nodeId && fields.length ? await diagnostics(client, {
    kind: 'SouthboundNode', targetId: nodeId, commandId: row.commandId, fromUtc: row.requestedAtUtc, toUtc: window.toUtc,
  }).catch(() => { gaps.push('节点诊断不可用或扫描不完整'); return []; }) : [];
  const sources = fields.flatMap(f => [
    ...(f.variableName ? [{ logicalDeviceId, pointName: f.variableName, sourceType: 'memoryVariable' as const }] : []),
    ...(f.statePointName ? [{ logicalDeviceId, pointName: f.statePointName, sourceType: 'point' as const }] : []),
  ]);
  const samples = sources.length ? await readSamples(client, logicalDeviceId, window, sources)
    .catch(() => { gaps.push('后续历史不可用或分页不完整'); return undefined; }) : undefined;
  return {
    gatewayCommandId: row.commandId, correlationId: row.correlationId, requestedAtUtc: row.requestedAtUtc, completedAtUtc: row.completedAtUtc,
    operation: row.operation, status: row.status, mqttReply: published === true ? 'published' : published === false ? 'failed' : 'unknown',
    publishedAtUtc: row.mqttExchange?.outboundPublishedAtUtc, replySuccess, gaps, followUp: window,
    fields: fields.map(f => {
      const evidence = logs.filter(l => l.commandId === row.commandId && l.targetId === nodeId && l.action === 'http.write' &&
        f.commandPointId && l.message.startsWith(f.commandPointId + ' '));
      const ack = evidence.length === 1 ? evidence[0] : undefined;
      const manufacturerAck = ack?.succeeded === true && ack.message === f.commandPointId + ' 已应答' ? 'accepted' : 'unknown';
      function latestSample(key: string) {
        const latest = samples?.get(key)?.findLast(s => s.value !== null && s.time > start && s.time <= end);
        return latest ? { source: key, value: latest.value, sampledAt: new Date(latest.time) } : null;
      }
      // 状态点可能经过表达式换算，不能直接和变量值比较。
      const stateSample = f.statePointName ? latestSample('point:' + f.statePointName) : null;
      const latest = f.variableName ? latestSample('memoryVariable:' + f.variableName) : stateSample;
      const comparable = latest && isScalar(f.mapped) && typeof latest.value === typeof f.mapped;
      return { ...f, manufacturerAck, manufacturerAtUtc: ack?.occurredAtUtc, stateSample,
        feedback: { status: comparable ? (latest.value === f.mapped ? 'matches' : 'mismatch') : 'unknown',
          sampledAt: latest?.sampledAt ?? null, value: latest?.value, source: latest?.source } };
    }),
  };
}

export function commandTraceTool(deps: GatewayToolDeps) {
  return defineGatewayTool({
    name: 'gateway_trace_command', title: '追踪北向命令与后续反馈',
    description: '按应用和逻辑设备精确关联平台 commandId（默认）或网关内部命令编号，分别列出当前配置换算、HTTP 厂家业务应答、MQTT 回复发布和后续历史。只读，不重放。',
    minScope: 'readOnly', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      target: targetSchema, applicationId: z.number().int().positive(), logicalDeviceId: z.number().int().positive(),
      commandId: z.string().min(1), idType: z.enum(['platform', 'gateway']).default('platform'),
      followUpSeconds: z.number().int().min(1).max(86400).default(300),
    },
    execute: ({ target, applicationId, logicalDeviceId, commandId, idType, followUpSeconds }) => runGatewayRead(deps, target, async client => {
      const query = idType === 'gateway' ? { commandId } : { correlationId: commandId };
      const rows = await allRows((page, pageSize) => client.commandLogs({
        ...query, targetType: 'LogicalDevice', targetId: logicalDeviceId, page, pageSize,
      }), commandRecord, r => r.commandId + '/' + r.targetId);
      const matches = rows.filter(r => r.source === 'northbound' && r.targetType === 'LogicalDevice' && r.targetId === String(logicalDeviceId)
        && r.mqttExchange?.applicationId === applicationId && (!r.mqttExchange.commandId || r.mqttExchange.commandId === r.commandId)
        && (idType === 'gateway' ? r.commandId === commandId : r.correlationId === commandId));
      const config = matches.length ? await readConfiguration(client, { logicalDeviceIds: [logicalDeviceId] }).catch(() => undefined) : undefined;
      return { applicationId, logicalDeviceId, commandId, association: matches.length ? 'matched' : 'unknown',
        note: '字段换算和控制目标依据当前配置，写入值为点位变换前的业务值。后续反馈仅说明采样时状态，缺少证据时无法确认实际动作。',
        items: await mapLimited(matches, row => traceOne(client, row, config, applicationId, logicalDeviceId, followUpSeconds)) };
    }),
  });
}
