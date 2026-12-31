import { z } from 'zod';
import type { GatewayClient, GatewayQuery } from '../gateway-client.js';
import { defineGatewayTool, runGatewayRead, type GatewayToolDeps } from './helpers.js';
import { allRows, batchStatistics, count, countBy, inspectionSchema, inventory, mapLimited, timeWindow } from './inspection.js';

const backendRow = z.object({
  id: z.number(), occurredAtUtc: z.string(), propertiesJson: z.string().nullish(), traceId: z.string().nullish(),
});
const eventFields = z.object({
  Action: z.enum(['collection.failure', 'collection.recovered']), DeviceId: z.number(),
  Reason: z.string().nullish(), FailedPoints: z.number().optional(), TraceId: z.string().nullish(),
});
const diagnosticRow = z.object({
  occurredAtUtc: z.string(), action: z.string(), message: z.string(), traceId: z.string().nullish(),
  succeeded: z.boolean().nullish(), level: z.string(), commandId: z.string().nullish(), targetId: z.number().optional(),
});
const diagnosticPage = z.object({
  items: z.array(diagnosticRow), nextCursor: z.string().nullable(), scanLimitReached: z.boolean().optional(),
  skippedInvalidLines: z.number().optional(), truncated: z.boolean().optional(),
});
type Diagnostic = z.infer<typeof diagnosticRow>;

const diagnosticStatistics = z.object({
  targetId: z.number(), warningCount: count, actions: z.record(z.string(), count),
  firstWarningAtUtc: z.string().nullable(), lastWarningAtUtc: z.string().nullable(),
  skippedReads: count, retryTraceIds: z.array(z.string()),
});

export async function diagnostics(client: GatewayClient, filter: GatewayQuery) {
  const entries: Diagnostic[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const r = diagnosticPage.parse(await client.diagnosticLogs({ ...filter, limit: 200, cursor }));
    if (r.truncated || r.skippedInvalidLines || (r.scanLimitReached && !r.nextCursor)) {
      throw new Error(`对象 ${filter.targetId} 诊断记录不完整，存在坏行或扫描中断`);
    }
    entries.push(...r.items);
    if (!r.nextCursor) return entries;
    if (seen.has(r.nextCursor)) throw new Error('诊断记录不完整，游标重复');
    seen.add(r.nextCursor);
    cursor = r.nextCursor;
  }
}

async function collectionEvents(client: GatewayClient, window: GatewayQuery) {
  const rows = await allRows((page, pageSize) => client.backendLogs({
    ...window, category: 'QtGateway.Runtime.CollectionRuntime', page, pageSize,
  }), backendRow, row => row.id);
  // 后台按故障转换记录，连续失败可能合并；这里统计日志事件，实际失败批次以历史记录为准。
  return rows.sort((a, b) => Date.parse(a.occurredAtUtc) - Date.parse(b.occurredAtUtc) || a.id - b.id)
    .flatMap(row => {
      const fields = JSON.parse(row.propertiesJson || '{}');
      if (fields?.Action !== 'collection.failure' && fields?.Action !== 'collection.recovered') return [];
      const event = eventFields.parse(fields);
      // 运行时用全角分号分隔原因；一个事件的同一错误码只计一次。
      const codes = new Set(Array.from((event.Reason ?? '').matchAll(/(?:^|；)([A-Z][A-Z0-9_]*)(?:[:：]|$)/g), m => m[1]!));
      return [{
        deviceId: event.DeviceId, at: row.occurredAtUtc, traceId: row.traceId ?? event.TraceId,
        failed: event.Action === 'collection.failure', failedPoints: event.FailedPoints ?? 0,
        codes: codes.size ? [...codes] : ['UNKNOWN'],
      }];
    });
}

function bounds(times: string[]) {
  times.sort((a, b) => Date.parse(a) - Date.parse(b));
  return { first: times[0] ?? null, last: times.at(-1) ?? null };
}

async function warningStatistics(
  client: GatewayClient, window: GatewayQuery, kind: 'SouthboundNode' | 'LogicalDevice', ids: number[],
) {
  return batchStatistics(ids, targetIds => client.statistics('diagnostic-logs', { ...window, kind, targetIds }),
    diagnosticStatistics, r => r.targetId);
}

async function legacyWarnings(client: GatewayClient, filter: GatewayQuery, failedTraces: Set<string | null | undefined>) {
  const warnings = await diagnostics(client, { ...filter, minimumLevel: 'Warning' });
  const skipped = warnings.filter(w => w.action.endsWith('.skipped'));
  const excluded = new Set([
    ...failedTraces, ...skipped.map(s => s.traceId),
    ...warnings.filter(w => w.message.includes('逐点重读')).map(w => w.traceId),
  ]);
  const candidates = new Set(warnings.filter(w => w.action === 'modbus.read' && w.traceId &&
    !excluded.has(w.traceId)).map(w => w.traceId));
  const retries = candidates.size ? await diagnostics(client, {
    ...filter, minimumLevel: 'Information', keyword: '[重试成功]',
  }) : [];
  const times = bounds(warnings.map(w => w.occurredAtUtc));
  return {
    warningCount: warnings.length, actions: countBy(warnings.map(w => w.action)),
    firstWarningAtUtc: times.first, lastWarningAtUtc: times.last, skippedReads: skipped.length,
    retryTraceIds: retries.flatMap(r => r.succeeded && r.traceId && candidates.has(r.traceId) ? [r.traceId] : []),
  };
}

export function logAnalysisTool(deps: GatewayToolDeps) {
  return defineGatewayTool({
    name: 'gateway_analyze_logs',
    title: '分析南向通信异常与恢复',
    description: '汇总节点和设备的警告/错误，按设备关联采集失败、恢复、跳读与同链路重试成功。默认最近 24 小时。未恢复表示窗口末未见恢复日志，当前状态请查采集分析。',
    minScope: 'readOnly',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: inspectionSchema,
    execute: args => runGatewayRead(deps, args.target, async client => {
      return analyzeLogs(client, timeWindow(args, 24), await inventory(client, args), args.detail);
    }),
  });
}

/** 联合巡检共用时间窗口和配置清单，独立查询仍使用自己的默认时间范围。 */
export async function analyzeLogs(
  client: GatewayClient, window: ReturnType<typeof timeWindow>,
  { nodes, devices }: Awaited<ReturnType<typeof inventory>>, detail: 'summary' | 'exceptions' | 'detail',
) {
  // 节点和设备共用同一统计路由，先查节点即可避免在旧网关重复探测。
  const [events, byNode] = await Promise.all([
    collectionEvents(client, window),
    warningStatistics(client, window, 'SouthboundNode', nodes.map(n => n.id)),
  ]);
  const nodeWarnings = await mapLimited(nodes, async node => {
    const stats = byNode?.get(node.id);
    if (stats) return {
      nodeId: node.id, warnings: stats.warningCount, actions: stats.actions,
      first: stats.firstWarningAtUtc, last: stats.lastWarningAtUtc,
    };
    const rows = await diagnostics(client, { ...window, kind: 'SouthboundNode', targetId: node.id, minimumLevel: 'Warning' });
    return { nodeId: node.id, warnings: rows.length, actions: countBy(rows.map(r => r.action)), ...bounds(rows.map(r => r.occurredAtUtc)) };
  });
  const byDevice = await warningStatistics(client, window, 'LogicalDevice', devices.map(d => d.id));
  const items = await mapLimited(devices, async device => {
    const filter = { ...window, kind: 'LogicalDevice', targetId: device.id };
    const timeline = events.filter(event => event.deviceId === device.id);
    const failures = timeline.filter(e => e.failed);
    const failedTraces = new Set(failures.map(f => f.traceId));
    const stats = byDevice?.get(device.id) ?? await legacyWarnings(client, filter, failedTraces);
    // 后台的最终失败优先于同一链路的部分重试成功。
    const succeeded = new Set(stats.retryTraceIds.filter(traceId => !failedTraces.has(traceId)));
    const failureTimes = bounds(failures.map(f => f.at));
    const lastRecoveryAt = timeline.filter(e => !e.failed).at(-1)?.at ?? null;
    const unresolved = timeline.at(-1)?.failed === true;
    return {
      nodeId: device.node.id, deviceId: device.id, name: device.name,
      warningCount: stats.warningCount, actions: stats.actions,
      firstWarningAt: stats.firstWarningAtUtc, lastWarningAt: stats.lastWarningAtUtc,
      failureEvents: failures.length, failedPoints: failures.reduce((n, f) => n + f.failedPoints, 0),
      errorCodes: countBy(failures.flatMap(f => f.codes)),
      firstFailureAt: failureTimes.first, lastFailureAt: failureTimes.last, lastRecoveryAt, unresolved,
      skippedReads: stats.skippedReads, successfulRetryTraces: succeeded.size,
    };
  });
  const affected = items.filter(d => d.warningCount || d.failureEvents);
  const failed = affected.filter(d => d.failureEvents);
  const deviceIds = new Set(devices.map(d => d.id));
  const failures = events.filter(e => e.failed && deviceIds.has(e.deviceId));
  const failureTimes = bounds(failures.map(f => f.at));
  const warningTimes = bounds([
    ...nodeWarnings.flatMap(n => [n.first, n.last]),
    ...items.flatMap(d => [d.firstWarningAt, d.lastWarningAt]),
  ].filter((t): t is string => !!t));
  const deviceExceptions = items.filter(d => d.warningCount || d.failureEvents || d.lastRecoveryAt);
  return {
    ...window, devices: devices.length,
    summary: {
      warningCount: items.reduce((n, d) => n + d.warningCount, 0) + nodeWarnings.reduce((n, w) => n + w.warnings, 0),
      firstWarningAt: warningTimes.first, lastWarningAt: warningTimes.last,
      firstFailureAt: failureTimes.first, lastFailureAt: failureTimes.last,
      affectedDevices: affected.length, failedDevices: failed.length, failureEvents: failures.length,
      failedPoints: failures.reduce((n, f) => n + f.failedPoints, 0), errorCodes: countBy(failures.flatMap(f => f.codes)),
      skippedReads: items.reduce((n, d) => n + d.skippedReads, 0),
      recoveredByRetry: items.filter(d => d.successfulRetryTraces > 0).length,
      recoveredDevices: failed.filter(d => !d.unresolved).length,
      unresolvedDevices: failed.filter(d => d.unresolved).length,
      lastRecoveryAt: bounds(items.flatMap(d => d.lastRecoveryAt ? [d.lastRecoveryAt] : [])).last,
    },
    nodeWarnings: nodeWarnings.filter(n => n.warnings),
    ...(detail === 'summary' ? {} : { items: detail === 'exceptions' ? deviceExceptions : items }),
  };
}
