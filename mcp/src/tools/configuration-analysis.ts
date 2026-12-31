import { z } from 'zod';
import { configId, deviceSelection, readConfiguration, type Configuration } from './device-configuration.js';
import { defineGatewayTool, runGatewayRead, targetSchema, type GatewayToolDeps } from './helpers.js';

const readAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };

type Variable = Configuration['variables'][number];

// 依赖表只记录表达式。状态和写入目标属于根变量，不能沿 Var() 传递其他变量的控制权限。
function dependencyPaths(config: Configuration, selected: Set<number>) {
  const variables = new Map(config.variables.map(v => [v.id, v]));
  const points = new Map(config.items.map(p => [p.id, p]));
  const links = config.subscriptions.flatMap(s => s.fields.flatMap(f => f.sourceId === null ? [] : [{
    sourceType: f.sourceType, sourceId: f.sourceId, subscriptionId: s.id, applicationId: s.northboundApplicationId,
    field: f.northboundFieldName, enabled: s.isEnabled && s.applicationEnabled, reporting: f.allowReporting, control: f.allowControl,
  }]));
  function use(kind: 'expression' | 'state' | 'command' | 'subscription', pointId: number, chain: Variable[]) {
    const root = chain[0];
    const p = points.get(pointId)!;
    const subscriptions = links.filter(l => root ? l.sourceType === 'memoryVariable' && l.sourceId === root.id
      : l.sourceType === 'point' && l.sourceId === pointId);
    return { kind, variableIds: chain.map(v => v.id), variableNames: chain.map(v => v.name),
      logicalDeviceId: root?.logicalDeviceId ?? p.logicalDeviceId, crossNode: !!root && p.nodeId !== root.nodeId,
      enabled: chain.every(v => v.isEnabled), historyEnabled: root?.historyEnabled ?? false, subscriptions };
  }
  const byPoint = new Map<number, ReturnType<typeof use>[]>();
  for (const pointId of selected) {
    const direct = use('subscription', pointId, []);
    byPoint.set(pointId, direct.subscriptions.length ? [direct] : []);
  }
  function visit(v: Variable, chain: Variable[]) {
    if (chain.includes(v)) throw new Error(`变量 #${v.id} 存在循环引用，分析不完整`);
    const path = [...chain, v];
    for (const d of v.dependencies) {
      if (d.sourceType === 'point') {
        byPoint.get(d.sourceId)?.push(use('expression', d.sourceId, path));
      } else {
        const source = variables.get(d.sourceId);
        if (!source) throw new Error(`变量 #${v.id} 引用的变量 #${d.sourceId} 缺失，分析不完整`);
        visit(source, path);
      }
    }
  }
  for (const v of variables.values()) {
    visit(v, []);
    if (v.statePointId) byPoint.get(v.statePointId)?.push(use('state', v.statePointId, [v]));
    for (const pointId of new Set(v.controlTargets.map(t => t.commandPointId)))
      byPoint.get(pointId)?.push(use('command', pointId, [v]));
  }
  return [...byPoint].map(([pointId, uses]) => {
    const usage = !uses.length ? 'reviewIndependentUse'
      : uses.every(u => u.kind === 'state' || u.kind === 'command' ||
        (u.kind === 'subscription' && u.subscriptions.every(s => s.control && !s.reporting))) ? 'controlOnly'
      : uses.every(u => u.kind === 'expression' && u.historyEnabled && !u.subscriptions.length) ? 'historyOnly' : 'referenced';
    return { ...points.get(pointId)!, usage, uses };
  });
}

export function dependenciesTool(deps: GatewayToolDeps) {
  return defineGatewayTool({
    name: 'gateway_analyze_dependencies', title: '分析点位停采影响',
    description: '按来源节点、设备或点位反查全网关表达式依赖链、状态点、命令点与订阅，保留停用引用。未发现引用的点位仍需核对监控与历史用途。',
    minScope: 'readOnly', annotations: readAnnotations,
    inputSchema: { target: targetSchema, ...deviceSelection, pointIds: z.array(configId).min(1).optional() },
    execute: ({ target, pointIds, ...selection }) => runGatewayRead(deps, target, async client => {
      const config = await readConfiguration(client, selection, true);
      const sources = new Set(config.items.map(p => p.id));
      if (pointIds?.some(p => !sources.has(p))) throw new Error('点位不存在或不属于指定的来源设备');
      const items = dependencyPaths(config, pointIds ? new Set(pointIds) : sources);
      const crossNodeReadPoints = items.filter(p => p.uses.some(u => u.crossNode && u.kind === 'expression')).length;
      const dependentDevices = new Set(items.flatMap(p => p.uses.map(u => u.logicalDeviceId))).size;
      return { crossNodeReadPoints, dependentDevices, items,
        note: '仅统计可见配置引用。historyOnly 表示只发现启用历史的变量引用。独立监控、历史查询和外部用途仍需核实。' };
    }),
  });
}

const scalar = z.union([z.boolean(), z.number(), z.string()]);
const fieldKey = { templateId: configId, field: z.string().min(1) };

export function validationTool(deps: GatewayToolDeps) {
  return defineGatewayTool({
    name: 'gateway_validate_configuration', title: '检查设备配置完整性',
    description: '核对来源、读写权限、枚举、状态点和控制目标。传入物模型 enumOptions 可确认缺失项，未提供时只提示疑似漏配。已说明的选配差异单列。',
    minScope: 'readOnly', annotations: readAnnotations,
    inputSchema: {
      target: targetSchema, ...deviceSelection,
      enumOptions: z.array(z.strictObject({ ...fieldKey, values: z.array(scalar).min(1) })).optional().describe('物模型要求的北向枚举选项，保留 JSON 类型'),
      optionalFields: z.array(z.strictObject({ ...fieldKey, logicalDeviceId: configId, reason: z.string().min(1) })).optional(),
    },
    execute: ({ target, enumOptions = [], optionalFields = [], ...selection }) => runGatewayRead(deps, target, async client => {
      const { devices, items: points, variables, subscriptions, allSubscriptions } = await readConfiguration(client, selection);
      const items: Array<{ severity: 'error' | 'review' | 'info'; code: string; reason: string } & Record<string, unknown>> = [];
      const pointById = new Map(points.map(p => [p.id, p]));
      const variableById = new Map(variables.map(v => [v.id, v]));
      for (const d of devices) {
        if (!d.isEnabled || !d.nodeEnabled) items.push({ severity: 'review', code: 'DISABLED_DEVICE',
          logicalDeviceId: d.id, nodeId: d.nodeId, reason: '节点或设备停用，核对原启停清单' });
      }
      for (const p of points) {
        const ref = { logicalDeviceId: p.logicalDeviceId, pointId: p.id, nodeId: p.nodeId, field: p.name };
        if (!p.isEnabled || !p.deviceEnabled || !p.nodeEnabled)
          items.push({ ...ref, severity: 'review', code: 'DISABLED_SOURCE', reason: '点位或所属设备、节点已停用' });
        if (p.address && /待定|待确认|待核实|占位|placeholder|\bTBD\b|\?\?/i.test(p.address))
          items.push({ ...ref, severity: 'review', code: 'PLACEHOLDER_ADDRESS', reason: '地址含占位标记，请按厂家资料核实' });
      }
      for (const v of variables) {
        const ref = { logicalDeviceId: v.logicalDeviceId, variableId: v.id, field: v.name };
        if (!v.isEnabled) items.push({ ...ref, severity: 'review', code: 'DISABLED_SOURCE', reason: '变量已停用' });
        for (const d of v.dependencies) {
          const valid = d.sourceType === 'point' ? pointById.get(d.sourceId)?.readEnabled : variableById.has(d.sourceId);
          if (!valid) items.push({ ...ref, severity: 'error', code: 'INVALID_DEPENDENCY', ...d, reason: '表达式依赖不存在或不可读' });
        }
        const state = v.statePointId ? pointById.get(v.statePointId) : undefined;
        const needsState = v.controlTargets.some(t => !t.passThrough || t.confirmation !== 'manufacturerAck');
        if ((v.statePointId || needsState) && (!state?.readEnabled || !state.isEnabled || state.logicalDeviceId !== v.logicalDeviceId))
          items.push({ ...ref, pointId: v.statePointId, severity: 'error', code: 'INVALID_STATE', reason: '状态点缺失、停用、不可读或属于其他设备' });
        for (const pointId of new Set(v.controlTargets.map(t => t.commandPointId))) {
          const p = pointById.get(pointId);
          if (!p?.writeEnabled || !p.isEnabled || p.logicalDeviceId !== v.logicalDeviceId)
            items.push({ ...ref, pointId, severity: 'error', code: 'INVALID_COMMAND', reason: '命令点缺失、停用、不可写或属于其他设备' });
        }
      }
      for (const s of subscriptions) {
        const ref = { logicalDeviceId: s.logicalDeviceId, subscriptionId: s.id, templateId: s.mappingTemplateId };
        if (!s.isEnabled || !s.applicationEnabled)
          items.push({ ...ref, severity: 'info', code: 'DISABLED_SUBSCRIPTION', reason: '应用或订阅停用，保留原状态' });
        const affectedSubscriptionIds = allSubscriptions.filter(x => x.mappingTemplateId === s.mappingTemplateId).map(x => x.id);
        for (const f of s.fields) {
          const field = f.northboundFieldName;
          const at = { ...ref, field, fieldId: f.id };
          const model = enumOptions.find(e => e.templateId === ref.templateId && e.field === field);
          const missing = model?.values.filter(value => !f.valueMappings.some(m => m.northboundValue === value));
          const v = f.sourceType === 'memoryVariable' && f.sourceId ? variableById.get(f.sourceId) : undefined;
          const p = f.sourceType === 'point' && f.sourceId ? pointById.get(f.sourceId) : undefined;
          const fixed = v?.controlTargets.filter(t => !t.passThrough) ?? [];
          if (missing?.length || (!model && ((!f.valueMappings.length && (v?.dataType ?? p?.dataType) === 'boolean') ||
            fixed.some(t => !f.valueMappings.some(m => m.southboundValue === t.variableValue))))) {
            items.push({ ...at, affectedSubscriptionIds, severity: model ? 'error' : 'review', code: 'MISSING_ENUM', missing,
              reason: model ? '模板未覆盖物模型的全部枚举选项' : '布尔来源或固定控制值缺少对应枚举，请对照物模型' });
          }
          if (!v && !p) {
            const optional = optionalFields.find(o => o.logicalDeviceId === s.logicalDeviceId && o.templateId === ref.templateId && o.field === field);
            items.push({ ...at, severity: optional ? 'info' : 'review', code: optional ? 'OPTIONAL_FIELD' : 'MISSING_SOURCE',
              reason: optional?.reason ?? `未找到来源「${f.southboundPointName}」，核实是否选配` });
            continue;
          }
          if (p && f.allowReporting && !p.readEnabled)
            items.push({ ...at, pointId: p.id, severity: 'error', code: 'NOT_READABLE', reason: '上报来源不可读' });
          if (!f.allowControl) continue;
          if ((p && !p.writeEnabled) || (v && !v.controlTargets.length))
            items.push({ ...at, sourceId: f.sourceId, severity: 'error', code: 'INVALID_COMMAND', reason: '字段允许控制但缺少可写目标' });
          if (v) for (const mapping of f.valueMappings) {
            if (v.controlTargets.filter(t => t.passThrough || t.variableValue === mapping.southboundValue).length !== 1)
              items.push({ ...at, variableId: v.id, option: mapping.northboundValue, severity: 'error', code: 'CONTROL_MAPPING',
                reason: '枚举反向转换后无法按 JSON 类型唯一匹配控制目标' });
          }
        }
      }
      for (const model of enumOptions) {
        const scope = subscriptions.filter(s => s.mappingTemplateId === model.templateId);
        if (!scope.some(s => s.fields.some(f => f.northboundFieldName === model.field)))
          items.push({ severity: scope.length ? 'error' : 'review', code: 'MISSING_FIELD', templateId: model.templateId, field: model.field,
            reason: scope.length ? '模板缺少物模型要求的字段' : '所选设备没有引用该模板，无法核对枚举' });
      }
      return { devices: devices.length, subscriptions: subscriptions.length, items,
        errors: items.filter(i => i.severity === 'error').length, review: items.filter(i => i.severity === 'review').length,
        info: items.filter(i => i.severity === 'info').length };
    }),
  });
}
