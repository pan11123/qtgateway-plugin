import { expect, it } from 'vitest';
import { open } from './open-gateway.js';

const enabled = { version: 3, isEnabled: true };
const nodes = ['httpClient', 'modbusTcp'].map((pluginId, i) => ({
  ...enabled, id: i + 1, name: pluginId, pluginConfiguration: { pluginId, values: { password: '不能输出' } },
}));
function point(id: number, logicalDeviceId: number, name: string, address: string, command = false) {
  return { ...enabled, id, logicalDeviceId, name, address, readEnabled: !command, writeEnabled: command, dataType: 'double' };
}
function variable(id: number, logicalDeviceId: number, name: string, sourceId: number, commandPointId?: number) {
  return {
    ...enabled, id, logicalDeviceId, name, historyEnabled: true, dataType: 'string', expression: 'Point("反馈")',
    statePointId: commandPointId ? sourceId : null,
    dependencies: [{ sourceType: 'point', sourceId, sourcePath: '节点/设备/点位' }],
    controlTargets: commandPointId ? ['远程', '就地'].map((value, i) => ({
      commandPointId, variableValueJson: JSON.stringify(value), writeValueJson: i ? '0' : '256',
    })) : [],
  };
}
function field(id: number, southboundPointName: string, northboundFieldName: string, values: string[]) {
  return {
    id, version: 2, southboundPointName, northboundFieldName, sourceType: 'memoryVariable', allowReporting: true, allowControl: true,
    valueMappings: values.map((v, i) => ({ id: i + 1, version: 1, southboundValueJson: JSON.stringify(v), northboundValueJson: JSON.stringify(v) })),
  };
}

function station() {
  const points = [point(1, 10, '远程反馈', 'D022'), point(2, 10, '远程命令', 'C001', true), point(3, 20, '设定', '40001'),
    point(4, 20, '备用', '40002'), point(5, 10, '独立状态', 'D020')];
  const variables = [variable(101, 10, '远程', 1, 2), variable(102, 10, '设定值', 3), variable(103, 10, '目标温度', 102)];
  variables[2]!.dependencies[0]!.sourceType = 'memoryVariable';
  const fields = [field(8, '远程', 'remote', ['远程', '就地']), { ...field(9, '目标温度', 'temp', []), allowControl: false }];
  const devices = [10, 20].map((id, i) => ({ ...enabled, id, southboundNodeId: i + 1, name: '设备' + id,
    pointCount: i ? 2 : 3, successCount: 1, missedCount: 0, failureCount: 0 }));
  const subscriptions = [{ ...enabled, id: 13, logicalDeviceId: 10, mappingTemplateId: 7, deviceName: 'kt_2', northboundApplicationId: 4 }];
  const read = (url: URL) => {
    const path = url.pathname;
    const page = (items: unknown[]) => ({ total: items.length, items });
    if (path === '/api/southbound-nodes') return page(nodes);
    if (path.endsWith('/devices')) return page(devices.filter(d => path.includes('/' + d.southboundNodeId + '/devices')));
    if (path.endsWith('/points')) return page(points.filter(p => path.endsWith('/' + p.logicalDeviceId + '/points')));
    if (path.startsWith('/api/points/')) return points.find(p => path.endsWith('/' + p.id));
    if (path === '/api/memory-variables') return page(variables);
    if (path.startsWith('/api/memory-variables/')) return variables.find(v => path.endsWith('/' + v.id));
    if (path === '/api/northbound-applications') return page([{ ...enabled, id: 4, name: '平台' }]);
    if (path.endsWith('/subscriptions')) return page(subscriptions);
    if (path === '/api/mapping-templates/7') return { id: 7, name: '智能空调', version: 3, fields };
    if (path === '/api/data-monitor/latest') return page([{ pointId: 1, logicalDeviceId: 10, quality: 'GOOD', businessValue: 1, collectedAtUtc: '2026-12-30T02:00:00Z' }]);
    if (path === '/api/data-monitor/memory-variables') return page([{ id: 101, quality: 'good', value: '远程' }]);
  };
  return { points, variables, fields, devices, subscriptions, read };
}

it('单台配置串联模板枚举、变量、状态点、命令点及跨节点来源，可带缓存值', async () => {
  const data = station();
  data.devices[0]!.pointCount++;
  data.points.push(point(6, 10, '开关命令', 'C002', true));
  const power = variable(104, 10, '开关', 5, 6);
  power.dataType = 'boolean';
  power.controlTargets = [true, false].map(on => ({ commandPointId: 6, variableValueJson: String(on), writeValueJson: on ? '512' : '1024' }));
  data.variables.push(power);
  const switchField = field(12, '开关', 'switch', ['开', '关']);
  switchField.valueMappings.forEach((m, i) => { m.southboundValueJson = String(i === 0); });
  data.fields.push(switchField);
  const { call, requests } = await open(data.read, undefined, 'readOnly');
  const profile = await call('get_device_profile', { logicalDeviceId: 10, includeLatest: true });
  expect(profile.device).toMatchObject({ id: 10, nodeId: 1, isEnabled: true });
  expect(profile.subscriptions[0]).toMatchObject({ id: 13, deviceName: 'kt_2', mappingTemplateId: 7 });
  expect(profile.subscriptions[0].fields[0]).toMatchObject({ northboundFieldName: 'remote', sourceId: 101,
    valueMappings: [{ southboundValue: '远程', northboundValue: '远程' }, { southboundValue: '就地', northboundValue: '就地' }] });
  expect(profile.variables[0]).toMatchObject({ id: 101, statePointId: 1, latest: { value: '远程' } });
  expect(profile.variables[0].controlTargets[0]).toMatchObject({ commandPointId: 2, writeValue: 256, confirmation: 'manufacturerAck' });
  expect(profile.subscriptions[0].fields[2]).toMatchObject({ sourceId: 104, northboundFieldName: 'switch',
    valueMappings: [{ northboundValue: '开', southboundValue: true }, { northboundValue: '关', southboundValue: false }] });
  expect(profile.variables[3]).toMatchObject({ statePointId: 5, controlTargets: [
    { commandPointId: 6, variableValue: true, writeValue: 512 }, { commandPointId: 6, variableValue: false, writeValue: 1024 },
  ] });
  expect(profile.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 3, nodeId: 2, logicalDeviceId: 20 }), expect.objectContaining({ id: 2, address: 'C001' }),
    expect.objectContaining({ id: 1, latest: expect.objectContaining({ businessValue: 1, collectedAt: '2026-12-30 10:00:00' }) }),
  ]));
  expect(JSON.stringify(profile)).not.toContain('不能输出');
  expect(requests().every(r => r.method === 'GET')).toBe(true);
});

it('从来源点反查间接变量、订阅以及不在表达式内的控制用途，未引用点仍需复核', async () => {
  const data = station();
  const { call } = await open(data.read, undefined, 'readOnly');
  const report = await call('analyze_dependencies', { pointIds: [2, 3, 4] });
  expect(report.items[0]).toMatchObject({ id: 2, usage: 'controlOnly', uses: [{ kind: 'command', variableIds: [101] }] });
  expect(report.items[1].uses).toEqual(expect.arrayContaining([expect.objectContaining({
    kind: 'expression', variableIds: [103, 102], crossNode: true,
    subscriptions: [expect.objectContaining({ subscriptionId: 13, field: 'temp' })],
  })]));
  expect(report.items[2]).toMatchObject({ id: 4, usage: 'reviewIndependentUse' });
  await call('analyze_dependencies', { nodeId: 1, pointIds: [3] }, true);
});

it('27 台设备的 54 个跨节点读取点按点位去重，独立核对历史和控制用途', async () => {
  const data = station();
  data.devices.length = 0;
  data.points.length = 0;
  data.variables.length = 0;
  data.subscriptions.length = 0;
  for (let i = 1; i <= 27; i++) {
    const base = { ...enabled, name: '设备' + i, successCount: 1, missedCount: 0, failureCount: 0 };
    const count = i <= 9 ? 4 : 1;
    data.devices.push({ ...base, id: i, southboundNodeId: 1, pointCount: 0 }, { ...base, id: 100 + i, southboundNodeId: 2, pointCount: count });
    data.subscriptions.push({ ...enabled, id: i, logicalDeviceId: i, mappingTemplateId: 7, deviceName: 'ac_' + i, northboundApplicationId: 4 });
    for (let j = 0; j < count; j++) {
      const id = i * 10 + j;
      data.points.push(point(id, i + 100, '给定' + j, String(id)));
      data.variables.push(variable(id, i, j ? '设定' + j : '目标温度', id));
    }
  }
  const { call } = await open(data.read, undefined, 'readOnly');
  const report = await call('analyze_dependencies', { nodeId: 2 });
  expect(report).toMatchObject({ crossNodeReadPoints: 54, dependentDevices: 27 });
  expect(report.items.filter((p: { usage: string }) => p.usage === 'historyOnly')).toHaveLength(27);
});

it('配置检查区分确定错误、停用来源与占位复核、已说明的选配差异', async () => {
  const data = station();
  data.fields[0]!.valueMappings = [];
  data.fields.push({ ...field(12, '选配', 'valve', []), allowControl: false });
  data.devices[1]!.isEnabled = false;
  data.points[2]!.address = '待确认';
  data.points[1]!.writeEnabled = false;
  const { call } = await open(data.read, undefined, 'readOnly');
  const report = await call('validate_configuration', { logicalDeviceIds: [10],
    enumOptions: [{ templateId: 7, field: 'remote', values: ['远程', '就地'] }],
    optionalFields: [{ logicalDeviceId: 10, templateId: 7, field: 'valve', reason: '该机型未装阀门' }] });
  expect(report.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ severity: 'error', code: 'MISSING_ENUM', field: 'remote', templateId: 7, affectedSubscriptionIds: [13] }),
    expect.objectContaining({ severity: 'error', code: 'INVALID_COMMAND', pointId: 2, variableId: 101 }),
    expect.objectContaining({ severity: 'review', code: 'DISABLED_SOURCE', pointId: 3 }),
    expect.objectContaining({ severity: 'review', code: 'PLACEHOLDER_ADDRESS', pointId: 3 }),
    expect.objectContaining({ severity: 'info', code: 'OPTIONAL_FIELD', field: 'valve', reason: '该机型未装阀门' }),
  ]));
});

it('变量即使返回中文也提示漏配枚举，数字与布尔值不能互相匹配控制目标', async () => {
  const data = station();
  const { call } = await open(data.read, undefined, 'readOnly');
  data.fields[0]!.valueMappings = [];
  const issues = await call('validate_configuration', { nodeId: 1 });
  expect(issues.items).toContainEqual(expect.objectContaining({ code: 'MISSING_ENUM', severity: 'review' }));
  data.fields[0]!.valueMappings = [{ id: 1, version: 2, northboundValueJson: '"远程"', southboundValueJson: 'true' }];
  data.variables[0]!.controlTargets[0]!.variableValueJson = '1';
  expect((await call('validate_configuration', { nodeId: 1 })).items)
    .toContainEqual(expect.objectContaining({ code: 'CONTROL_MAPPING', severity: 'error' }));
});

const gatewayId = '01234567-1234-1234-1234-123456789012';
const trace = { applicationId: 4, logicalDeviceId: 10, commandId: 'cmd-7' };
const command = { commandId: gatewayId, correlationId: trace.commandId, source: 'northbound', targetType: 'LogicalDevice',
  targetId: '10', operation: 'control', status: 'succeeded', requestedAtUtc: '2026-12-30T02:00:00Z', completedAtUtc: '2026-12-30T02:00:02Z',
  requestJson: JSON.stringify({ deviceName: 'kt_2', commandId: trace.commandId, params: { remote: '远程', password: '不能输出' } }),
  responseJson: '{"success":true,"params":{}}',
  mqttExchange: { applicationId: 4, outboundPublished: true, outboundPublishedAtUtc: '2026-12-30T02:00:02Z', inboundPayload: '不能输出' } };
it('按平台编号关联网关内部命令，厂家已应答与后续状态未达目标分别报告', async () => {
  const data = station();
  const { call, requests } = await open(url => {
    switch (url.pathname) {
      case '/api/command-logs': return { total: 2, items: [command,
        { ...command, commandId: 'other', requestJson: '不能输出', mqttExchange: { applicationId: 6 } }] };
      case '/api/diagnostic-logs': return { items: [
        { targetId: 1, level: 'debug', occurredAtUtc: '2026-12-30T02:00:01Z', action: 'http.write', commandId: gatewayId, message: '2 已应答', succeeded: true },
        { targetId: 1, level: 'debug', occurredAtUtc: '2026-12-30T02:00:01Z', action: 'http.write', commandId: 'other', message: '2 未知', succeeded: false },
      ], nextCursor: null };
      case '/api/history': return { totalElements: 2, items: [
        { id: 1, collectedAt: '2026-12-30 10:00:00', values: {}, variableValues: { 远程: '远程' }, errors: {} },
        { id: 2, collectedAt: '2026-12-30 10:01:00', values: { 远程反馈: 0 }, variableValues: { 远程: '就地' },
          variableComputedAtUtc: { 远程: '2026-12-30T02:01:01Z' }, errors: {} },
      ] };
      default: return data.read(url);
    }
  }, undefined, 'readOnly');
  const report = await call('trace_command', trace);
  expect(report.items).toHaveLength(1);
  expect(report.items[0]).toMatchObject({ gatewayCommandId: gatewayId, mqttReply: 'published', replySuccess: true,
    fields: [{ field: 'remote', requested: '远程', mapped: '远程', commandPointId: 2, writeValue: 256,
      manufacturerAck: 'accepted', feedback: { status: 'mismatch', value: '就地', sampledAt: '2026-12-30 10:01:01' },
      stateSample: { value: 0, sampledAt: '2026-12-30 10:01:00' } }] });
  expect(JSON.stringify(report)).not.toMatch(/不能输出|password|inboundPayload/);
  expect(requests()[0]?.search).toContain('correlationId=cmd-7');
  expect(requests().find(r => r.path.endsWith('diagnostic-logs'))?.search).toContain('commandId=' + gatewayId);
});

it('新批次对齐到命令前变量、计算时间未知或窗口外时，不按变量值或原状态点推断实际动作', async () => {
  const data = station();
  const { call } = await open(url => {
    if (url.pathname === '/api/command-logs') return { total: 1, items: [command] };
    if (url.pathname === '/api/diagnostic-logs') return { items: [], nextCursor: null };
    if (url.pathname === '/api/history') return { totalElements: 3, items: [
      '2026-12-30T01:59:00Z', undefined, '2026-12-30T02:10:00Z',
    ].map((time, i) => ({ id: i + 1, collectedAt: '2026-12-30 10:0' + (i + 1) + ':00', values: { 远程反馈: '远程' },
      variableComputedAtUtc: { 远程: time }, variableValues: { 远程: '远程' }, errors: {} })) };
    return data.read(url);
  });
  expect((await call('trace_command', trace)).items[0].fields[0]).toMatchObject({
    feedback: { status: 'unknown', sampledAt: null }, stateSample: { value: '远程', sampledAt: '2026-12-30 10:03:00' },
  });
});

it('仅有受理记录、无关联命令、无回执或无后续采样时保持未知', async () => {
  const data = station();
  const { call } = await open(url => {
    if (url.pathname === '/api/command-logs') return { total: 1, items: [{ ...command, status: 'running', responseJson: null,
      completedAtUtc: null, mqttExchange: { applicationId: 4 } }] };
    if (url.pathname === '/api/diagnostic-logs') return { items: [], nextCursor: null };
    if (url.pathname === '/api/history') return { items: [], totalElements: 0 };
    return data.read(url);
  });
  const result = await call('trace_command', { ...trace, idType: 'gateway', commandId: gatewayId });
  expect(result.items[0]).toMatchObject({ mqttReply: 'unknown', replySuccess: null,
    fields: [{ manufacturerAck: 'unknown', feedback: { status: 'unknown' } }] });
  expect((await call('trace_command', { ...trace, applicationId: 9 })).association).toBe('unknown');
});
