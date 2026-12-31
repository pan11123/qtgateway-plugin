import { expect, it, vi } from 'vitest';
import { open } from './open-gateway.js';

const tool = 'batch_update_configuration';
const values = ['远程', '就地'].map(value => ({ northboundValue: value, southboundValue: value }));
const field = { id: 7, version: 2, southboundPointName: '控制权', northboundFieldName: 'remote', sourceType: 'memoryVariable',
  allowControl: true, allowReporting: true, valueMappings: [] };
const fields = [field, ...Array.from({ length: 13 }, (_, i) => ({ ...field, id: i + 10, northboundFieldName: 'other' + i }))];
const enumItem = { kind: 'fieldValues', id: 7, version: 2, templateId: 5, templateVersion: 4, valueMappings: values };
const point = { id: 2, version: 3, logicalDeviceId: 8, name: '温度', isEnabled: true, readEnabled: true, writeEnabled: false,
  dataType: 'double', unit: '℃', multiplier: 0.1, decimalPlaces: 2, description: null, offset: null, readExpression: null, writeExpression: null,
  pluginConfiguration: { pluginId: 'httpClient', schemaId: 'httpClient.point', schemaVersion: 1, values: { field: 'D022' } } };
const variable = { id: 4, version: 5, logicalDeviceId: 8, name: '设定', isEnabled: true, historyEnabled: false,
  dataType: 'double', unit: '℃', description: null, expression: 'return 1;', statePointId: null,
  updateMode: 'change', intervalMilliseconds: null, controlTargets: [{ commandPointId: 22, passThrough: true }] };
const sub = { id: 9, version: 6, northboundApplicationId: 1, logicalDeviceId: 8, deviceName: 'kt2', mappingTemplateId: 5, isEnabled: false };
const changes = [
  { kind: 'point', id: 2, version: 3, nodeId: 3, logicalDeviceId: 8, patch: { description: '变更说明' } },
  { kind: 'variable', id: 4, version: 5, logicalDeviceId: 8, patch: { historyEnabled: true } },
  { kind: 'subscription', id: 9, version: 6, applicationId: 1, patch: { logicalDeviceId: 13 } },
];
function read(url: URL) {
  switch (url.pathname) {
    case '/api/mapping-templates/5': return { id: 5, version: 4, name: '智能空调', fields };
    case '/api/northbound-applications': return { items: [{ id: 1, name: '平台', isEnabled: true, version: 1 }], total: 1 };
    case '/api/northbound-applications/1/subscriptions': return { items: [sub], total: 1 };
    case '/api/points/2': return point;
    case '/api/memory-variables/4': return variable;
    case '/api/northbound-applications/1/subscriptions/9': return sub;
    case '/api/southbound-nodes/3/devices/8': return { id: 8, southboundNodeId: 3, version: 7, isEnabled: true, name: '空调' };
  }
}

it('按版本预览单字段枚举及订阅影响，确认后只请求选定字段，不重建其余 13 个字段', async () => {
  const { call, requests, events } = await open(read, () => ({ ...field, version: 3, valueMappings: values }));
  const items = [enumItem];
  const preview = await call(tool, { items });
  expect(preview.items[0]).toMatchObject({ id: 7, affectedSubscriptionIds: [9], diff: { valueMappings: { before: [], after: values } } });
  expect(requests().every(r => r.method === 'GET')).toBe(true);
  expect(events).toHaveLength(0);
  const apply = { mode: 'apply', items, previewId: preview.previewId };
  await call(tool, { ...apply, items: [{ ...enumItem, valueMappings: [] }] }, true);
  expect((await call(tool, apply)).successCount).toBe(1);
  await call(tool, apply, true);
  expect(requests().filter(r => r.method !== 'GET')).toMatchObject([{
    method: 'PUT', path: '/api/mapping-templates/5/fields/7/values',
    body: { templateVersion: 4, version: 2, expectedValueVersions: {}, valueMappings: values },
  }]);
  expect(events).toMatchObject([{ succeeded: true }]);
});

it('按清单保留未改字段，第二项冲突即停止，审计区分成功、失败和未执行', async () => {
  const { call, requests, events } = await open(read, url => url.pathname.endsWith('/2') ? { id: 2, version: 4 } :
    Response.json({ status: 409, title: '冲突', code: 'VERSION_CONFLICT' }, { status: 409 }));
  const preview = await call(tool, { items: changes });
  const result = await call(tool, { items: changes, mode: 'apply', previewId: preview.previewId }, true);
  expect(result).toMatchObject({ successCount: 1, failureCount: 1, unexecutedCount: 1, items: [
    { id: 2, status: 'succeeded' }, { id: 4, status: 'failed', code: 'VERSION_CONFLICT' }, { id: 9, status: 'unexecuted' },
  ] });
  const writes = requests().filter(r => r.method !== 'GET');
  expect(writes).toHaveLength(2);
  expect(writes[0]?.body).toMatchObject({ description: '变更说明', version: 3, readEnabled: true, multiplier: 0.1, pluginConfiguration: point.pluginConfiguration });
  expect(writes[1]).toMatchObject({ search: '?version=5', body: { historyEnabled: true, expression: 'return 1;', controlTargets: variable.controlTargets } });
  expect(events.map(e => e.succeeded)).toEqual([true, false]);
});

it('迁移订阅保留原标识、模板和停用状态，停用必须使用 full 档位和预览', async () => {
  const { call, requests } = await open(read, () => ({ subscription: { ...sub, version: 7, logicalDeviceId: 13 }, missingFieldNames: ['阀门'] }));
  const items = [changes[2]];
  const preview = await call(tool, { items });
  const report = await call(tool, { items, mode: 'apply', previewId: preview.previewId });
  expect(report.items[0].missingFieldNames).toEqual(['阀门']);
  expect(requests().at(-1)?.body).toEqual({ logicalDeviceId: 13, version: 6, deviceName: 'kt2', mappingTemplateId: 5, isEnabled: false });
  const stop = [{ kind: 'stopDevice', nodeId: 3, id: 8, version: 7 }];
  const planned = await call(tool, { items: stop });
  await call(tool, { items: stop, mode: 'apply', previewId: planned.previewId }, true);
  expect(requests().filter(r => r.method !== 'GET')).toHaveLength(1);
  const full = await open(read, () => ({ id: 8, version: 8, isEnabled: false }), 'full');
  await full.call(tool, { items: stop, mode: 'apply' }, true);
  const { previewId } = await full.call(tool, { items: stop });
  await full.call(tool, { items: stop, mode: 'apply', previewId });
  expect(full.requests().at(-1)).toMatchObject({ path: '/api/southbound-nodes/3/devices/8/actions/stop', body: { version: 7 } });
});

it('节点用期望状态确认停用，设备返回仍启用时不能计为成功', async () => {
  const { call, events } = await open(read, url => url.pathname.includes('/devices/')
    ? { id: 8, version: 8, isEnabled: true } : { nodeId: 1, desiredEnabled: false }, 'full');
  const items = [{ kind: 'stopNode', id: 1, version: 1 }, { kind: 'stopDevice', nodeId: 3, id: 8, version: 7 }];
  const { previewId } = await call(tool, { items });
  const result = await call(tool, { items, mode: 'apply', previewId }, true);
  expect(result).toMatchObject({ successCount: 1, failureCount: 1, items: [{ id: 1, status: 'succeeded' }, { id: 8, status: 'failed' }] });
  expect(events.map(e => e.succeeded)).toEqual([true, false]);
});

it('同一设备多个点位在预览时只核对一次归属，过期预览不能提交', async () => {
  const { call, requests } = await open(url => url.pathname === '/api/points/3' ? { ...point, id: 3 } : read(url));
  const items = [changes[0], { ...changes[0], id: 3 }];
  const preview = await call(tool, { items });
  expect(requests().filter(r => r.path.endsWith('/devices/8'))).toHaveLength(1);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600001);
  try {
    expect((await call(tool, { items, previewId: preview.previewId, mode: 'apply' }, true)).error).toContain('预览已失效');
    expect(requests().every(r => r.method === 'GET')).toBe(true);
  } finally {
    clock.mockRestore();
  }
});
