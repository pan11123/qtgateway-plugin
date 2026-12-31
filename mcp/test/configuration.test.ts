import { describe, expect, it } from 'vitest';
import { open } from './open-gateway.js';

const modbusNode = { id: 3, pluginConfiguration: { pluginId: 'modbusTcp' } };
const readNode = (url: URL) => url.pathname.endsWith('/3') ? modbusNode : undefined;
const devices = Array.from({ length: 36 }, (_, index) => ({ id: index + 1, version: index + 2 }));
const interval = { nodeId: 3, collectionIntervalMilliseconds: 15000 };
const whole = { ...interval, allDevices: true, nodeVersion: 7, expectedDeviceCount: devices.length };

function batch(ids: number[], failed?: number) {
  const items = ids.map(targetId => targetId === failed
    ? { targetId, success: false, errorCode: 'VERSION_CONFLICT', errorMessage: '配置已变化' }
    : { targetId, success: true });
  const failureCount = items.filter(x => !x.success).length;
  return { items, successCount: items.length - failureCount, failureCount };
}

describe('采集周期与配置精简查询', () => {
  it('整节点 36 台只发一个写请求，前后精简页保留版本、范围与周期', async () => {
    let period = 5000;
    const { call, requests, events } = await open(url => {
      if (url.pathname.endsWith('/3')) return modbusNode;
      if (url.pathname === '/api/plugins/southbound') return;
      const rows = url.pathname.endsWith('/devices')
        ? devices.map(d => ({ ...d, name: '空调' + d.id, southboundNodeId: 3, isEnabled: d.id !== 36,
            collectionIntervalMilliseconds: period, description: '大段说明', successCount: 10 }))
        : [{ id: 3, version: 7, name: '空调', logicalDeviceCount: 36, isEnabled: true,
            pluginConfiguration: { pluginId: 'modbusTcp', values: { password: '不应返回' } } }];
      return { items: rows, total: rows.length, page: 1, pageSize: 50 };
    }, () => { period = 15000; return batch([3]); });
    const page = await call('query_southbound', { resource: 'nodes', detail: 'compact' });
    expect(page.items[0]).toMatchObject({ id: 3, name: '空调', logicalDeviceCount: 36, version: 7, pluginId: 'modbusTcp' });
    expect(page.items[0]).not.toHaveProperty('pluginConfiguration');
    const saved = await call('set_collection_interval', whole);
    expect(saved).toMatchObject({ ok: true, data: { successCount: 1, expectedDeviceCount: 36 } });
    expect(requests().filter(c => c.method !== 'GET')).toHaveLength(1);
    expect(requests().at(-1)).toMatchObject({ method: 'POST', path: '/api/southbound-nodes/actions/batch',
      body: { action: 'SET_COLLECTION_INTERVAL', nodeIds: [3], versions: { '3': 7 }, expectedDeviceCount: 36, collectionIntervalMilliseconds: 15000 } });
    const after = await call('query_southbound', { resource: 'devices', nodeId: 3, detail: 'compact' });
    expect(after).toMatchObject({ page: 1, total: 36, pageSize: 50 });
    expect(after.items).toHaveLength(36);
    expect(after.items[35]).toEqual({ id: 36, version: 37, name: '空调36', southboundNodeId: 3, isEnabled: false, collectionIntervalMilliseconds: 15000 });
    expect(requests()).toHaveLength(5);
    expect(events).toMatchObject([{ succeeded: true }]);
  });

  it('选定设备复用单事务操作，显式带齐每台版本，不放大范围', async () => {
    const { call, requests } = await open(readNode, () => ({
      southboundNodeId: 3, updatedCount: 2, collectionIntervalMilliseconds: 15000,
    }));
    await call('set_collection_interval', { ...interval, devices: [devices[2], devices[5]] });
    expect(requests().filter(c => c.method !== 'GET')).toMatchObject([{ path: '/api/debug-tools/collection-benchmark/apply-interval', method: 'POST',
      body: { southboundNodeId: 3, collectionIntervalMilliseconds: 15000, logicalDeviceIds: [3, 6], deviceVersions: { '3': 4, '6': 7 } } }]);
  });

  it('拒绝范围歧义、缺失版本、重复设备和越界周期，不触发写入', async () => {
    const { call, requests } = await open();
    for (const args of [interval, { ...whole, allDevices: false }, { ...whole, nodeVersion: undefined },
      { ...whole, expectedDeviceCount: 0 }, { ...whole, devices }, { ...interval, devices: [] },
      { ...interval, devices: [{ id: 2 }] }, { ...interval, devices: [devices[0], devices[0]] },
      { ...whole, collectionIntervalMilliseconds: 999 }, { ...whole, collectionIntervalMilliseconds: 86400001 }]) {
      await call('set_collection_interval', args, true);
    }
    expect(requests()).toHaveLength(0);
  });

  it('HTTP 200 单项冲突也是写入失败，保留失败项和审计，不重试', async () => {
    const { call, requests, events } = await open(readNode, () => batch([3], 3));
    const error = await call('set_collection_interval', whole, true);
    expect(error).toMatchObject({ ok: false, code: 'VERSION_CONFLICT', data: { failureCount: 1, items: [{ targetId: 3 }] } });
    expect(events).toMatchObject([{ succeeded: false }]);
    expect(requests().filter(c => c.method !== 'GET')).toHaveLength(1);
  });

  it.each([403, 404, 409])('选中设备接口返回 %i 时拒绝拆成逐台写或切到整节点', async status => {
    const { call, requests } = await open(readNode, () => Response.json({ title: '无法修改', status }, { status }));
    await call('set_collection_interval', { ...interval, devices }, true);
    expect(requests().filter(c => c.method !== 'GET')).toHaveLength(1);
  });

  it('接口返回数量不足时不能确认成功', async () => {
    const { call, events } = await open(readNode, () => ({ southboundNodeId: 3, updatedCount: 1, collectionIntervalMilliseconds: 15000 }));
    await call('set_collection_interval', { ...interval, devices }, true);
    expect(events[0]?.succeeded).toBe(false);
  });
});

describe('批量启用与整节点订阅', () => {
  it.each([
    ['node', 'southbound-nodes', 'nodeIds', 'START'],
    ['device', 'logical-devices', 'deviceIds', 'START'],
    ['point', 'points', 'pointIds', 'ENABLE'],
    ['application', 'northbound-applications', 'applicationIds', 'START'],
  ])('批量启用 %s 只发送一次请求', async (objectType, path, key, action) => {
    const { call, requests } = await open(undefined, () => batch([1, 2]));
    await call('batch_enable', { objectType, items: devices.slice(0, 2) });
    expect(requests()).toMatchObject([{ method: 'POST', path: '/api/' + path + '/actions/batch',
      body: { action, [key]: [1, 2], versions: { 1: 2, 2: 3 } } }]);
  });

  it('部分成功标为失败且保留各项，缺项、串号、重复或总数不符时也不能报成功', async () => {
    const results = [batch([1, 2], 2), batch([1]), batch([1, 9]), batch([1, 1]), { ...batch([1, 2]), successCount: 1 }];
    const { call, events } = await open(undefined, () => results.shift());
    const args = { objectType: 'device', items: devices.slice(0, 2) };
    const partial = await call('batch_enable', args, true);
    expect(partial.data).toMatchObject({ items: [{ success: true }, { success: false }], successCount: 1, failureCount: 1 });
    while (results.length) await call('batch_enable', args, true);
    expect(events.every(e => !e.succeeded)).toBe(true);
  });

  it('只读不能批改，启用工具拒绝停机、删除和重复对象', async () => {
    const ro = await open(undefined, undefined, 'readOnly');
    await ro.call('set_collection_interval', whole, true);
    await ro.call('batch_enable', { objectType: 'device', items: devices }, true);
    expect(ro.requests()).toHaveLength(0);
    const { call, requests } = await open();
    for (const action of ['stop', 'delete']) await call('batch_enable', { action, objectType: 'device', items: devices }, true);
    await call('batch_enable', { objectType: 'device', items: [devices[0], devices[0]] }, true);
    expect(requests()).toHaveLength(0);
  });

  it('整节点订阅区分新建、已订阅和失败，审计反映部分失败，保留缺失字段', async () => {
    const args = { mode: 'subscribeNode', applicationId: 1, southboundNodeId: 3, mappingTemplateId: 2 };
    const items = [{ logicalDeviceId: 1, outcome: 'created', missingFieldNames: ['湿度'] },
      { logicalDeviceId: 2, outcome: 'skipped' }];
    const { call, requests, events } = await open(undefined, () => ({ items, createdCount: 1, skippedCount: 1, failedCount: items.length - 2 }));
    await call('save_northbound_subscription', { ...args, logicalDeviceId: 1 }, true);
    await call('save_northbound_subscription', { ...args, isEnabled: false }, true);
    const result = await call('save_northbound_subscription', args);
    expect(result.data.items[0].missingFieldNames).toEqual(['湿度']);
    items.push({ logicalDeviceId: 3, outcome: 'failed' });
    const failed = await call('save_northbound_subscription', args, true);
    expect(failed.data).toMatchObject({ createdCount: 1, skippedCount: 1, failedCount: 1 });
    expect(events.filter(e => e.succeeded)).toHaveLength(1);
    expect(requests().map(c => c.path)).toEqual(Array(2).fill('/api/northbound-applications/1/actions/subscribe-node'));
  });
});

describe('局部修改保留未指定的配置', () => {
  const pluginConfiguration = { pluginId: 'modbusTcp', schemaId: 'device', schemaVersion: 1, values: { address: 6 } };
  const device = { id: 9, version: 4, name: '空调', isEnabled: false, collectionIntervalMilliseconds: 60000,
    pluginConfiguration, description: '原说明', southboundNodeId: 3, successCount: 100 };
  const write = () => ({ id: 9, version: 5 });

  it('单台改名保留原周期、停用状态和插件配置，显式 null 清空说明，版本只读一次', async () => {
    const { call, requests } = await open(url => url.pathname.endsWith('/9') ? device : readNode(url), write);
    await call('save_logical_device', { nodeId: 3, deviceId: 9, name: '新名称', description: null });
    expect(requests().filter(c => c.path.endsWith('/9') && c.method === 'GET')).toHaveLength(1);
    expect(requests().at(-1)?.body).toEqual({ name: '新名称', version: 4, isEnabled: false,
      collectionIntervalMilliseconds: 60000, pluginConfiguration, description: null });
  });

  it('设备级轮询创建必填周期，完整更新使用所见版本', async () => {
    const { call, requests } = await open(readNode, write);
    await call('save_logical_device', { nodeId: 3, deviceId: 9, name: '空调', version: 4, isEnabled: false,
      collectionIntervalMilliseconds: 2000, pluginConfiguration: null, description: null });
    await call('save_logical_device', { nodeId: 3, name: '新设备' }, true);
    await call('save_logical_device', { nodeId: 3, name: '新设备', collectionIntervalMilliseconds: 6000 });
    expect(requests().filter(c => c.method !== 'GET').map(c => c.method)).toEqual(['PATCH', 'POST']);
    expect(requests().at(-1)?.body).toMatchObject({ collectionIntervalMilliseconds: 6000, isEnabled: true });
  });

  it('旧版本、串号或缺少原字段时终止局部修改，禁止用新版本覆盖', async () => {
    for (const current of [{ ...device, version: 5 }, { ...device, id: 2 }, { ...device, isEnabled: undefined }]) {
      const { call, requests } = await open(() => current, write);
      await call('save_logical_device', { nodeId: 3, deviceId: 9, version: 4, name: '新名称' }, true);
      expect(requests().map(c => c.method)).toEqual(['GET']);
    }
  });

  it('南向节点保留超时、重试和运行策略，北向应用保留上报筛选策略', async () => {
    const runtimePolicy = { queueWaitTimeoutSeconds: 8, degradationEnabled: false, degradationFailureThreshold: 5,
      degradationRecoverySeconds: 30, writeRefreshDelayMilliseconds: 2500 };
    const node = { id: 9, version: 4, isEnabled: false, timeoutMilliseconds: 10000, retryCount: 1, retryDelayMilliseconds: 500, runtimePolicy };
    const filter = { description: '空调', filterNonNull: false, filterValueChanged: true, fullReportIntervalSeconds: 600, minReportIntervalSeconds: 10 };
    const { call, requests } = await open(url => url.pathname.endsWith('/9') ? (url.pathname.includes('southbound') ? node : { id: 9, version: 4, ...filter }) : undefined, write);
    await call('save_southbound_node', { nodeId: 9, name: '节点', pluginConfiguration });
    expect(requests().at(-1)?.body).toMatchObject({ isEnabled: false, timeoutMilliseconds: 10000, retryCount: 1, retryDelayMilliseconds: 500, runtimePolicy });
    await call('save_northbound_application', { applicationId: 9, name: '北向', pluginConfiguration });
    expect(requests().at(-1)?.body).toMatchObject({ version: 4, clearPassword: false, ...filter });
  });

  it('改点位说明保留读写权限、数值类型和变换参数；单条订阅保留停用状态', async () => {
    const point = { id: 9, version: 4, isEnabled: true, readEnabled: false, writeEnabled: true, dataType: 'int16',
      pluginConfiguration, multiplier: 3, decimalPlaces: 2, unit: '度', offset: 1, readExpression: null, writeExpression: null };
    const { call, requests } = await open(url => url.pathname.includes('points') ? point : { id: 9, version: 4, isEnabled: false }, write);
    await call('save_points', { nodeId: 3, deviceId: 2, pointId: 9, mode: 'updateOne', point: { name: '设温', description: '新说明' } });
    expect(requests().at(-1)?.body).toMatchObject({ readEnabled: false, writeEnabled: true, dataType: 'int16', multiplier: 3, offset: 1, pluginConfiguration });
    await call('save_northbound_subscription', { applicationId: 1, subscriptionId: 9, mode: 'updateOne', logicalDeviceId: 2, mappingTemplateId: 5, deviceName: 'ac' });
    expect(requests().at(-1)?.body).toMatchObject({ isEnabled: false, version: 4 });
  });

  it('透传目标更新和省略时均保留原值透传模式', async () => {
    const { call, requests } = await open(() => ({
      id: 9, version: 4, logicalDeviceId: 3, name: '温度', expression: 'return 23;', historyEnabled: true,
      isEnabled: true, dataType: 'double', updateMode: 'change', intervalMilliseconds: null, statePointId: null, unit: '℃', description: null,
      controlTargets: [{ id: 7, commandPointId: 46, passThrough: true, variableValueJson: null, writeValueJson: null }],
    }), write);
    await call('save_memory_variable', { id: 9, logicalDeviceId: 3, name: '温度设定' });
    expect(requests().at(-1)?.body).toMatchObject({ controlTargets: [{ commandPointId: 46, passThrough: true }] });
    await call('save_memory_variable', { id: 9, logicalDeviceId: 3, name: '温度设定', controlTargets: [{ commandPointId: 47, passThrough: true }] });
    expect(requests().at(-1)?.body).toMatchObject({ controlTargets: [{ commandPointId: 47, passThrough: true }] });
  });

  it('修改内存变量时保留表达式和控制目标，按网关写入格式还原 JSON 值', async () => {
    const { call, requests } = await open(() => ({
      id: 9, version: 4, logicalDeviceId: 3, name: '运行', expression: 'return false;', historyEnabled: true,
      isEnabled: false, dataType: 'boolean', updateMode: 'change', intervalMilliseconds: null, statePointId: 45, unit: null,
      controlTargets: [{ id: 7, commandPointId: 46, variableValueJson: 'false', writeValueJson: '"OFF"' }],
    }), write);
    await call('save_memory_variable', { id: 9, logicalDeviceId: 3, name: '运行状态', description: '设备' });
    expect(requests().at(-1)).toMatchObject({ method: 'PATCH', search: '?version=4', body: {
      expression: 'return false;', isEnabled: false, historyEnabled: true, statePointId: 45,
      controlTargets: [{ commandPointId: 46, variableValue: false, writeValue: 'OFF' }],
    } });
  });

  it('模板未传 fields 走仅更新报文的接口；明确传空数组才整体清空字段', async () => {
    const { call, requests } = await open(() => ({
      id: 9, version: 4, description: '说明', dataTemplateJson: '{"temp":1}', controlTemplateJson: '{}',
      controlResponseTemplateJson: '{}', queryTemplateJson: '{"commandId":"x"}', queryResponseTemplateJson: '{}',
    }), write);
    await call('save_mapping_template', { templateId: 9, name: '模板' });
    expect(requests().at(-1)).toMatchObject({ method: 'PATCH', path: '/api/mapping-templates/9',
      body: { version: 4, description: '说明', dataTemplate: { temp: 1 }, queryTemplate: { commandId: 'x' } } });
    expect(requests().at(-1)?.body).not.toHaveProperty('fields');
    await call('save_mapping_template', { templateId: 9, name: '模板', fields: [] });
    expect(requests().at(-1)).toMatchObject({ method: 'PUT', path: '/api/mapping-templates/9/definition', body: { fields: [] } });
  });
});

describe('配置读取及整对象保护', () => {
  it('批量前只读取精简列表，保留分页信息及父级标识，不泄露插件参数或内部表达式', async () => {
    const row = { id: 4, version: 8, name: '设备', northboundApplicationId: 2, logicalDeviceId: 6,
      expression: '表达式', pluginConfiguration: { pluginId: 'mqtt', values: { password: 'secret' } } };
    const { call } = await open(() => ({ page: 2, pageSize: 1, total: 3, items: [row] }), undefined, 'readOnly');
    for (const [name, args] of [
      ['query_northbound', { resource: 'subscriptions', applicationId: 2 }],
      ['query_memory_variables', {}], ['query_mapping_templates', {}],
    ] as const) {
      const result = await call(name, { ...args, page: 2, pageSize: 1, detail: 'compact' });
      expect(result).toMatchObject({ total: 3, page: 2, pageSize: 1, items: [{ id: 4, version: 8, logicalDeviceId: 6 }] });
      expect(JSON.stringify(result)).not.toMatch(/secret|表达式/);
    }
  });

  it('节点和应用只改名称时无需重填插件文档，创建时仍要求完整插件文档', async () => {
    const pluginConfiguration = { pluginId: 'modbusTcp', schemaId: 'modbusTcp.node', schemaVersion: 1, values: { clientId: '保留' } };
    const { call, requests } = await open(url => url.pathname.endsWith('/9') ? ({
      id: 9, version: 4, description: null, pluginConfiguration, filterNonNull: true, filterValueChanged: false,
      fullReportIntervalSeconds: null, minReportIntervalSeconds: null, isEnabled: false,
      timeoutMilliseconds: 1000, retryCount: 2, retryDelayMilliseconds: 100, runtimePolicy: null,
    }) : undefined, () => ({ id: 9 }));
    for (const [name, args] of [
      ['save_southbound_node', { nodeId: 9 }], ['save_northbound_application', { applicationId: 9 }],
    ] as const) {
      await call(name, { name: '仅改名', ...args });
      expect(requests().at(-1)?.body).toMatchObject({ name: '仅改名', pluginConfiguration });
      await call(name, { name: '新建' }, true);
    }
    expect(requests().map(c => c.method)).toEqual(['GET', 'GET', 'PATCH', 'GET', 'PATCH']);
  });

  it('订阅响应缺少对象、重复对象或统计矛盾时不能记成功', async () => {
    const created = { logicalDeviceId: 3, outcome: 'created' };
    const rows = [[], [created, created], [created]];
    const { call, events } = await open(undefined, () => ({
      items: rows.shift(), createdCount: rows.length === 2 ? 0 : 2, skippedCount: 0, failedCount: 0,
    }));
    for (let i = 0; i < 3; i++) {
      const result = await call('save_northbound_subscription',
        { mode: 'subscribeNode', southboundNodeId: 3, applicationId: 1, mappingTemplateId: 9 }, true);
      expect(result.code).toBe('BATCH_RESULT_INCOMPLETE');
    }
    expect(events.every(e => !e.succeeded)).toBe(true);
  });
});

describe('按南向插件能力保存周期', () => {
  const pluginConfiguration = { pluginId: 'httpClient', schemaId: 'httpClient.node', schemaVersion: 1, values: { script: '原脚本' } };
  const node = { id: 3, version: 7, name: '平台', pluginConfiguration, collectionIntervalMilliseconds: 60000,
    isEnabled: false, timeoutMilliseconds: 5000, retryCount: 0, retryDelayMilliseconds: 0, runtimePolicy: null };

  it('节点创建及改名保留节点周期，按所见版本更新并回查，设备不提交生效值', async () => {
    let stored = { ...node };
    const device = { id: 701, name: '西候 KT-1', version: 1, southboundNodeId: 3,
      collectionIntervalMilliseconds: null, effectiveCollectionIntervalMilliseconds: 60000 };
    const { call, requests } = await open(url => {
      if (url.pathname.endsWith('/3')) return stored;
      if (url.pathname.endsWith('/devices')) return { total: 1, items: [device] };
      if (url.pathname.endsWith('/701')) return device;
    }, (url, body) => {
      if (url.pathname.endsWith('/3')) stored = { ...stored, ...body, version: 8 };
      return url.pathname.endsWith('/devices') ? device : stored;
    });
    await call('save_southbound_node', { name: '平台', pluginConfiguration, collectionIntervalMilliseconds: 60000 });
    expect(requests().find(c => c.method === 'POST')?.body).toMatchObject({ collectionIntervalMilliseconds: 60000 });
    await call('save_southbound_node', { nodeId: 3, name: '改名', version: 7 });
    expect(requests().find(c => c.method === 'PATCH')?.body).toEqual({
      name: '改名', version: 7, collectionIntervalMilliseconds: 60000, pluginConfiguration,
      timeoutMilliseconds: 5000, retryCount: 0, retryDelayMilliseconds: 0, isEnabled: false, runtimePolicy: null,
    });
    expect(requests().at(-1)).toMatchObject({ method: 'GET', path: '/api/southbound-nodes/3' });
    await call('save_logical_device', { nodeId: 3, name: device.name });
    const body = requests().find(c => c.method === 'POST' && c.path.endsWith('/devices'))?.body;
    expect(body).toMatchObject({ name: device.name, collectionIntervalMilliseconds: null });
    expect(body).not.toHaveProperty('effectiveCollectionIntervalMilliseconds');
    const page = await call('query_southbound', { resource: 'devices', nodeId: 3, detail: 'compact' });
    expect(page.items[0]).toMatchObject(device);
  });

  it('拒绝节点缺周期、过期版本、部分设备改节点周期和错误归属，均不发出写操作', async () => {
    const { call, requests } = await open(url => url.pathname.endsWith('/3') ? node : undefined);
    await call('save_southbound_node', { name: '平台', pluginConfiguration }, true);
    await call('save_southbound_node', { name: '平台', nodeId: 3, version: 6 }, true);
    await call('save_southbound_node', { name: '平台', collectionIntervalMilliseconds: 3000,
      pluginConfiguration: { ...pluginConfiguration, pluginId: 'modbusTcp' } }, true);
    for (const [tool, args] of [['save_logical_device', { name: '设备' }], ['set_collection_interval', { devices }]] as const) {
      expect((await call(tool, { ...interval, ...args }, true)).error).toMatch(/节点.*周期/);
    }
    expect(requests().every(c => c.method === 'GET')).toBe(true);
  });

  it('事件驱动不生成默认周期，也不能设置周期', async () => {
    const { call, requests } = await open(url => url.pathname.endsWith('/3') ?
      { ...node, pluginConfiguration: { pluginId: 'mqttClient' }, collectionIntervalMilliseconds: null } : undefined, () => ({ id: 701 }));
    await call('save_logical_device', { nodeId: 3, name: '推送' });
    expect(requests().at(-1)?.body).toMatchObject({ collectionIntervalMilliseconds: null });
    await call('save_logical_device', { ...interval, name: '推送' }, true);
    await call('set_collection_interval', whole, true);
    expect(requests().filter(c => c.method !== 'GET')).toHaveLength(1);
  });
});

describe('北向列表筛选', () => {
  it('500 条订阅按模板及来源在分页前筛选，5 页无遗漏、重复，支持停用和空结果', async () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({
      id: i + 1, logicalDeviceName: 'KT-' + i, southboundNodeName: '平台', deviceName: 'ac_' + i, isEnabled: i !== 50,
      mappingTemplateName: i && i % 50 === 0 ? '智能空调（HTTP）' : '照明',
    }));
    const { call } = await open(url => {
      const q = url.searchParams;
      const filtered = rows.filter(row => Object.entries(row).every(([key, value]) =>
        !q.has(key) || q.getAll(key).includes(String(value))));
      const page = Number(q.get('page'));
      const pageSize = Number(q.get('pageSize'));
      return { page, total: filtered.length, items: filtered.slice((page - 1) * pageSize, page * pageSize) };
    });
    const args = { resource: 'subscriptions', applicationId: 1, mappingTemplateName: '智能空调（HTTP）', pageSize: 2, detail: 'compact' };
    const ids: number[] = [];
    for (let page = 1; page <= 5; page++) {
      const result = await call('query_northbound', { ...args, page });
      expect(result.total).toBe(9);
      ids.push(...result.items.map((i: { id: number }) => i.id));
    }
    expect(ids).toEqual([51, 101, 151, 201, 251, 301, 351, 401, 451]);
    const filtered = await call('query_northbound', { ...args, southboundNodeName: '平台', isEnabled: false });
    expect(filtered).toMatchObject({ total: 1, items: [{ id: 51, mappingTemplateName: args.mappingTemplateName }] });
    for (const key of ['logicalDeviceName', 'southboundNodeName', 'deviceName', 'mappingTemplateName']) {
      expect((await call('query_northbound', { ...args, [key]: '不存在' })).total).toBe(0);
    }
  });

  it('资源不支持的筛选项在发请求前列出可用字段', async () => {
    const { call, requests } = await open();
    const result = await call('query_northbound', { resource: 'subscriptions', applicationId: 1, keyword: 'KT' }, true);
    expect(result.error).toMatch(/keyword.*logicalDeviceName/);
    const typo = await call('query_northbound', { resource: 'subscriptions', applicationId: 1, templateName: 'KT' }, true);
    expect(typo.error).toMatch(/templateName.*mappingTemplateName/);
    await call('query_northbound', { resource: 'applications', deviceName: 'KT' }, true);
    await call('query_northbound', { resource: 'applicationDetail', applicationId: 1, isEnabled: true }, true);
    expect(requests()).toHaveLength(0);
  });
});
