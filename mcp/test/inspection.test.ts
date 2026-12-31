import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createGatewayMcpServer, createStandaloneTargetResolver, type McpScope } from '../src/index.js';
import { startMiniFakeGateway } from './mini-fake-gateway.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function connect(read?: (url: URL) => unknown, scope: McpScope = 'readOnly', write?: Parameters<typeof startMiniFakeGateway>[1]) {
  const gateway = await startMiniFakeGateway(read, write);
  const resolver = createStandaloneTargetResolver([
    { id: 'gw', name: '测试网关', url: gateway.baseUrl, username: 'u', password: 'p' },
  ]);
  const server = createGatewayMcpServer({ resolver, scope });
  const client = new Client({ name: 'test', version: '1' });
  cleanup.push(async () => {
    await client.close();
    await server.close();
    resolver.close();
    await gateway.close();
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name: 'gateway_' + name, arguments: args });
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    if (result.isError) throw new Error(text);
    return JSON.parse(text);
  };
  return { call, calls: gateway.calls, tools: (await client.listTools()).tools };
}

const points = Array.from({ length: 180 }, (_, i) => ({
  pointId: i + 1, logicalDeviceId: 1, pointName: '温度' + i, description: '读数'.repeat(110),
  isEnabled: true, readEnabled: true, quality: i === 108 ? 'BAD' : 'GOOD',
  collectedAtUtc: '2026-12-24T03:00:00Z', errorCode: i === 108 ? 'TIMEOUT' : null,
}));

function paged(url: URL, rows: unknown[]) {
  const page = Number(url.searchParams.get('page'));
  const pageSize = Number(url.searchParams.get('pageSize'));
  return { page, pageSize, total: rows.length, items: rows.slice((page - 1) * pageSize, page * pageSize) };
}

describe('MCP 分页与主动通信权限', () => {
  it.each([50, 100, 200])('每页 %i 条时保留全部记录和第 109 个异常点', async (pageSize) => {
    const { call } = await connect(url => paged(url, points));
    const ids = [];
    for (let page = 1; page <= Math.ceil(points.length / pageSize); page++) {
      const data = await call('query_monitor_values', { action: 'latestPoints', page, pageSize });
      expect(data.truncated).not.toBe(true);
      ids.push(...data.items.map((v: { pointId: number }) => v.pointId));
    }
    expect(ids).toEqual(points.map(p => p.pointId));
  });

  it('诊断游标与整页结果一起返回，不遗漏后半页', async () => {
    const { call } = await connect(() => ({ items: points, nextCursor: 'next' }));
    const data = await call('query_logs', { logType: 'diagnostic', query: { kind: 'LogicalDevice', targetId: 1 } });
    expect(data.items).toHaveLength(180);
    expect(data.nextCursor).toBe('next');
  });

  it('只读令牌不能通过监控查询、独立立即采集或试读触发现场通信', async () => {
    const { call, calls, tools } = await connect();
    await expect(call('query_monitor_values', { action: 'collectNow' })).rejects.toThrow();
    await expect(call('collect_now', { nodeId: 1 })).rejects.toThrow();
    await expect(call('test_connection', { probeTarget: 'pointTestRead', pointId: 10 })).rejects.toThrow();
    expect(tools.map(t => t.name)).not.toContain('gateway_test_connection');
    expect(tools.map(t => t.name)).not.toContain('gateway_collect_now');
    expect(calls).toHaveLength(0);
  });

  it('配置权限可试读、按指定范围立即采集，均不标为只读', async () => {
    const { call, calls, tools } = await connect(undefined, 'configure');
    for (const name of ['gateway_collect_now', 'gateway_test_connection']) {
      expect(tools.find(t => t.name === name)?.annotations?.readOnlyHint).toBe(false);
    }
    await call('collect_now', { nodeId: 1, logicalDeviceId: 2 });
    expect(calls.at(-1)).toMatchObject({
      method: 'POST', path: '/api/data-monitor/actions/collect-now', search: '?nodeId=1&logicalDeviceId=2',
    });
    expect(calls.at(-1)?.body).toBeUndefined();
    expect(await call('test_connection', { probeTarget: 'pointTestRead', pointId: 10 })).toMatchObject({ success: true });
  });
});

const windowArgs = { from: '2026-12-24 10:00:00', to: '2026-12-24 11:00:00' };
const time = (minute: number) => `2026-12-24T02:${String(minute).padStart(2, '0')}:00Z`;
const row = (id: number, minute: number, failed = false) => ({
  id, collectedAt: time(minute), values: { a: 1 }, errors: failed ? { b: { code: 'TIMEOUT' } } : {},
});
const device = (id: number) => ({
  id, name: '设备' + id, isEnabled: id !== 3, southboundNodeId: 1, collectionIntervalMilliseconds: 900000,
  successCount: 8, failureCount: 1, missedCount: 1, pointCount: id === 1 ? 2 : 1,
});

function fixture(url: URL) {
  const q = url.searchParams;
  const list = (items: unknown[]) => ({ items, total: items.length });
  switch (url.pathname) {
    case '/api/southbound-nodes':
      return list([{ id: 1, name: '节点', isEnabled: true, runtimeStatus: 'RUNNING', connectionStatus: 'CONNECTED',
        pluginConfiguration: { pluginId: 'modbusTcp' } }]);
    case '/api/southbound-nodes/1/devices':
      return list([1, 2, 3, 4].map(device));
    case '/api/data-monitor/latest':
      return list([1, 1, 2, 3, 4].map((logicalDeviceId, i) => ({
        pointId: i + 1, logicalDeviceId, pointName: '点' + i, readEnabled: i !== 1, isEnabled: true,
        quality: i === 2 ? 'UNKNOWN' : 'GOOD', collectedAtUtc: i === 0 ? new Date().toISOString() : i === 2 ? null : '2020-01-01T10:00:00Z',
      })));
    case '/api/history': {
      if (q.get('logicalDeviceId') !== '1') return { items: [], totalElements: 0 };
      const page = Number(q.get('page'));
      return { items: page === 1 ? [row(1, 1), row(2, 16, true)] : [row(3, 55)], totalElements: 3, page };
    }
    case '/api/backend-logs':
      return list([
        { id: 2, occurredAtUtc: time(3), propertiesJson: JSON.stringify({ Action: 'collection.recovered', DeviceId: 1, FailedBatches: 1 }) },
        { id: 1, occurredAtUtc: time(2), traceId: 'f', propertiesJson: JSON.stringify({ Action: 'collection.failure', DeviceId: 1, FailedPoints: 3, Reason: 'TIMEOUT:超时' }) },
        { id: 3, occurredAtUtc: time(5), propertiesJson: JSON.stringify({ Action: 'collection.failure', DeviceId: 4, FailedPoints: 2, Reason: 'TIMEOUT:超时' }) },
      ]);
    case '/api/diagnostic-logs': {
      const id = Number(q.get('targetId'));
      const warning = { level: 'warning', action: 'modbus.read', occurredAtUtc: time(1), succeeded: false, message: '[重试失败] 块读', traceId: id === 1 ? 'f' : 'r' };
      if (q.get('kind') === 'SouthboundNode' || id > 2) return { items: [], nextCursor: null };
      if (q.get('keyword')) return { items: [{ ...warning, occurredAtUtc: time(2), level: 'information', succeeded: true, message: '[重试成功] 逐点重读' }], nextCursor: null };
      if (q.get('cursor')) return { items: [warning], nextCursor: null };
      return { items: id === 1 ? [{ ...warning, action: 'modbus.read.skipped' }] : [], nextCursor: 'older', scanLimitReached: true };
    }
  }
}

describe('巡检统计与返回粒度', () => {
  it('原始查询默认完整返回，摘要及异常筛选保留当前页范围与总数', async () => {
    const { call } = await connect(url => paged(url, points));
    const args = { action: 'latestPoints', pageSize: 200 };
    const s = await call('query_monitor_values', { ...args, detail: 'summary' });
    expect(s).toMatchObject({ scope: 'page', total: 180, inspected: 180, exceptionCount: 1 });
    expect(s.items).toBeUndefined();
    const e = await call('query_monitor_values', { ...args, detail: 'exceptions' });
    expect(e.items).toHaveLength(1);
    expect(e.items[0].pointId).toBe(109);
  });

  it('跨页核对历史，区分本次运行累计、窗口数据、停用、只写、未采集和过期值', async () => {
    const { call, calls } = await connect(fixture);
    const result = await call('analyze_collection', { ...windowArgs, detail: 'detail' });
    expect(result.current).toMatchObject({ devices: 4, disabledDevices: 1, activePoints: 3, stalePoints: 1, neverCollectedPoints: 1, normalDevices: 1, abnormalDevices: 2 });
    expect(result.runtimeStatistics).toMatchObject({ success: 24, failure: 3, missed: 3, collectionRate: 80 });
    expect(result.history).toMatchObject({ actual: 3, failedBatches: 1, failedPoints: 1, estimatedExpected: 12, maxGapSeconds: 2340, devicesWithoutRecords: 2 });
    expect(result.items).toHaveLength(4);
    expect(calls.filter(c => c.path === '/api/history')).toHaveLength(4);
    expect(calls.find(c => c.path === '/api/history')?.search).toContain('fromUtc=2026-12-24T02%3A00%3A00.000Z');
    const summary = await call('analyze_collection', { range: '1h', nodeId: 1, logicalDeviceIds: [1] });
    expect(summary.current.devices).toBe(1);
    expect(summary.items).toBeUndefined();
    expect(calls.every(c => c.method === 'GET' || c.path === '/api/auth/login')).toBe(true);
  });

  it('诊断按游标翻页，按设备和链路区分重试成功、跳过、失败后恢复、未恢复', async () => {
    const { call } = await connect(fixture);
    const result = await call('analyze_logs', { ...windowArgs, detail: 'exceptions' });
    expect(result.summary).toMatchObject({
      affectedDevices: 3, warningCount: 3, failedDevices: 2, failedPoints: 5, skippedReads: 1,
      recoveredDevices: 1, unresolvedDevices: 1, recoveredByRetry: 1, errorCodes: { TIMEOUT: 2 },
      firstWarningAt: '2026-12-24 10:01:00', lastRecoveryAt: '2026-12-24 10:03:00',
    });
    expect(result.items.map((i: { deviceId: number }) => i.deviceId)).toEqual([1, 2, 4]);
  });

  it('诊断游标循环、扫描不完整或历史缺页均不能返回正常结论', async () => {
    for (const invalid of [{ nextCursor: 'same' }, { scanLimitReached: true }, { skippedInvalidLines: 1 }]) {
      const { call } = await connect(url => url.pathname === '/api/diagnostic-logs' ? { items: [], nextCursor: null, ...invalid } : fixture(url));
      await expect(call('analyze_logs', windowArgs)).rejects.toThrow(/不完整/);
    }
    const { call } = await connect(url => url.pathname === '/api/history' ? { items: [], totalElements: 2 } : fixture(url));
    await expect(call('analyze_collection', windowArgs)).rejects.toThrow(/不完整/);
  });

  it('严格校验时间与设备范围，避免扩大查询', async () => {
    const { call } = await connect(fixture);
    await expect(call('analyze_collection', { from: windowArgs.from })).rejects.toThrow(/时间/);
    await expect(call('analyze_logs', { from: windowArgs.to, to: windowArgs.from })).rejects.toThrow(/时间/);
    await expect(call('analyze_collection', { logicalDeviceIds: [99] })).rejects.toThrow(/设备/);
  });
});

describe('巡检边界', () => {
  it('混合巡检按插件能力选择生效周期，事件驱动只统计实收，异常周期不影响其他设备', async () => {
    const nodes = ['customHttp', 'customPush', 'modbusTcp'].map((pluginId, i) => ({
      id: i + 1, name: pluginId, pluginConfiguration: { pluginId }, isEnabled: true, runtimeStatus: 'RUNNING',
      connectionStatus: 'CONNECTED', collectionIntervalMilliseconds: i === 0 ? 60000 : null,
    }));
    const devices = [1, 2, 3, 4, 5, 6].map(id => ({
      ...device(id), southboundNodeId: Math.min(3, id), pointCount: 1, isEnabled: id !== 5,
      collectionIntervalMilliseconds: id === 3 ? 30000 : null,
      effectiveCollectionIntervalMilliseconds: id === 1 ? 60000 : id === 3 ? 30000 : null,
    }));
    const { call, calls } = await connect(url => {
      const path = url.pathname;
      if (path === '/api/plugins/southbound') return nodes.map((n, i) => ({
        manifest: { pluginId: n.name, capabilities: [['node-batch'], ['event-driven'], ['collection']][i] },
      }));
      if (path === '/api/southbound-nodes') return paged(url, nodes);
      if (path.endsWith('/devices')) return paged(url, devices.filter(d => path === '/api/southbound-nodes/' + d.southboundNodeId + '/devices'));
      if (path === '/api/data-monitor/latest') return paged(url, devices.map(d => ({
        pointId: d.id, pointName: '温度', logicalDeviceId: d.id, isEnabled: true, readEnabled: d.id !== 6,
        quality: 'GOOD', collectedAtUtc: '2020-01-01T10:00:00Z',
      })));
      return statistics(url);
    });
    const report = await call('analyze_collection', { ...windowArgs, detail: 'detail', includeLogs: true });
    expect(report.logs.devices).toBe(6);
    expect(report.current).toMatchObject({ stalePoints: 2, disabledDevices: 1, unmonitoredDevices: 1 });
    expect(report.history).toMatchObject({ estimatedExpected: 180, actual: 3, estimatedShortfall: 177, gapDevices: 1 });
    expect(report.items[0]).toMatchObject({ intervalMs: 60000, history: { estimatedExpected: 60, actual: 3, gap: true } });
    expect(report.items[1]).toMatchObject({ intervalMs: null, status: 'normal',
      history: { estimatedExpected: null, estimatedShortfall: null, gap: null } });
    expect(report.items[3].status).toBe('abnormal');
    expect(report).toMatchObject({ intervalStatisticsComplete: false,
      intervalIssues: [{ nodeId: 3, deviceId: 4, reason: expect.stringContaining('周期') }] });
    const summary = await call('analyze_collection', { range: '1h', logicalDeviceIds: [1] });
    expect(summary).toMatchObject({ intervalStatisticsComplete: true, history: { estimatedExpected: 60, actual: 3 } });
    Object.assign(devices[0]!, { effectiveCollectionIntervalMilliseconds: '无效' });
    const broken = await call('analyze_collection', { range: '1h', logicalDeviceIds: [1, 3] });
    expect(broken).toMatchObject({ intervalStatisticsComplete: false, intervalIssues: [{ deviceId: 1 }],
      history: { estimatedExpected: 120, actual: 3 } });
    expect((await call('analyze_logs', { range: '1h' })).devices).toBe(6);
    expect(calls.every(c => c.method === 'GET' || c.path === '/api/auth/login')).toBe(true);
  });

  it('原始历史和诊断日志的异常过滤保留翻页信息', async () => {
    const { call } = await connect(fixture);
    const h = await call('query_history', { action: 'records', logicalDeviceId: 1, ...windowArgs, detail: 'exceptions' });
    expect(h).toMatchObject({ page: 1, totalElements: 3, inspected: 2, exceptionCount: 1, items: [{ id: 2 }] });
    const d = await call('query_logs', { logType: 'diagnostic', query: { kind: 'LogicalDevice', targetId: 2 }, detail: 'summary' });
    expect(d).toMatchObject({ inspected: 0, nextCursor: 'older', scanLimitReached: true });
  });

  it('设备最新值正常，窗口内部分失败和采集缺口仍在异常清单中', async () => {
    const { call } = await connect(fixture);
    const report = await call('analyze_collection', { ...windowArgs, detail: 'exceptions' });
    expect(report.items[0]).toMatchObject({ deviceId: 1, status: 'normal', history: { failedPoints: 1, gap: true } });
    expect(report.items.map((d: { deviceId: number }) => d.deviceId)).toEqual([1, 2, 4]);
  });

  it('设备侧 MQTT 不按轮询周期判断过期或缺口', async () => {
    const { call } = await connect(url => url.pathname === '/api/southbound-nodes'
      ? { total: 1, items: [{ id: 1, name: '推送', isEnabled: true, runtimeStatus: 'RUNNING', connectionStatus: 'CONNECTED', pluginConfiguration: { pluginId: 'mqttClient' } }] }
      : fixture(url));
    const report = await call('analyze_collection', { ...windowArgs, logicalDeviceIds: [4] });
    expect(report.current).toMatchObject({ normalDevices: 1, stalePoints: 0 });
    expect(report.history).toMatchObject({ estimatedExpected: 0, estimatedShortfall: 0 });
  });

  it('分页主键重复或点位数与配置不一致时拒绝给出完整统计', async () => {
    for (const invalid of [{ total: 2, items: [row(1, 1), row(1, 2)] }, { total: 1, items: [], page: 2 }]) {
      const { call } = await connect(url => url.pathname === '/api/history' ? invalid : fixture(url));
      await expect(call('analyze_collection', windowArgs)).rejects.toThrow(/不完整/);
    }
    const { call } = await connect(url => url.pathname === '/api/data-monitor/latest' ? { items: [], total: 0 } : fixture(url));
    await expect(call('analyze_collection', windowArgs)).rejects.toThrow(/不完整/);
  });

  it('同链路部分重读成功但仍有失败时不能计入恢复，按错误码去重统计故障事件', async () => {
    const { call } = await connect(url => {
      if (url.pathname === '/api/backend-logs') {
        return { total: 1, items: [{ id: 1, occurredAtUtc: time(5), traceId: 'r', propertiesJson: JSON.stringify({
          Action: 'collection.failure', DeviceId: 2, FailedPoints: 3, Reason: 'TIMEOUT:未响应；BAD_FRAME:帧异常；TIMEOUT:超时',
        }) }] };
      }
      return fixture(url);
    });
    const report = await call('analyze_logs', { ...windowArgs, logicalDeviceIds: [2] });
    expect(report.summary).toMatchObject({
      errorCodes: { TIMEOUT: 1, BAD_FRAME: 1 }, recoveredByRetry: 0, failedDevices: 1, unresolvedDevices: 1,
    });
  });

  it('全网关立即采集必须指明 all，禁止矛盾范围', async () => {
    const { call, calls } = await connect(undefined, 'configure');
    await expect(call('collect_now', {})).rejects.toThrow();
    await expect(call('collect_now', { all: true, nodeId: 1 })).rejects.toThrow();
    expect(calls).toHaveLength(0);
    await call('collect_now', { all: true });
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: '/api/data-monitor/actions/collect-now', search: '' });
  });
});

function statistics(url: URL) {
  const q = url.searchParams;
  if (url.pathname === '/api/history/statistics') {
    return q.getAll('logicalDeviceIds').map(Number).reverse().map(logicalDeviceId => logicalDeviceId === 1
      ? { logicalDeviceId, actual: 3, failedBatches: 1, failedPoints: 1, valueCount: 3, maxGapSeconds: 2340, errorCodes: { TIMEOUT: 1 } }
      : { logicalDeviceId, actual: 0, failedBatches: 0, failedPoints: 0, valueCount: 0, maxGapSeconds: 0, errorCodes: {} });
  }
  if (url.pathname === '/api/diagnostic-logs/statistics') {
    return q.getAll('targetIds').map(Number).map(targetId => {
      const count = q.get('kind') === 'LogicalDevice' && targetId <= 2 ? 3 - targetId : 0;
      return {
        targetId, warningCount: count, actions: count ? { 'modbus.read': 1, ...(count === 2 && { 'modbus.read.skipped': 1 }) } : {},
        firstWarningAtUtc: count ? time(1) : null, lastWarningAtUtc: count ? time(1) : null,
        skippedReads: count === 2 ? 1 : 0, retryTraceIds: count === 1 ? ['r'] : [],
      };
    });
  }
  return fixture(url);
}

describe('批量统计与旧网关兼容', () => {
  it('与逐台查询的历史、诊断及设备明细一致，跳过停用设备的历史', async () => {
    const legacy = await connect(fixture);
    const batch = await connect(statistics);
    const args = { ...windowArgs, detail: 'detail' };
    const old = await legacy.call('analyze_collection', args);
    const current = await batch.call('analyze_collection', args);
    expect(current.history).toEqual(old.history);
    expect(current.items.map((i: {history: unknown}) => i.history)).toEqual(old.items.map((i: {history: unknown}) => i.history));
    expect(await batch.call('analyze_logs', args)).toEqual(await legacy.call('analyze_logs', args));
    const calls = batch.calls.filter(c => c.path.endsWith('/statistics'));
    expect(calls).toHaveLength(3);
    expect(new URLSearchParams(calls[0]!.search).getAll('logicalDeviceIds')).toEqual(['1', '2', '4']);
    expect(batch.calls.some(c => ['/api/history', '/api/diagnostic-logs'].includes(c.path))).toBe(false);
  });

  it('旧网关按接口缓存缺失状态，保留逐页明细及已支持的批量接口', async () => {
    const { call, calls } = await connect(url => url.pathname === '/api/history/statistics' ? undefined : statistics(url));
    await call('analyze_collection', windowArgs);
    await call('analyze_collection', windowArgs);
    await call('analyze_logs', windowArgs);
    expect(calls.filter(c => c.path === '/api/history/statistics')).toHaveLength(1);
    expect(calls.filter(c => c.path === '/api/history')).toHaveLength(8);
    expect(calls.filter(c => c.path === '/api/diagnostic-logs/statistics')).toHaveLength(2);
  });

  it.each([403, 500, 409, 404])('权限、服务或业务错误 %i 不能回退明细', async status => {
    const { call, calls } = await connect(url => url.pathname.endsWith('/statistics')
      ? Response.json({ status, title: '拒绝统计', code: 'STATISTICS_ERROR' }, { status }) : fixture(url));
    await expect(call('analyze_collection', windowArgs)).rejects.toThrow();
    expect(calls.some(c => c.path === '/api/history')).toBe(false);
  });

  it('跨页清单按百台分组，分别核对每组结果', async () => {
    const devices = Array.from({ length: 201 }, (_, i) => device(i + 10));
    const { call, calls } = await connect(url => {
      if (url.pathname === '/api/southbound-nodes/1/devices') return paged(url, devices);
      if (url.pathname === '/api/data-monitor/latest') return paged(url, devices.map(d => ({
        pointId: d.id, pointName: d.name, logicalDeviceId: d.id, isEnabled: true,
        readEnabled: true, quality: 'GOOD', collectedAtUtc: time(15),
      })));
      return statistics(url);
    });
    const result = await call('analyze_collection', windowArgs);
    expect(result.history.devicesWithoutRecords).toBe(201);
    const requests = calls.filter(c => c.path === '/api/history/statistics');
    expect(requests.map(c => new URLSearchParams(c.search).getAll('logicalDeviceIds').length)).toEqual([100, 100, 1]);
  });

  it('批量诊断也以同链路后台最终失败为准', async () => {
    const { call } = await connect(url => url.pathname === '/api/backend-logs'
      ? { total: 1, items: [{ id: 1, occurredAtUtc: time(5), traceId: 'r',
          propertiesJson: JSON.stringify({ Action: 'collection.failure', DeviceId: 2, FailedPoints: 1 }) }] }
      : statistics(url));
    const result = await call('analyze_logs', { ...windowArgs, logicalDeviceIds: [2] });
    expect(result.summary).toMatchObject({ recoveredByRetry: 0, unresolvedDevices: 1 });
  });

  it('旧网关返回空的 405 时节点和设备共用一次探测', async () => {
    const { call, calls } = await connect(url => url.pathname === '/api/diagnostic-logs/statistics'
      ? Response.json({}, { status: 405 }) : fixture(url));
    expect((await call('analyze_logs', windowArgs)).summary.warningCount).toBe(3);
    expect(calls.filter(c => c.path.endsWith('/statistics'))).toHaveLength(1);
  });

  it('重复的设备统计不能覆盖另一个设备', async () => {
    const { call } = await connect(url => {
      const rows = statistics(url);
      if (url.pathname === '/api/history/statistics' && Array.isArray(rows)) rows[1] = rows[0]!;
      return rows;
    });
    await expect(call('analyze_collection', windowArgs)).rejects.toThrow(/重复/);
  });

  it('批量结果缺少对象时不返回健康结论', async () => {
    for (const name of ['analyze_collection', 'analyze_logs']) {
      const { call } = await connect(url => url.pathname.endsWith('/statistics') ? [] : fixture(url));
      await expect(call(name, windowArgs)).rejects.toThrow(/不完整/);
    }
  });
});

describe('诊断工具的筛选与现场结果', () => {
  it.each(['operation', 'backend', 'diagnostic', 'object', 'command'])('%s 归一时间键，拒绝冲突和无效条件', async logType => {
    const { call, calls } = await connect(() => ({ items: [] }));
    const query = ['diagnostic', 'object'].includes(logType) ? { kind: 'LogicalDevice', targetId: 1 } : {};
    const logs = (extra: object) => call('query_logs', { logType, query: { ...query, ...extra } });
    await logs(windowArgs);
    const sent = new URLSearchParams(calls.at(-1)!.search);
    expect(sent.get('fromUtc')).toBe('2026-12-24T02:00:00.000Z');
    expect(sent.get('toUtc')).toBe('2026-12-24T03:00:00.000Z');
    expect(sent.has('from')).toBe(false);
    await expect(logs({ ...windowArgs, since: time(50) })).rejects.toThrow();
    await expect(logs({ from: 'invalid' })).rejects.toThrow();
    await expect(logs({ tyop: 'abc' })).rejects.toThrow();
    expect(calls.filter(x => x.method === 'GET')).toHaveLength(1);
  });

  it('对象日志拒绝错误分页，缺少设备或历史参数不发请求', async () => {
    const { call, calls } = await connect();
    await expect(call('query_logs', { logType: 'object', query: { kind: 'LogicalDevice', targetId: 1, pageSize: 10 } })).rejects.toThrow(/limit/);
    await expect(call('check_expression', { mode: 'memoryVariableCheck', dataType: 'double', expression: '1' })).rejects.toThrow(/logicalDeviceId/);
    await expect(call('query_history', { action: 'records', logicalDeviceId: 1 })).rejects.toThrow(/from/);
    expect(calls).toHaveLength(0);
  });

  it('旧版忽略质量时跨页核对再分页，不把正常变量当成异常', async () => {
    const vars = Array.from({ length: 204 }, (_, i) => ({ id: i + 1, quality: i > 201 ? 'bad' : 'good' }));
    const { call } = await connect(url => paged(url, vars));
    const result = await call('query_monitor_values', { action: 'latestMemoryVariables', quality: 'BAD', page: 2, pageSize: 1 });
    expect(result).toMatchObject({ total: 2, page: 2, items: [{ id: 204, quality: 'bad' }] });
  });

  it('新网关直接按质量分页，联合巡检只查一次节点和设备清单', async () => {
    const { call, calls } = await connect(url => url.pathname.includes('memory-variables')
      ? { items: [], total: 0, appliedQuality: url.searchParams.get('quality') } : fixture(url));
    await call('query_monitor_values', { action: 'latestMemoryVariables', quality: 'BAD' });
    expect(calls.at(-1)!.search).toContain('quality=BAD');
    const result = await call('analyze_collection', { ...windowArgs, includeLogs: true });
    expect(result.logs.summary.recoveredDevices).toBe(1);
    expect(calls.filter(x => x.path === '/api/southbound-nodes/1/devices')).toHaveLength(1);
    expect(calls.filter(x => x.path === '/api/southbound-nodes')).toHaveLength(1);
  });

  it('旧版只返回受理，不能重复触发或宣称采集成功', async () => {
    const { call, calls } = await connect(undefined, 'configure', () => ({ deviceCount: 1 }));
    const r = await call('collect_now', { logicalDeviceId: 1, waitForCompletion: true });
    expect(r.data).toMatchObject({ status: 'accepted', completionVerified: false });
    expect(calls.filter(x => x.path.endsWith('collect-now'))).toHaveLength(1);
  });

  it('采集超时保留未完成设备，业务失败保留原始诊断', async () => {
    const { call } = await connect(undefined, 'configure', url => {
      if (url.pathname.endsWith('collect-now')) return { status: 'timeout', deviceCount: 1, items: [{ logicalDeviceId: 7, status: 'timeout' }] };
      if (url.pathname.endsWith('test-read')) return { pointId: 10, success: false, errorCode: 'MODBUS_READ_FAILED', error: '非法数据地址' };
      if (url.pathname.includes('expression')) return { read: { isValid: false, errorCode: 'POINT_EXPRESSION_INVALID' } };
      return { isSuccess: false, errorCode: 'MQTT_START_FAILED' };
    });
    await expect(call('collect_now', { logicalDeviceId: 7, waitForCompletion: true })).rejects.toThrow(/timeout/);
    await expect(call('test_connection', { probeTarget: 'pointTestRead', pointId: 10 })).rejects.toThrow(/非法数据地址/);
    await expect(call('test_connection', { probeTarget: 'northboundEndpoint', applicationId: 1 })).rejects.toThrow(/MQTT_START_FAILED/);
    const v = await call('check_expression', { mode: 'pointCheck', dataType: 'double', readExpression: 'raw *' });
    expect(v).toMatchObject({ valid: false, read: { isValid: false } });
  });

  it('批量试读仅旧版路由缺失时串行回退，缓存不支持的路由', async () => {
    const { call, calls } = await connect(undefined, 'configure', url => {
      if (url.pathname === '/api/points/actions/test-read') return Response.json({}, { status: 404 });
      return { pointId: Number(url.pathname.split('/')[3]), success: true };
    });
    const args = { probeTarget: 'pointTestRead', pointIds: [11, 10] };
    for (let i = 0; i < 2; i++) expect(await call('test_connection', args)).toMatchObject({ mode: 'individual', items: [{ pointId: 11 }, { pointId: 10 }] });
    expect(calls.filter(x => x.path === '/api/points/actions/test-read')).toHaveLength(1);
    expect(calls.filter(x => x.path.endsWith('test-read'))).toHaveLength(5);
  });

  it.each([403, 404, 409, 500])('批量试读失败 %i 不重复探测', async status => {
    const { call, calls } = await connect(undefined, 'configure', () => Response.json({ code: 'DENIED' }, { status }));
    await expect(call('test_connection', { probeTarget: 'pointTestRead', pointIds: [1, 2] })).rejects.toThrow();
    expect(calls.filter(x => x.path.endsWith('test-read'))).toHaveLength(1);
  });

  it('主动探测拒绝混用对象、重复点位和覆盖已保存的通信参数', async () => {
    const { call, calls } = await connect(undefined, 'configure');
    await expect(call('test_connection', { probeTarget: 'pointTestRead', pointIds: [1, 1] })).rejects.toThrow(/重复/);
    await expect(call('test_connection', { probeTarget: 'southboundNode', nodeId: 1, retryCount: 0 })).rejects.toThrow(/已保存/);
    await expect(call('test_connection', { probeTarget: 'northboundEndpoint', nodeId: 1 })).rejects.toThrow(/不匹配/);
    expect(calls).toHaveLength(0);
  });

  it('批量拒绝缺失、重复、未请求的返回行，避免误报成功', async () => {
    const { call } = await connect(undefined, 'configure', () => [{ pointId: 1, success: true }, { pointId: 1, success: true }]);
    await expect(call('test_connection', { probeTarget: 'pointTestRead', pointIds: [1, 2] })).rejects.toThrow(/不完整/);
  });
});

describe('诊断返回字段和旧版探测', () => {
  it('插件简表和单插件筛选按真实 manifest 返回', async () => {
    const { call } = await connect(() => ['mqtt', 'modbusTcp'].map(pluginId => ({ manifest: { pluginId }, schemas: [1] })));
    const args = { resource: 'southboundPlugins', pluginId: 'modbusTcp' };
    expect(await call('get_runtime_overview', { ...args, detail: 'summary' })).toEqual([{ pluginId: 'modbusTcp' }]);
    expect(await call('get_runtime_overview', args)).toEqual([{ manifest: { pluginId: 'modbusTcp' }, schemas: [1] }]);
  });

  it('旧版按 ID 探测沿用端点上下文，不在工具结果中返回配置', async () => {
    const pluginConfiguration = { pluginId: 'mqtt', schemaId: 'mqtt.endpoint', schemaVersion: 1, values: { clientId: 'test' } };
    const { call, calls } = await connect(() => ({ pluginConfiguration }), 'configure', url =>
      url.pathname.includes('test-saved-') ? Response.json({}, { status: 405 }) : { isSuccess: true });
    const result = await call('test_connection', { probeTarget: 'northboundEndpoint', applicationId: 6 });
    expect(result).toMatchObject({ stage: 'mqttHandshake', success: true });
    expect(result.pluginConfiguration).toBeUndefined();
    expect(calls.at(-1)).toMatchObject({ path: '/api/northbound-applications/6/actions/test-endpoint', body: { pluginConfiguration } });
  });

  it('同一范围联合分析返回独立分析的等价结果，共用设备清单且仅读一次插件目录', async () => {
    const { call, calls } = await connect(statistics);
    const args = { ...windowArgs, nodeId: 1, detail: 'exceptions' };
    const combined = await call('analyze_collection', { ...args, includeLogs: true });
    expect(calls.filter(c => c.path === '/api/plugins/southbound')).toHaveLength(1);
    expect(calls.filter(c => c.method === 'GET')).toHaveLength(8);
    expect(combined.logs).toEqual(await call('analyze_logs', args));
    expect(combined.history).toEqual((await call('analyze_collection', args)).history);
  });

  it('设备不完整或等待结果与范围不符时不能返回成功', async () => {
    const { call } = await connect(undefined, 'configure', () =>
      ({ deviceCount: 1, status: 'completed', items: [{ logicalDeviceId: 8, status: 'completed' }] }));
    await expect(call('collect_now', { logicalDeviceId: 7, waitForCompletion: true })).rejects.toThrow(/设备不符/);
  });
});
