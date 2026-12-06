import { z } from 'zod';
import { parseShanghaiOrIsoToUtc } from '../shanghai-time.js';
import {
  compactToolResult,
  defineGatewayTool,
  formatToolError,
  PluginConfigurationSchema,
  runGatewayRead,
  targetSchema,
  type GatewayToolDeps,
  type McpToolDefinition,
} from './helpers.js';

const LOG_TIME_QUERY_KEYS = new Set([
  'from',
  'to',
  'fromUtc',
  'toUtc',
  'startTime',
  'endTime',
  'startTimeUtc',
  'endTimeUtc',
  'since',
  'until',
]);

function normalizeLogTimeQuery(
  query: Record<string, string | number | boolean> | undefined,
): Record<string, string | number | boolean> {
  if (!query) {
    return {};
  }
  const normalized: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(query)) {
    normalized[key] =
      LOG_TIME_QUERY_KEYS.has(key) && typeof value === 'string'
        ? parseShanghaiOrIsoToUtc(value)
        : value;
  }
  return normalized;
}

/**
 * 构建网关诊断、监控、历史与表达式校验工具（7 个，均为只读或无副作用探测）。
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
        interfaceName: z.string().optional().describe('resource=networkTraffic 时可选网卡名'),
      },
      execute: ({ target, resource, range, interfaceName }) =>
        runGatewayRead(deps, target, (client) => {
          switch (resource) {
            case 'systemStatus':
              return client.systemStatus();
            case 'hardware':
              return client.hardware();
            case 'networkTraffic':
              return client.networkTraffic({ range, interfaceName });
            case 'southboundPlugins':
              return client.southboundPlugins();
            case 'northboundPlugins':
              return client.northboundPlugins();
          }
        }),
    }),

    defineGatewayTool({
      name: 'gateway_query_monitor_values',
      title: '查询监控值或触发采集',
      description:
        '查询网关最新点位监控值、内存变量最新值，或触发一次立即采集（collectNow）。支持按节点/设备/质量/关键字筛选。',
      minScope: 'readOnly',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        target: targetSchema,
        action: z.enum(['latestPoints', 'latestMemoryVariables', 'collectNow']),
        nodeId: z.number().int().positive().optional(),
        logicalDeviceId: z.number().int().positive().optional(),
        quality: z.enum(['GOOD', 'BAD', 'UNKNOWN']).optional(),
        keyword: z.string().optional(),
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(1).max(200).default(50),
      },
      execute: ({ target, action, nodeId, logicalDeviceId, quality, keyword, page, pageSize }) =>
        runGatewayRead(deps, target, (client) => {
          if (action === 'collectNow') {
            // 立即采集的圈定范围只能走 query string，严禁发 body
            return client.collectNow({ nodeId, logicalDeviceId });
          }
          if (action === 'latestMemoryVariables') {
            return client.memoryVariableLatest({ nodeId, logicalDeviceId, keyword, page, pageSize });
          }
          return client.latestValues({ nodeId, logicalDeviceId, quality, keyword, page, pageSize });
        }),
    }),

    defineGatewayTool({
      name: 'gateway_query_history',
      title: '查询采集历史',
      description: '查询网关采集历史分组选项（含已删除设备），或按逻辑设备 ID 与上海时间区间分页查询历史数据。',
      minScope: 'readOnly',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        target: targetSchema,
        action: z.enum(['groups', 'records']),
        logicalDeviceId: z.number().int().positive().optional(),
        from: z.string().optional().describe('起始时间（上海时间，如 `2026-11-30 08:00:00`）'),
        to: z.string().optional().describe('结束时间（上海时间，如 `2026-11-30 18:00:00`，与 from 跨度不超过 31 天）'),
        sortOrder: z.enum(['asc', 'desc']).optional(),
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(1).max(200).default(20),
      },
      execute: ({ target, action, logicalDeviceId, from, to, sortOrder, page, pageSize }) =>
        runGatewayRead(deps, target, (client) => {
          const fromUtc = from ? parseShanghaiOrIsoToUtc(from) : undefined;
          const toUtc = to ? parseShanghaiOrIsoToUtc(to) : undefined;
          if (action === 'groups') {
            return client.historyGroups({ fromUtc, toUtc });
          }
          return client.history({ logicalDeviceId, fromUtc, toUtc, sortOrder, page, pageSize });
        }),
    }),

    defineGatewayTool({
      name: 'gateway_query_logs',
      title: '查询网关日志',
      description: '查询网关后台运行日志、通信诊断日志、对象日志、北向命令记录或网关自身操作日志（只读）。',
      minScope: 'readOnly',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        target: targetSchema,
        logType: z.enum(['backend', 'backendStats', 'diagnostic', 'object', 'command', 'operation']),
        query: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe('可选筛选参数；时间条件请传上海时间（如 `2026-11-30 08:00:00`）'),
      },
      execute: ({ target, logType, query }) =>
        runGatewayRead(deps, target, (client) => {
          const q = normalizeLogTimeQuery(query);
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
        }),
    }),

    defineGatewayTool({
      name: 'gateway_test_connection',
      title: '探测网关连接或试读点位',
      description:
        '无副作用现场探测：测试南向节点候选连接、测试北向端点配置（支持未保存配置或已有 applicationId）、或现场测试读取单个点位（test-read）。',
      minScope: 'readOnly',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        target: targetSchema,
        probeTarget: z.enum(['southboundNode', 'northboundEndpoint', 'pointTestRead']),
        applicationId: z.number().int().positive().optional().describe('测试已保存北向应用时传入'),
        pointId: z.number().int().positive().optional().describe('probeTarget=pointTestRead 时必填'),
        pluginConfiguration: PluginConfigurationSchema.optional(),
        timeoutMilliseconds: z.number().int().positive().optional(),
        retryCount: z.number().int().min(0).optional(),
        retryDelayMilliseconds: z.number().int().min(0).optional(),
      },
      execute: ({ target, probeTarget, applicationId, pointId, pluginConfiguration, timeoutMilliseconds, retryCount, retryDelayMilliseconds }) =>
        runGatewayRead(deps, target, (client) => {
          if (probeTarget === 'pointTestRead') {
            if (!pointId) {
              throw new Error('点位测试读取必须提供 pointId');
            }
            return client.testReadPoint(pointId);
          }
          if (probeTarget === 'northboundEndpoint') {
            if (!pluginConfiguration) {
              throw new Error('测试北向端点必须提供 pluginConfiguration');
            }
            return applicationId
              ? client.testNorthboundEndpoint(applicationId, { pluginConfiguration })
              : client.testUnsavedNorthboundEndpoint({ pluginConfiguration });
          }
          if (!pluginConfiguration) {
            throw new Error('测试南向节点连接必须提供 pluginConfiguration');
          }
          return client.testSouthboundNodeConnection({
            pluginConfiguration,
            timeoutMilliseconds: timeoutMilliseconds ?? 5000,
            retryCount: retryCount ?? 3,
            retryDelayMilliseconds: retryDelayMilliseconds ?? 1000,
          });
        }),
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
        runGatewayRead(deps, target, (client) => {
          if (mode === 'pointInvert') {
            return client.invertPointExpression({
              readExpression: rest.readExpression ?? '',
              dataType: rest.dataType,
              ...(rest.sampleRawValue !== undefined ? { sampleRawValue: rest.sampleRawValue } : {}),
            });
          }
          if (mode === 'memoryVariableCheck') {
            return client.checkMemoryVariableExpression({
              expression: rest.expression ?? '',
              dataType: rest.dataType,
              logicalDeviceId: rest.logicalDeviceId,
            });
          }
          return client.checkPointExpression({
            dataType: rest.dataType,
            readExpression: rest.readExpression ?? null,
            writeExpression: rest.writeExpression ?? null,
            decimalPlaces: rest.decimalPlaces ?? null,
            ...(rest.sampleRawValue !== undefined ? { sampleRawValue: rest.sampleRawValue } : {}),
            ...(rest.sampleWriteValue !== undefined ? { sampleWriteValue: rest.sampleWriteValue } : {}),
          });
        }),
    }),
  ];
}
