import { z } from 'zod';
import { parseShanghaiOrIsoToUtc } from '../shanghai-time.js';
import {
  compactToolResult,
  defineGatewayTool,
  formatToolError,
  runAuditedGatewayWrite,
  runGatewayRead,
  targetSchema,
  type GatewayToolDeps,
  type McpToolDefinition,
} from './helpers.js';
import { probe, probeFailure, probeSchema } from './probe.js';
import { allRows, pageDetailSchema, pageView } from './inspection.js';

const fileLogKeys = ['kind', 'targetId', 'minimumLevel', 'direction', 'keyword', 'traceId', 'commandId', 'limit'];
const pageKeys = ['page', 'pageSize'];
const logKeys = {
  diagnostic: [...fileLogKeys, 'cursor'],
  object: fileLogKeys,
  backend: [...pageKeys, 'level', 'category', 'keyword', 'traceId', 'targetKind', 'targetId', 'logicalDeviceId'],
  command: [...pageKeys, 'targetType', 'targetId', 'status', 'commandId', 'correlationId', 'targetName', 'operation', 'keyword'],
  operation: [...pageKeys, 'username', 'source', 'action', 'targetType', 'result', 'traceId'],
  backendStats: ['utcOffsetMinutes'],
};

function normalizeLogQuery(logType: keyof typeof logKeys, query: Record<string, string | number | boolean> = {}) {
  const normalized: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(query)) {
    const time = ['from', 'fromUtc', 'startTime', 'startTimeUtc', 'since'].includes(key) ? 'fromUtc'
      : ['to', 'toUtc', 'endTime', 'endTimeUtc', 'until'].includes(key) ? 'toUtc' : null;
    if (time && logType !== 'backendStats') {
      const iso = typeof value === 'string' ? parseShanghaiOrIsoToUtc(value) : '';
      if (!iso.endsWith('Z') || !Number.isFinite(Date.parse(iso))) throw new Error(`${key} 时间无效`);
      if (normalized[time] !== undefined && normalized[time] !== iso) throw new Error(`${time} 时间条件冲突`);
      normalized[time] = iso;
    } else {
      if (!logKeys[logType].includes(key)) {
        throw new Error(`${logType} 不支持 ${key}，可用筛选项为 ${logKeys[logType].join('、')}`);
      }
      normalized[key] = value;
    }
  }
  if (normalized.fromUtc && normalized.toUtc && normalized.fromUtc > normalized.toUtc) throw new Error('日志起点不能晚于终点');
  if ((logType === 'diagnostic' || logType === 'object') && (query.kind === undefined || !query.targetId))
    throw new Error('通信和对象日志必须指定 kind 和 targetId');
  if (logType === 'backendStats') normalized.utcOffsetMinutes ??= 480;
  return normalized;
}

const memoryItem = z.object({ id: z.number(), quality: z.string() }).passthrough();

/**
 * 构建网关诊断、监控、历史与表达式校验工具。
 *
 * @param deps 目标网关解析器与可选审计依赖
 * @returns 工具定义数组
 */
export function createDiagnosticToolDefinitions(deps: GatewayToolDeps): McpToolDefinition[] {
  return [
    defineGatewayTool({
      name: 'gateway_list_targets',
      title: '列出可用网关目标',
      description: '列出当前可供操作的 QtGateway 网关目标列表（返回目标标识与名称）。',
      minScope: 'readOnly',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {},
      execute: async () => {
        try {
          const targets = deps.resolver.listTargets ? await deps.resolver.listTargets() : [];
          return compactToolResult({ targets });
        } catch (error) {
          return formatToolError(error);
        }
      },
    }),

    defineGatewayTool({
      name: 'gateway_get_runtime_overview',
      title: '获取网关运行概况与插件目录',
      description:
        '读取网关系统状态、硬件占用、网络流量明细或支持的南向/北向插件目录（含插件配置 Schema，建点或建节点前可先查）。',
      minScope: 'readOnly',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        target: targetSchema,
        resource: z.enum(['systemStatus', 'hardware', 'networkTraffic', 'southboundPlugins', 'northboundPlugins']),
        range: z.enum(['24h', '30d']).optional().describe('resource=networkTraffic 时可选时间范围'),
        pluginId: z.string().min(1).optional().describe('仅返回该插件的配置结构'),
        detail: z.enum(['detail', 'summary']).optional().describe('插件简表省略配置 Schema'),
        interfaceName: z.string().optional().describe('resource=networkTraffic 时可选网卡名'),
      },
      execute: ({ target, resource, range, interfaceName, pluginId, detail }) =>
        runGatewayRead(deps, target, (client) => {
          switch (resource) {
            case 'systemStatus':
              return client.systemStatus();
            case 'hardware':
              return client.hardware();
            case 'networkTraffic':
              return client.networkTraffic({ range, interfaceName });
            case 'southboundPlugins':
            case 'northboundPlugins': {
              const plugins = resource === 'southboundPlugins' ? client.southboundPlugins() : client.northboundPlugins();
              if (!pluginId && detail !== 'summary') return plugins;
              const manifest = z.object({ pluginId: z.string() }).passthrough();
              return plugins.then(value => z.array(z.object({ manifest }).passthrough()).parse(value)
                .filter(item => !pluginId || item.manifest.pluginId === pluginId)
                .map(item => detail === 'summary' ? item.manifest : item));
            }
          }
        }),
    }),

    defineGatewayTool({
      name: 'gateway_query_monitor_values',
      title: '查询监控值',
      description:
        '读取最新点位监控值或内存变量缓存。支持按节点/设备/质量/关键字筛选。',
      minScope: 'readOnly',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        target: targetSchema,
        detail: pageDetailSchema,
        action: z.enum(['latestPoints', 'latestMemoryVariables']),
        nodeId: z.number().int().positive().optional(),
        logicalDeviceId: z.number().int().positive().optional(),
        quality: z.enum(['GOOD', 'BAD', 'UNKNOWN']).optional(),
        keyword: z.string().optional(),
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(1).max(200).default(50),
      },
      execute: ({ target, detail, action, nodeId, logicalDeviceId, quality, keyword, page, pageSize }) =>
        runGatewayRead(deps, target, async (client) => {
          if (action === 'latestMemoryVariables') {
            const filter = { nodeId, logicalDeviceId, keyword };
            const result = await client.memoryVariableLatest({ ...filter, page, pageSize, quality });
            if (!quality || (result as { appliedQuality?: string })?.appliedQuality === quality) return result;
            // 旧网关忽略质量参数，先完整核对总数和主键，再按质量筛选分页。
            const first = z.object({ items: z.array(z.unknown()), total: z.number() }).parse(result);
            const reuse = page === 1 && (pageSize === 200 || first.items.length === first.total);
            const rows = await allRows(
              (n, size) => n === 1 && reuse ? Promise.resolve(result)
                : client.memoryVariableLatest({ ...filter, page: n, pageSize: size }),
              memoryItem, row => row.id,
            );
            const matched = rows.filter(row => row.quality.toUpperCase() === quality);
            return { page, pageSize, total: matched.length, items: matched.slice((page - 1) * pageSize, page * pageSize) };
          }
          return client.latestValues({ nodeId, logicalDeviceId, quality, keyword, page, pageSize });
        }).then(result => pageView(result, detail)),
    }),

    defineGatewayTool({
      name: 'gateway_query_history',
      title: '查询采集历史',
      description: '查询网关采集历史分组选项（含已删除设备），或按逻辑设备 ID 与上海时间区间分页查询历史数据。',
      minScope: 'readOnly',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        target: targetSchema,
        detail: pageDetailSchema,
        action: z.enum(['groups', 'records']),
        logicalDeviceId: z.number().int().positive().optional(),
        from: z.string().optional().describe('起始时间（上海时间，如 `2026-11-30 08:00:00`）'),
        to: z.string().optional().describe('结束时间（上海时间，如 `2026-11-30 18:00:00`，与 from 跨度不超过 31 天）'),
        sortOrder: z.enum(['asc', 'desc']).optional(),
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(1).max(200).default(20),
      },
      execute: ({ target, detail, action, logicalDeviceId, from, to, sortOrder, page, pageSize }) =>
        runGatewayRead(deps, target, (client) => {
          if (!from || !to) throw new Error('历史查询必须提供 from 和 to');
          if (action === 'records' && !logicalDeviceId) throw new Error('历史记录必须提供 logicalDeviceId');
          const fromUtc = parseShanghaiOrIsoToUtc(from);
          const toUtc = parseShanghaiOrIsoToUtc(to);
          const duration = Date.parse(toUtc) - Date.parse(fromUtc);
          if (!fromUtc.endsWith('Z') || !toUtc.endsWith('Z') || !(duration > 0 && duration <= 31 * 86400000)) {
            throw new Error('历史查询时间区间无效，截止时间须晚于起点且跨度不超过 31 天');
          }
          if (action === 'groups') {
            return client.historyGroups({ fromUtc, toUtc });
          }
          return client.history({ logicalDeviceId, fromUtc, toUtc, sortOrder, page, pageSize });
        }).then(result => pageView(result, detail)),
    }),

    defineGatewayTool({
      name: 'gateway_query_logs',
      title: '查询网关日志',
      description: '查询网关后台运行日志、通信诊断日志、对象日志、北向命令记录或网关自身操作日志（只读）。',
      minScope: 'readOnly',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        target: targetSchema,
        detail: pageDetailSchema,
        logType: z.enum(['backend', 'backendStats', 'diagnostic', 'object', 'command', 'operation']),
        query: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe('通信诊断和对象日志用 kind、targetId、limit，其他列表用 page、pageSize。from/to 或 fromUtc/toUtc 传上海时间（如 `2026-11-30 08:00:00`）'),
      },
      execute: ({ target, detail, logType, query }) =>
        runGatewayRead(deps, target, (client) => {
          const q = normalizeLogQuery(logType, query);
          switch (logType) {
            case 'backend':
              return client.backendLogs(q);
            case 'backendStats':
              return client.backendLogStatistics(q);
            case 'diagnostic':
              return client.diagnosticLogs(q);
            case 'object':
              return client.objectLogs(q);
            case 'command':
              return client.commandLogs(q);
            case 'operation':
              return client.operationLogs(q);
          }
        }).then(result => pageView(result, detail)),
    }),

    defineGatewayTool({
      name: 'gateway_collect_now',
      title: '立即采集',
      description: '主动请求启用的轮询设备采集一次。指定节点或逻辑设备；全网关采集需显式传 all=true。',
      minScope: 'configure',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: {
        target: targetSchema,
        nodeId: z.number().int().positive().optional(),
        logicalDeviceId: z.number().int().positive().optional(),
        all: z.boolean().optional(),
        waitForCompletion: z.boolean().optional().describe('等待本次采集完成。旧网关只能确认已受理，不保证点值已更新'),
        timeoutMilliseconds: z.number().int().min(1).max(30000).optional().describe('等待时限，默认 10000 毫秒'),
      },
      execute: async ({ target, nodeId, logicalDeviceId, all, waitForCompletion, timeoutMilliseconds }, context) => {
        if (Boolean(nodeId || logicalDeviceId) === Boolean(all)) {
          return { ok: false, error: '请指定节点或设备范围，全网关采集则单独传 all=true' };
        }
        return runAuditedGatewayWrite(deps, context, {
          target,
          requiredScope: 'configure',
          toolName: 'gateway_collect_now',
          action: 'collectNow',
          summary: `立即采集：节点 ${nodeId ?? '全部'}，设备 ${logicalDeviceId ?? '全部'}`,
          call: async client => {
            if (timeoutMilliseconds && !waitForCompletion) throw new Error('timeoutMilliseconds 需要 waitForCompletion=true');
            const response = await client.collectNow({ nodeId, logicalDeviceId, waitForCompletion, timeoutMilliseconds });
            if (!waitForCompletion) return response;
            const result = z.object({
              deviceCount: z.number().int().nonnegative(),
              status: z.enum(['accepted', 'completed', 'failed', 'timeout']).optional(),
              items: z.array(z.object({
                logicalDeviceId: z.number(), status: z.enum(['completed', 'failed', 'timeout']),
              }).passthrough()).nullish(),
            }).passthrough().parse(response);
            if (!result.status || result.status === 'accepted') return {
              ...result, status: 'accepted', completionVerified: false,
              note: '网关仅确认受理，无法关联本次结果，请另查采集历史。',
            };
            const items = result.items;
            if (!items?.length || items.length !== result.deviceCount || new Set(items.map(i => i.logicalDeviceId)).size !== items.length ||
                (logicalDeviceId && (items.length !== 1 || items[0]?.logicalDeviceId !== logicalDeviceId)) ||
                (result.status === 'completed' && items.some(i => i.status !== 'completed'))) {
              throw new Error('本次采集结果不完整或设备不符，请核对采集状态');
            }
            return result;
          },
          checkResult: value => {
            const status = (value as { status?: string })?.status;
            if (status === 'timeout' || status === 'failed') return {
              code: status === 'timeout' ? 'COLLECTION_TIMEOUT' : 'COLLECTION_FAILED',
              error: status === 'timeout' ? '等待本次采集超时，未完成设备可能仍在队列中' : '本次采集存在失败设备',
            };
          },
        });
      },
    }),
    defineGatewayTool({
      name: 'gateway_test_connection',
      title: '探测网关连接或试读点位',
      description: '按对象 ID 或候选配置探测连接，Modbus TCP 连接仅验证端口。用 pointId 或 pointIds 主动试读，试读不代表周期采集正常。',
      minScope: 'configure',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: probeSchema,
      execute: async (input, context) => {
        const result = await runAuditedGatewayWrite(deps, context, {
          target: input.target, requiredScope: 'configure', toolName: 'gateway_test_connection',
          action: input.probeTarget, summary: `主动通信测试 ${input.probeTarget}`,
          call: client => probe(client, input), checkResult: probeFailure,
        });
        if (result.ok) return result.data;
        const { data, ...error } = result;
        return {
          stage: 'gateway', ...(data as object), ...error, success: false,
          ...(error.code === 'TIMEOUT' ? { stage: 'http', error: 'MCP 等待网关超时，设备响应结果未知' } : {}),
        };
      },
    }),

    defineGatewayTool({
      name: 'gateway_check_expression',
      title: '校验表达式',
      description: '校验点位读取/写入表达式（可反推写入表达式）或校验内存变量计算表达式（仅校验不落库）。',
      minScope: 'readOnly',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        target: targetSchema,
        mode: z.enum(['pointCheck', 'pointInvert', 'memoryVariableCheck']),
        dataType: z.string().describe('点位数据类型（camelCase，如 float/double/int16/uint16/boolean）'),
        readExpression: z.string().optional(),
        writeExpression: z.string().optional(),
        decimalPlaces: z.number().int().nullable().optional(),
        sampleRawValue: z.unknown().optional(),
        sampleWriteValue: z.unknown().optional(),
        expression: z.string().optional().describe('mode=memoryVariableCheck 时必填'),
        logicalDeviceId: z.number().int().positive().optional().describe('mode=memoryVariableCheck 时必填'),
      },
      execute: ({ target, mode, ...rest }) =>
        runGatewayRead(deps, target, async (client) => {
          if (mode === 'pointInvert') {
            if (!rest.readExpression?.trim()) throw new Error('反推必须提供 readExpression');
            const result = z.object({ success: z.boolean() }).passthrough().parse(await client.invertPointExpression({
              readExpression: rest.readExpression ?? '',
              dataType: rest.dataType,
              ...(rest.sampleRawValue !== undefined ? { sampleRawValue: rest.sampleRawValue } : {}),
            }));
            return { ...result, valid: result.success };
          }
          if (mode === 'memoryVariableCheck') {
            if (!rest.logicalDeviceId || !rest.expression?.trim()) throw new Error('变量校验必须提供 logicalDeviceId 和 expression');
            const result = z.object({ isValid: z.boolean() }).passthrough().parse(await client.checkMemoryVariableExpression({
              expression: rest.expression ?? '',
              dataType: rest.dataType,
              logicalDeviceId: rest.logicalDeviceId,
            }));
            return { ...result, valid: result.isValid };
          }
          const check = z.object({ isValid: z.boolean() }).passthrough();
          const result = z.object({ read: check, write: check.optional() }).passthrough().parse(await client.checkPointExpression({
            dataType: rest.dataType,
            readExpression: rest.readExpression ?? null,
            writeExpression: rest.writeExpression ?? null,
            decimalPlaces: rest.decimalPlaces ?? null,
            ...(rest.sampleRawValue !== undefined ? { sampleRawValue: rest.sampleRawValue } : {}),
            ...(rest.sampleWriteValue !== undefined ? { sampleWriteValue: rest.sampleWriteValue } : {}),
          }));
          return { ...result, valid: result.read.isValid && result.write?.isValid !== false };
        }),
    }),
  ];
}
