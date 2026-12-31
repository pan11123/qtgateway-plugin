import { z } from 'zod';
import type { GatewayClient } from '../gateway-client.js';
import { parseShanghaiOrIsoToUtc } from '../shanghai-time.js';
import { targetSchema } from './helpers.js';

export const detailSchema = z.enum(['summary', 'exceptions', 'detail']);
export const pageDetailSchema = detailSchema.default('detail').describe('列表默认完整明细，summary 和 exceptions 仅统计或筛选本页');
export const configPageDetailSchema = z.enum(['detail', 'summary', 'exceptions', 'compact']).default('detail')
  .describe('列表默认完整明细，compact 只保留本页标识、名称、版本、启用状态和配置摘要，适合批量操作前后核对');
type Detail = z.infer<typeof detailSchema>;

export const inspectionSchema = {
  target: targetSchema,
  nodeId: z.number().int().positive().optional(),
  logicalDeviceIds: z.array(z.number().int().positive()).min(1).optional().describe('仅检查这些逻辑设备，省略则检查所选范围全部设备'),
  range: z.enum(['1h', '24h', '7d']).optional().describe('相对当前时间，与 from、to 二选一'),
  from: z.string().optional().describe('北京时间起点，与 to 成对提供'),
  to: z.string().optional().describe('北京时间终点，跨度最多 30 天'),
  detail: detailSchema.default('summary').describe('summary 汇总，exceptions 附异常设备，detail 附全部设备'),
};

type Filter = z.infer<z.ZodObject<typeof inspectionSchema>>;

export function timeWindow(args: Filter, defaultHours: number) {
  if (args.from !== undefined || args.to !== undefined) {
    if (!args.from || !args.to || args.range) throw new Error('请提供完整的 from、to 时间范围，不能与 range 同用');
    const fromUtc = parseShanghaiOrIsoToUtc(args.from);
    const toUtc = parseShanghaiOrIsoToUtc(args.to);
    const duration = Date.parse(toUtc) - Date.parse(fromUtc);
    if (!fromUtc.endsWith('Z') || !toUtc.endsWith('Z') || !(duration > 0 && duration <= 30 * 86400000)) {
      throw new Error('时间区间无效，截止时间必须晚于起始时间且跨度不超过 30 天');
    }
    return { fromUtc, toUtc };
  }
  const hours = args.range ? { '1h': 1, '24h': 24, '7d': 168 }[args.range] : defaultHours;
  const now = Date.now();
  return { fromUtc: new Date(now - hours * 3600000).toISOString(), toUtc: new Date(now).toISOString() };
}

// 同一台现场网关最多并行读四个对象；一旦出错停止派发，不能用部分数据生成健康结论。
export async function mapLimited<T, R>(items: T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const output: R[] = [];
  let index = 0;
  async function worker() {
    while (index < items.length) {
      const i = index++;
      try {
        output[i] = await read(items[i]!);
      } catch (error) {
        index = items.length;
        throw error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
  return output;
}

export const count = z.number().int().nonnegative();

/** 限制查询串长度，逐批核对每个对象，拒绝把部分结果当作无异常。 */
export async function batchStatistics<T>(
  ids: number[], read: (ids: number[]) => Promise<unknown>, schema: z.ZodType<T>, key: (row: T) => number,
) {
  const result = new Map<number, T>();
  for (let i = 0; i < ids.length; i += 100) {
    const group = ids.slice(i, i + 100);
    const response = await read(group);
    if (response === undefined && !i) return undefined;
    const expected = new Set(group);
    for (const row of z.array(schema).parse(response)) {
      const id = key(row);
      if (!expected.delete(id)) throw new Error('批量统计不完整，返回了重复或未请求的对象');
      result.set(id, row);
    }
    if (expected.size) throw new Error('批量统计不完整，缺少请求的对象');
  }
  return result;
}

const pageSchema = z.object({
  items: z.array(z.unknown()),
  total: z.number().int().nonnegative().optional(),
  totalElements: z.number().int().nonnegative().optional(),
  page: z.number().optional(),
  truncated: z.boolean().optional(),
});

export async function allRows<T>(
  read: (page: number, pageSize: number) => Promise<unknown>,
  schema: z.ZodType<T>,
  id: (row: T) => number | string,
): Promise<T[]> {
  const rows: T[] = [];
  await forEachRow(read, schema, id, row => rows.push(row));
  return rows;
}

// 监控接口用 total，历史接口用 totalElements。逐页核对总数和主键，长窗口查询可以只保留选定的列。
export async function forEachRow<T>(
  read: (page: number, pageSize: number) => Promise<unknown>,
  schema: z.ZodType<T>,
  id: (row: T) => number | string,
  visit: (row: T) => void,
) {
  const ids = new Set<number | string>();
  let total: number | undefined;
  for (let page = 1; ; page++) {
    const response = pageSchema.parse(await read(page, 200));
    const expected = response.total ?? response.totalElements;
    total ??= expected;
    if (total === undefined || expected !== total || response.truncated ||
        (response.page !== undefined && response.page !== page)) {
      throw new Error('分页结果不完整，页码或总数发生变化，请重新查询');
    }
    for (const item of response.items) {
      const row = schema.parse(item);
      const key = id(row);
      if (ids.has(key)) throw new Error('分页结果不完整，记录重复或缺失，请重新查询');
      ids.add(key);
      visit(row);
    }
    if (ids.size > total || (!response.items.length && ids.size < total)) {
      throw new Error('分页结果不完整，记录重复或缺失，请重新查询');
    }
    if (ids.size === total) return;
  }
}

// 单台周期格式错误时按无效值报告，保留 undefined 以识别没有生效周期字段的旧网关。
const reportedInterval = z.number().nullish().catch(null);
const nodeSchema = z.object({
  id: z.number(), name: z.string(), isEnabled: z.boolean(),
  collectionIntervalMilliseconds: reportedInterval,
  runtimeStatus: z.string().nullish(), connectionStatus: z.string().nullish(), lastError: z.string().nullish(),
  pluginConfiguration: z.object({ pluginId: z.string() }).nullish(),
});
const deviceSchema = z.object({
  id: z.number(), name: z.string(), version: z.number().optional(), isEnabled: z.boolean(), southboundNodeId: z.number(),
  collectionIntervalMilliseconds: reportedInterval, effectiveCollectionIntervalMilliseconds: reportedInterval,
  pointCount: z.number(),
  successCount: z.number(), failureCount: z.number(), missedCount: z.number(),
});

export async function inventory(client: GatewayClient, args: Filter) {
  const allNodes = await allRows((page, pageSize) => client.southboundNodes({ page, pageSize }), nodeSchema, n => n.id);
  const nodes = allNodes.filter(n => !args.nodeId || n.id === args.nodeId);
  if (args.nodeId && !nodes.length) throw new Error('指定的南向节点不存在');
  const selected = new Set(args.logicalDeviceIds);
  const groups = await mapLimited(nodes, async node => {
    const devices = await allRows((page, pageSize) => client.logicalDevices(node.id, { page, pageSize }), deviceSchema, d => d.id);
    if (devices.some(d => d.southboundNodeId !== node.id)) throw new Error('设备清单与所属节点不符，请重新查询');
    return devices.filter(d => !selected.size || selected.has(d.id)).map(d => ({ ...d, node }));
  });
  const devices = groups.flat();
  if (selected.size && devices.length !== selected.size) throw new Error('指定的逻辑设备不存在或不属于所选节点');
  const nodeIds = new Set(devices.map(d => d.node.id));
  return { nodes: selected.size ? nodes.filter(n => nodeIds.has(n.id)) : nodes, devices };
}

export function countBy(keys: string[]) {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return Object.fromEntries(counts);
}

// 只透出核对范围和版本需要的字段，插件连接参数和表达式留在详情里。
const compactFields = [
  'id', 'name', 'version', 'isEnabled', 'logicalDeviceCount', 'southboundNodeId', 'logicalDeviceId',
  'collectionIntervalMilliseconds', 'effectiveCollectionIntervalMilliseconds', 'pointCount', 'readEnabled', 'writeEnabled', 'address', 'deviceName',
  'northboundApplicationId', 'mappingTemplateId', 'mappingTemplateName', 'southboundNodeName', 'logicalDeviceName', 'fieldCount',
];

/** 保留原接口页码、总数与游标，异常过滤只针对本页，整段统计由分析工具负责。 */
export function pageView(value: unknown, detail: Detail | 'compact') {
  if (detail === 'detail') return value;
  const page = Array.isArray(value) ? { items: value } : value as Record<string, unknown>;
  if (!Array.isArray(page?.items)) return value;
  const rows = page.items as Record<string, unknown>[];
  if (detail === 'compact') {
    const items = rows.map(row => {
      const item: Record<string, unknown> = {};
      for (const key of compactFields) if (key in row) item[key] = row[key];
      const pluginId = (row.pluginConfiguration as { pluginId?: string } | null)?.pluginId;
      if (pluginId) item.pluginId = pluginId;
      return item;
    });
    return { ...page, scope: 'page', items };
  }
  const exceptions = rows.filter(row => {
    if (row.isEnabled === false || row.readEnabled === false) return false;
    if (['failed', 'failure', 'rejected', 'timedout', 'cancelled'].includes(String(row.status ?? row.result).toLowerCase())) return true;
    if (row.connectionStatus && ['DISCONNECTED', 'FAILED', 'CONNECTION_FAILED'].includes(String(row.connectionStatus))) return true;
    if (Number(row.warningCount) > 0 || Number(row.errorCount) > 0) return true;
    return (row.quality && String(row.quality).toUpperCase() !== 'GOOD') || row.errorCode || row.lastError ||
      row.succeeded === false || ['warning', 'error', 'critical'].includes(String(row.level).toLowerCase()) ||
      (row.errors && Object.keys(row.errors).length) || (row.variableErrors && Object.keys(row.variableErrors).length) ||
      Number(row.failureCount) > 0 || Number(row.missedCount) > 0;
  });
  const { total, page: pageNumber, pageSize, size, totalElements, totalPages, nextCursor, scanLimitReached, skippedInvalidLines } = page;
  return {
    scope: 'page', total, page: pageNumber, pageSize, size, totalElements, totalPages, nextCursor, scanLimitReached, skippedInvalidLines,
    inspected: rows.length, exceptionCount: exceptions.length,
    counts: countBy(rows.map(r => {
      if (r.isEnabled === false) return 'disabled';
      if (r.readEnabled === false) return 'writeOnly';
      if (r.errors) return Object.keys(r.errors).length ? 'failed' : 'success';
      return String(r.quality ?? r.level ?? r.runtimeStatus ?? r.status ?? r.result ?? 'other');
    })),
    ...(detail === 'exceptions' ? { items: exceptions } : {}),
  };
}
