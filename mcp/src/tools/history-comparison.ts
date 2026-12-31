import { z } from 'zod';
import type { GatewayClient } from '../gateway-client.js';
import { parseShanghaiOrIsoToUtc } from '../shanghai-time.js';
import { defineGatewayTool, runGatewayRead, targetSchema, type GatewayToolDeps } from './helpers.js';
import { forEachRow, mapLimited, timeWindow } from './inspection.js';

const historyColumns = z.record(z.string(), z.unknown());
const historyRow = z.object({
  id: z.number(), collectedAt: z.string(), collectedAtUtc: z.string().optional(),
  variableComputedAtUtc: z.record(z.string(), z.string()).optional(),
  values: historyColumns, errors: historyColumns, variableValues: historyColumns.optional(), variableErrors: historyColumns.optional(),
});
const historySource = z.strictObject({
  logicalDeviceId: z.number().int().positive(), pointName: z.string().min(1),
  sourceType: z.enum(['point', 'memoryVariable']).default('point'),
});
type Source = z.infer<typeof historySource>;
export type Sample = { time: number; value: string | number | boolean | null };

/** 只保留选定字段。批次中缺失、错误或非标量的值不进入配对分母。 */
export async function readSamples(client: GatewayClient, logicalDeviceId: number, window: ReturnType<typeof timeWindow>, sources: Source[]) {
  const series = new Map<string, Sample[]>();
  const columns = new Map(sources.map(s => [s.sourceType + ':' + s.pointName, s]));
  const from = Date.parse(window.fromUtc), to = Date.parse(window.toUtc);
  const previous = new Map<string, string>();
  for (const key of columns.keys()) series.set(key, []);
  await forEachRow((page, pageSize) => client.history({ logicalDeviceId, ...window, page, pageSize, sortOrder: 'asc' }),
    historyRow, r => r.id, row => {
      const collected = Date.parse(row.collectedAtUtc ?? parseShanghaiOrIsoToUtc(row.collectedAt));
      if (!Number.isFinite(collected)) throw new Error(`历史批次 #${row.id} 采集时间无效`);
      for (const [key, s] of columns) {
        const variable = s.sourceType === 'memoryVariable';
        const raw = (variable ? row.variableValues : row.values)?.[s.pointName];
        const errors = variable ? row.variableErrors : row.errors;
        // 变量按轮次对齐，可能沿用旧计算结果。没有实际计算时间时不能当作本轮新样本。
        const computed = row.variableComputedAtUtc?.[s.pointName];
        const time = variable ? Date.parse(computed ?? '') : collected;
        const repeated = variable && previous.get(key) === computed;
        if (variable && computed) previous.set(key, computed);
        const valid = !repeated && time >= from && time <= to && !Object.hasOwn(errors ?? {}, s.pointName) &&
          (typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'string');
        series.get(key)!.push(valid ? { time, value: raw } : { time: collected, value: null });
      }
    });
  for (const samples of series.values()) samples.sort((a, b) => a.time - b.time);
  return series;
}

function compareSamples(left: Sample[], right: Sample[], maxDelay: number, tolerance: number) {
  const anomalyPeriods: Array<{ reason: string; from: Date; to: Date; count: number }> = [];
  let active: typeof anomalyPeriods[number] | undefined;
  function anomaly(reason: string, start: number, end = start) {
    if (active?.reason === reason) {
      active.count++;
      active.to = new Date(Math.max(active.to.getTime(), end));
    } else {
      active = { reason, from: new Date(start), to: new Date(end), count: 1 };
      anomalyPeriods.push(active);
    }
  }
  let i = 0, j = 0, paired = 0, matched = 0, oldInvalid = 0, newInvalid = 0;
  let maxDeviation: number | null = null;
  // 两路按时间升序，最早可配的样本先配，每个样本至多使用一次。
  while (i < left.length || j < right.length) {
    const a = left[i], b = right[j];
    if (a?.value === null) { oldInvalid++; i++; anomaly('oldInvalid', a.time); continue; }
    if (b?.value === null) { newInvalid++; j++; anomaly('newInvalid', b.time); continue; }
    if (!b || (a && a.time < b.time - maxDelay)) { i++; anomaly('oldUnpaired', a!.time); continue; }
    if (!a || b.time < a.time - maxDelay) { j++; anomaly('newUnpaired', b.time); continue; }
    i++; j++; paired++;
    let agrees = a.value === b.value;
    if (typeof a.value === 'number' && typeof b.value === 'number') {
      const deviation = Math.abs(a.value - b.value);
      maxDeviation = Math.max(maxDeviation ?? 0, deviation);
      agrees = deviation <= tolerance;
    }
    if (agrees) { matched++; active = undefined; }
    else anomaly('deviation', Math.min(a.time, b.time), Math.max(a.time, b.time));
  }
  const oldSamples = left.length - oldInvalid, newSamples = right.length - newInvalid;
  return { oldSamples, newSamples, oldInvalid, newInvalid, paired, matched, oldUnpaired: oldSamples - paired,
    newUnpaired: newSamples - paired, agreementRate: paired ? Math.round(10000 * matched / paired) / 100 : null,
    maxDeviation, anomalyPeriods: anomalyPeriods.sort((a, b) => a.from.getTime() - b.from.getTime()) };
}

export function historyComparisonTool(deps: GatewayToolDeps) {
  return defineGatewayTool({
    name: 'gateway_compare_history', title: '对比多设备采集历史',
    description: '在同一北京时间窗口按最早可配样本一对一比较，多组点位共享设备历史。数值用绝对容差，其他标量精确匹配。agreementRate 为有效配对一致百分比。',
    minScope: 'readOnly', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      target: targetSchema, from: z.string(), to: z.string(), pairs: z.array(z.strictObject({ oldSource: historySource, newSource: historySource })).min(1),
      maxTimeDifferenceSeconds: z.number().nonnegative(), tolerance: z.number().nonnegative().default(0),
    },
    execute: ({ target, from, to, pairs, maxTimeDifferenceSeconds, tolerance }) => runGatewayRead(deps, target, async client => {
      const window = timeWindow({ from, to, detail: 'detail' }, 1);
      const sources = pairs.flatMap(p => [p.oldSource, p.newSource]);
      const byDevice = new Map(await mapLimited([...new Set(sources.map(s => s.logicalDeviceId))], async deviceId =>
        [deviceId, await readSamples(client, deviceId, window, sources.filter(s => s.logicalDeviceId === deviceId))] as const));
      const samples = (s: Source) => byDevice.get(s.logicalDeviceId)!.get(s.sourceType + ':' + s.pointName)!;
      return { ...window, maxTimeDifferenceSeconds, tolerance,
        note: '按实际采集和计算时间配对。缺值、错误、未提供计算时间及沿用或窗口外的变量值计入 invalid。变量仅覆盖批次对齐的历史。',
        items: pairs.map(p => ({ ...p, ...compareSamples(samples(p.oldSource), samples(p.newSource), maxTimeDifferenceSeconds * 1000, tolerance) })) };
    }),
  });
}
