import { z } from 'zod';
import { GatewayError, type GatewayClient } from '../gateway-client.js';
import { defineGatewayTool, runGatewayRead, targetSchema, type GatewayToolDeps } from './helpers.js';
import { allRows, inventory, mapLimited } from './inspection.js';
import { southboundCapabilities } from './scheduling.js';

export const configId = z.number().int().positive();
const rowIdentity = { id: configId, version: z.number().int().nonnegative() };
const namedRow = { ...rowIdentity, name: z.string() };
const enabledRow = { ...namedRow, isEnabled: z.boolean() };
const sourceType = z.enum(['point', 'memoryVariable']);
const pointSchema = z.object({
  ...enabledRow, logicalDeviceId: configId, address: z.string().nullish(), readEnabled: z.boolean(), writeEnabled: z.boolean(),
  dataType: z.string(), unit: z.string().nullish(), multiplier: z.number().nullish(), offset: z.number().nullish(),
  pluginConfiguration: z.object({ values: z.object({ field: z.string().optional() }) }).nullish(),
});
const variableRow = z.object({ ...rowIdentity, logicalDeviceId: configId });
const variableSchema = z.object({
  ...enabledRow, logicalDeviceId: configId, historyEnabled: z.boolean(), dataType: z.string(), expression: z.string(),
  dependencies: z.array(z.object({ sourceType, sourceId: configId, sourcePath: z.string() })),
  statePointId: configId.nullish(), controlTargets: z.array(z.object({
    commandPointId: configId, passThrough: z.boolean().optional(), variableValueJson: z.string().nullish(), writeValueJson: z.string().nullish(),
  })),
});
export const subscriptionSchema = z.object({
  ...rowIdentity, northboundApplicationId: configId, logicalDeviceId: configId, isEnabled: z.boolean(), deviceName: z.string(), mappingTemplateId: configId,
});
export const templateSchema = z.object({
  ...namedRow, fields: z.array(z.object({
    ...rowIdentity, southboundPointName: z.string(), northboundFieldName: z.string(), sourceType,
    allowControl: z.boolean(), allowReporting: z.boolean(),
    valueMappings: z.array(z.object({ ...rowIdentity, southboundValueJson: z.string(), northboundValueJson: z.string() })),
  })),
});

export function decodeValues(field: z.infer<typeof templateSchema>['fields'][number]) {
  return field.valueMappings.map(v => ({
    southboundValue: JSON.parse(v.southboundValueJson) as unknown, northboundValue: JSON.parse(v.northboundValueJson) as unknown,
  }));
}

export async function readSubscriptions(client: GatewayClient) {
  const apps = await allRows((page, pageSize) => client.northboundApplications({ page, pageSize }), z.object(enabledRow), a => a.id);
  const groups = await mapLimited(apps, async app => {
    const rows = await allRows((page, pageSize) => client.northboundSubscriptions(app.id, { page, pageSize }), subscriptionSchema, s => s.id);
    if (rows.some(s => s.northboundApplicationId !== app.id)) throw new Error('订阅与所属应用不一致');
    return rows.map(s => ({ ...s, applicationName: app.name, applicationEnabled: app.isEnabled }));
  });
  return groups.flat();
}

export const deviceSelection = { nodeId: configId.optional(), logicalDeviceIds: z.array(configId).min(1).optional() };
type Selection = z.infer<z.ZodObject<typeof deviceSelection>>;

/** 正向只展开所选设备及跨节点来源，反查必须遍历其他设备的变量，避免漏掉跨节点引用。 */
export async function readConfiguration(client: GatewayClient, selection: Selection, reverse = false) {
  const { devices } = await inventory(client, { detail: 'detail' });
  const owners = new Map(devices.map(d => [d.id, d]));
  const requested = new Set(selection.logicalDeviceIds);
  const selected = devices.filter(d => (!selection.nodeId || d.node.id === selection.nodeId) && (!requested.size || requested.has(d.id)));
  if (!selected.length || (requested.size && selected.length !== requested.size)) throw new Error('指定的设备不存在或不属于所选节点');
  const ids = new Set(selected.map(d => d.id));
  const capabilities = await southboundCapabilities(client);
  const points = (await mapLimited(selected, async device => {
    const rows = await allRows((page, pageSize) => client.points(device.node.id, device.id, { page, pageSize }), pointSchema, p => p.id);
    if (rows.some(p => p.logicalDeviceId !== device.id) || rows.length !== device.pointCount)
      throw new Error(`设备 #${device.id} 点位清单与配置不一致`);
    return rows;
  })).flat();

  const logicalDeviceId = !reverse && selected.length === 1 ? selected[0]!.id : undefined;
  const variableRows = await allRows((page, pageSize) => client.memoryVariables({ logicalDeviceId, page, pageSize }), variableRow, v => v.id);
  const details = await mapLimited(variableRows.filter(v => reverse || ids.has(v.logicalDeviceId)), async row => {
    const v = variableSchema.parse(await client.getMemoryVariable(row.id));
    if (v.id !== row.id || v.version !== row.version || v.logicalDeviceId !== row.logicalDeviceId || !owners.has(v.logicalDeviceId))
      throw new Error(`变量 #${row.id} 的版本或归属发生变化，请重新查询`);
    return v;
  });
  // 状态与命令点必须同设备。跨设备点位只可能来自表达式依赖。
  if (!reverse) {
    const local = new Set(points.map(p => p.id));
    const external = new Set(details.flatMap(v => v.dependencies.filter(d => d.sourceType === 'point' && !local.has(d.sourceId)).map(d => d.sourceId)));
    const sources = await mapLimited([...external], async pointId => {
      try {
        const p = pointSchema.parse(await client.getPoint(pointId));
        if (p.id !== pointId) throw new Error('跨设备点位标识不匹配');
        return p;
      } catch (error) {
        if (error instanceof GatewayError && error.status === 404 && error.code === 'RESOURCE_NOT_FOUND') return null;
        throw error;
      }
    });
    for (const p of sources) if (p) points.push(p);
  }

  const items = points.map(({ pluginConfiguration, ...p }) => {
    const owner = owners.get(p.logicalDeviceId);
    if (!owner) throw new Error(`点位 #${p.id} 的所属设备不在清单内`);
    const pluginId = owner.node.pluginConfiguration?.pluginId;
    const ack = pluginId && capabilities.get(pluginId.toLowerCase())?.includes('write-only-ack');
    return { ...p, address: p.address || pluginConfiguration?.values.field, nodeId: owner.node.id, nodeName: owner.node.name,
      deviceName: owner.name, deviceEnabled: owner.isEnabled, nodeEnabled: owner.node.isEnabled, pluginId,
      confirmation: !p.writeEnabled ? null : p.readEnabled ? 'readback' : ack ? 'manufacturerAck' : 'unknown' };
  });
  const pointById = new Map(items.map(p => [p.id, p]));
  const variables = details.map(v => ({
    ...v, nodeId: owners.get(v.logicalDeviceId)!.node.id,
    controlTargets: v.controlTargets.map(t => ({
      commandPointId: t.commandPointId, confirmation: pointById.get(t.commandPointId)?.confirmation ?? 'unknown',
      passThrough: t.passThrough === true,
      variableValue: t.passThrough ? undefined : JSON.parse(t.variableValueJson ?? 'null') as unknown,
      writeValue: t.passThrough ? undefined : JSON.parse(t.writeValueJson ?? 'null') as unknown,
    })),
  }));
  const allSubscriptions = await readSubscriptions(client);
  const relevant = allSubscriptions.filter(s => reverse || ids.has(s.logicalDeviceId));
  const templates = new Map(await mapLimited([...new Set(relevant.map(s => s.mappingTemplateId))], async templateId => {
    const template = templateSchema.parse(await client.getMappingTemplate(templateId));
    if (template.id !== templateId) throw new Error('订阅引用的模板标识不匹配');
    return [templateId, { ...template, fields: template.fields.map(f => ({ ...f, valueMappings: decodeValues(f) })) }] as const;
  }));
  // 同名点位和变量按设备与来源类型区分，多台设备共用模板时只解码一次枚举。
  const sourceIds = new Map<string, number>();
  for (const p of items) sourceIds.set(`point/${p.logicalDeviceId}/${p.name}`, p.id);
  for (const v of variables) sourceIds.set(`memoryVariable/${v.logicalDeviceId}/${v.name}`, v.id);
  const subscriptions = relevant.map(s => {
    const template = templates.get(s.mappingTemplateId)!;
    const fields = template.fields.map(f => ({
      ...f, sourceId: sourceIds.get(`${f.sourceType}/${s.logicalDeviceId}/${f.southboundPointName}`) ?? null,
    }));
    return { ...s, templateVersion: template.version, mappingTemplateName: template.name, fields };
  });
  const devicesInScope = selected.map(d => ({
    id: d.id, version: d.version, name: d.name, isEnabled: d.isEnabled, nodeId: d.node.id, nodeName: d.node.name,
    nodeEnabled: d.node.isEnabled, pluginId: d.node.pluginConfiguration?.pluginId,
    collectionIntervalMilliseconds: d.collectionIntervalMilliseconds, effectiveCollectionIntervalMilliseconds: d.effectiveCollectionIntervalMilliseconds,
  }));
  return { devices: devicesInScope, items, variables, subscriptions, allSubscriptions };
}

export type Configuration = Awaited<ReturnType<typeof readConfiguration>>;

const latestPoint = z.object({ pointId: configId, quality: z.string(), businessValue: z.unknown(), collectedAtUtc: z.string().nullish(), errorCode: z.string().nullish() });
const latestVariable = z.object({ id: configId, quality: z.string(), value: z.unknown(), computedAtUtc: z.string().nullish(), errorCode: z.string().nullish() });

export function profileTool(deps: GatewayToolDeps) {
  return defineGatewayTool({
    name: 'gateway_get_device_profile', title: '查询设备配置与控制路径',
    description: '按逻辑设备 ID 串联来源节点、点位、变量、状态与命令点、订阅和模板值映射。includeLatest 只读缓存。按 sourceId、statePointId、commandPointId 对照 items。',
    minScope: 'readOnly', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: { target: targetSchema, logicalDeviceId: configId, includeLatest: z.boolean().optional() },
    execute: ({ target, logicalDeviceId, includeLatest }) => runGatewayRead(deps, target, async client => {
      const { devices, items, subscriptions, variables } = await readConfiguration(client, { logicalDeviceIds: [logicalDeviceId] });
      const device = devices[0]!;
      if (!includeLatest) return { device, subscriptions, variables, items };
      const points = (await mapLimited([...new Set(items.map(p => p.logicalDeviceId))], deviceId =>
        allRows((page, pageSize) => client.latestValues({ logicalDeviceId: deviceId, page, pageSize }), latestPoint, p => p.pointId))).flat();
      const latest = await allRows((page, pageSize) => client.memoryVariableLatest({ logicalDeviceId, page, pageSize }), latestVariable, v => v.id);
      return { device, subscriptions,
        variables: variables.map(v => ({ ...v, latest: latest.find(x => x.id === v.id) ?? null })),
        items: items.map(p => ({ ...p, latest: points.find(x => x.pointId === p.id) ?? null })) };
    }),
  });
}
