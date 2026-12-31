import { z } from 'zod';
import { analyzeLogs } from './log-analysis.js';
import type { GatewayClient, GatewayQuery } from '../gateway-client.js';
import { parseShanghaiOrIsoToUtc } from '../shanghai-time.js';
import { defineGatewayTool, runGatewayRead, type GatewayToolDeps } from './helpers.js';
import { allRows, batchStatistics, count, countBy, inspectionSchema, inventory, mapLimited, timeWindow } from './inspection.js';
import { intervalSchema, schedule, southboundCapabilities } from './scheduling.js';

const pointSchema = z.object({
  pointId: z.number(), logicalDeviceId: z.number(), pointName: z.string(),
  isEnabled: z.boolean(), readEnabled: z.boolean(), quality: z.string(),
  collectedAtUtc: z.string().nullable(), errorCode: z.string().nullish(),
});
const batchSchema = z.object({
  id: z.number(), collectedAt: z.string(), values: z.record(z.string(), z.unknown()),
  errors: z.record(z.string(), z.object({ code: z.string().nullish() })),
});

const historyStatistics = z.object({
  logicalDeviceId: z.number(), actual: count, failedBatches: count, failedPoints: count,
  maxGapSeconds: count, valueCount: count, errorCodes: z.record(z.string(), count),
});

async function legacyHistory(client: GatewayClient, logicalDeviceId: number, window: GatewayQuery) {
  const rows = await allRows((page, pageSize) => client.history({
    logicalDeviceId, ...window, sortOrder: 'asc', page, pageSize,
  }), batchSchema, r => r.id);
  let failedBatches = 0, valueCount = 0, maxGapSeconds = 0;
  const errors: string[] = [];
  let previous: number | undefined;
  for (const row of rows) {
    const at = timestamp(row.collectedAt);
    if (previous !== undefined) maxGapSeconds = Math.max(maxGapSeconds, Math.abs(at - previous) / 1000);
    previous = at;
    const failures = Object.values(row.errors);
    if (failures.length) failedBatches++;
    for (const failure of failures) errors.push(failure.code || 'UNKNOWN');
    valueCount += Object.keys(row.values).length;
  }
  return { actual: rows.length, failedBatches, failedPoints: errors.length, valueCount, maxGapSeconds, errorCodes: countBy(errors) };
}

function collectionPercent(success: number, total: number) {
  return total ? Math.round(10000 * success / total) / 100 : null;
}

function timestamp(value: string) {
  const ms = Date.parse(parseShanghaiOrIsoToUtc(value));
  if (!Number.isFinite(ms)) throw new Error('采集时间无效，无法核实采集间隔');
  return ms;
}

export function collectionAnalysisTool(deps: GatewayToolDeps) {
  return defineGatewayTool({
    name: 'gateway_analyze_collection',
    title: '分析设备采集质量',
    description: '只读巡检。汇总实时质量、过期与未采集点位、本次启用累计和指定窗口的历史批次、错误、间隔。默认最近 1 小时，按当前周期估算的缺口不能当作实际漏采。',
    minScope: 'readOnly',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      ...inspectionSchema,
      includeLogs: z.boolean().optional().describe('同时分析相同范围内的通信异常与恢复，返回 logs，复用设备清单'),
    },
    execute: args => runGatewayRead(deps, args.target, async client => {
      const window = timeWindow(args, 1);
      const span = Date.parse(window.toUtc) - Date.parse(window.fromUtc);
      const { nodes, devices } = await inventory(client, args);
      const capabilities = await southboundCapabilities(client);
      const intervalIssues: Array<{ nodeId: number; deviceId: number; name: string; reason: string }> = [];
      const points = await allRows((page, pageSize) => client.latestValues({
        nodeId: args.nodeId, logicalDeviceId: devices.length === 1 ? devices[0]!.id : undefined, page, pageSize,
      }), pointSchema, p => p.pointId);
      const byDevice = new Map<number, typeof points>();
      for (const p of points) {
        const group = byDevice.get(p.logicalDeviceId) ?? [];
        group.push(p);
        byDevice.set(p.logicalDeviceId, group);
      }
      const observedAt = new Date();
      const current = {
        nodes: nodes.length, connectedNodes: nodes.filter(n => n.connectionStatus === 'CONNECTED').length,
        devices: devices.length, disabledDevices: 0, unmonitoredDevices: 0, normalDevices: 0, abnormalDevices: 0,
        points: 0, activePoints: 0, goodPoints: 0, badPoints: 0, unknownPoints: 0, stalePoints: 0, neverCollectedPoints: 0,
      };
      const runtime = { success: 0, failure: 0, missed: 0 };
      const history = {
        actual: 0, failedBatches: 0, failedPoints: 0, valueCount: 0, devicesWithoutRecords: 0,
        estimatedExpected: 0, estimatedShortfall: 0, maxGapSeconds: 0, gapDevices: 0,
      };
      const errors = new Map<string, number>();
      const activeIds = devices.filter(d => d.node.isEnabled && d.isEnabled &&
        byDevice.get(d.id)?.some(p => p.isEnabled && p.readEnabled)).map(d => d.id);
      const [statistics, logs] = await Promise.all([
        batchStatistics(activeIds, logicalDeviceIds => client.statistics('history', { ...window, logicalDeviceIds }),
          historyStatistics, row => row.logicalDeviceId),
        args.includeLogs ? analyzeLogs(client, window, { nodes, devices }, args.detail) : undefined,
      ]);
      const items = await mapLimited(devices, async device => {
        const { id, node, name } = device;
        const base = { nodeId: node.id, deviceId: id, name };
        const configured = byDevice.get(id) ?? [];
        if (configured.length !== device.pointCount) throw new Error(`设备 ${id} 监控点位不完整，请重新查询`);
        current.points += configured.length;
        if (!node.isEnabled || !device.isEnabled) {
          current.disabledDevices++;
          return { ...base, status: 'disabled' };
        }
        const active = configured.filter(p => p.isEnabled && p.readEnabled);
        if (!active.length) {
          current.unmonitoredDevices++;
          return { ...base, status: 'noReadablePoints' };
        }
        current.activePoints += active.length;
        runtime.success += device.successCount;
        runtime.failure += device.failureCount;
        runtime.missed += device.missedCount;

        let interval: number | null = null;
        let intervalError: string | undefined;
        try {
          const mode = schedule(capabilities, node.pluginConfiguration?.pluginId);
          if (mode !== 'event-driven') {
            // 只有旧接口未提供生效字段时才取所属层配置，显式空值表示生效周期异常。
            const configured = mode === 'node-batch' ? node.collectionIntervalMilliseconds : device.collectionIntervalMilliseconds;
            const effective = device.effectiveCollectionIntervalMilliseconds;
            const parsed = intervalSchema.safeParse(effective === undefined ? configured : effective);
            if (parsed.success) interval = parsed.data;
            else intervalError = `${mode === 'node-batch' ? '节点' : '设备'}轮询生效周期缺失或超出 1000～86400000 毫秒`;
          }
        } catch (error) {
          intervalError = (error as Error).message;
        }
        if (intervalError) intervalIssues.push({ ...base, reason: intervalError });
        const issues = [];
        for (const point of active) {
          const { quality, collectedAtUtc, errorCode, pointId, pointName } = point;
          if (quality === 'GOOD') current.goodPoints++;
          else if (quality === 'BAD') current.badPoints++;
          else current.unknownPoints++;
          const stale = !!collectedAtUtc && interval !== null && observedAt.getTime() - timestamp(collectedAtUtc) > 2 * interval;
          if (stale) current.stalePoints++;
          if (!collectedAtUtc) current.neverCollectedPoints++;
          if (stale || !collectedAtUtc || quality !== 'GOOD' || errorCode) {
            issues.push({ pointId, pointName, quality, collectedAtUtc, errorCode, stale });
          }
        }
        const abnormal = !!intervalError || issues.length > 0 || node.runtimeStatus !== 'RUNNING' || node.connectionStatus !== 'CONNECTED';
        if (abnormal) current.abnormalDevices++;
        else current.normalDevices++;

        const { actual, failedBatches, failedPoints, maxGapSeconds, valueCount, errorCodes } =
          statistics?.get(id) ?? await legacyHistory(client, id, window);
        history.valueCount += valueCount;
        for (const [code, total] of Object.entries(errorCodes)) errors.set(code, (errors.get(code) ?? 0) + total);
        // 历史包含人工采集与回采；按当前周期计算下界，不能反推调度器的漏采计数。
        const estimatedExpected = interval === null ? null : Math.floor(span / interval);
        const estimatedShortfall = estimatedExpected === null ? null : Math.max(0, estimatedExpected - actual);
        const gap = interval === null ? null : maxGapSeconds * 1000 >= 2 * interval;
        history.actual += actual;
        history.failedBatches += failedBatches;
        history.failedPoints += failedPoints;
        history.estimatedExpected += estimatedExpected ?? 0;
        history.estimatedShortfall += estimatedShortfall ?? 0;
        history.maxGapSeconds = Math.max(history.maxGapSeconds, maxGapSeconds);
        if (gap) history.gapDevices++;
        if (!actual) history.devicesWithoutRecords++;
        return {
          ...base, status: abnormal ? 'abnormal' : 'normal', intervalMs: interval,
          activePoints: active.length, issues,
          runtime: { success: device.successCount, failure: device.failureCount, missed: device.missedCount },
          history: { actual, failedBatches, failedPoints, estimatedExpected, estimatedShortfall, maxGapSeconds, gap },
        };
      });
      const attempts = runtime.success + runtime.failure;
      const exceptions = items.filter(d => 'history' in d && (d.status === 'abnormal' || d.history.failedBatches ||
        d.history.gap || d.history.estimatedShortfall || d.runtime.failure || d.runtime.missed));
      return {
        observedAt, ...window, current, intervalStatisticsComplete: !intervalIssues.length, intervalIssues,
        ...(logs ? { logs } : {}),
        nodeIssues: nodes.filter(n => n.isEnabled && (n.connectionStatus !== 'CONNECTED' || n.runtimeStatus !== 'RUNNING')),
        runtimeStatistics: { ...runtime, successRate: collectionPercent(runtime.success, attempts), collectionRate: collectionPercent(runtime.success, attempts + runtime.missed) },
        history: { ...history, errorCodes: Object.fromEntries(errors), successRate: collectionPercent(history.actual - history.failedBatches, history.actual) },
        ...(args.detail === 'summary' ? {} : { items: args.detail === 'exceptions' ? exceptions : items }),
      };
    }),
  });
}
