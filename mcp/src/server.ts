import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpScope } from './scope.js';
import {
  createGatewayToolDefinitions,
  type GatewayTargetResolver,
  type GatewayToolAuditEvent,
} from './tools/index.js';

/** 创建 QtGateway MCP Server 的参数 */
export interface CreateGatewayMcpServerOptions {
  resolver: GatewayTargetResolver;
  /** 本实例对外暴露与放行的权限档位，默认 `'full'` */
  scope?: McpScope;
  /** 可选写操作审计回调 */
  onGatewayWrite?: (event: GatewayToolAuditEvent) => Promise<void> | void;
  /** 服务端名称，默认 `qtgateway-mcp` */
  name?: string;
  /** 服务端版本号，默认 `0.3.0` */
  version?: string;
}

const DEFAULT_MCP_INSTRUCTIONS = [
  '使用 QtGateway MCP 工具时的通用约束：',
  '1. 时间统一使用中国上海时间（Asia/Shanghai，UTC+08:00），查询入参与展示口径保持一致。',
  '2. 修改配置先用 detail=compact 核对列表范围和版本，传入所见 version。更新时省略可选字段保留原值，显式提供 pluginConfiguration、controlTargets 或 fields 会整体替换对应配置。',
  '3. 向设备写点位（gateway_write_point）、删除资源（gateway_delete_*）或停止运行对象（stop）属于高风险操作，执行前先确认对象状态并征得用户同意。',
  '4. 巡检优先用 gateway_analyze_collection 和 gateway_analyze_logs。按窗口核对历史与故障，运行累计单列，缺页或查询失败时不得判为正常。',
  '5. gateway_query_* 的列表可用 detail=summary 或 exceptions 查看本页。gateway_collect_now 与 gateway_test_connection 会主动发起现场通信，巡检不调用。',
  '6. 按南向插件能力设置采集周期。node-batch 在节点设置，event-driven 两级留空，其他轮询在设备设置。同一轮询节点改采集周期优先 gateway_set_collection_interval。只有明确覆盖含停用设备在内的整节点时才用 allDevices=true，否则传 devices 及各自版本。批量启用用 gateway_batch_enable，整节点订阅用 gateway_save_northbound_subscription 的 subscribeNode。批量失败先回读核对，避免整批重试。',
  '7. 订阅按来源、设备标识、模板或启用状态筛选。迁移先用 gateway_get_device_profile、gateway_analyze_dependencies 和 gateway_validate_configuration。gateway_batch_update_configuration 先预览，确认影响范围后按原清单提交，停用需要 full 及人工确认。',
  '8. 命令核查用 gateway_trace_command，区分当前配置推算、厂家应答、MQTT 回复和后续采样。读数对比用 gateway_compare_history，核对有效配对和未覆盖范围。',
].join('\n');

/**
 * 构建标准 MCP Server 实例：按权限档位过滤可见工具，标注 MCP `annotations`，
 * 并在执行回调中二次强制校验权限（如 `configure` 令牌调用 `control_*` 的 `stop` 时直接拦截）。
 *
 * @param options 目标解析器、权限档位与可选审计回调
 * @returns 已注册工具的 `McpServer`
 */
export function createGatewayMcpServer(options: CreateGatewayMcpServerOptions): McpServer {
  const scope = options.scope ?? 'full';
  const server = new McpServer(
    {
      name: options.name ?? 'qtgateway-mcp',
      version: options.version ?? '0.3.0',
    },
    {
      instructions: DEFAULT_MCP_INSTRUCTIONS,
    },
  );

  const definitions = createGatewayToolDefinitions(
    {
      resolver: options.resolver,
      onGatewayWrite: options.onGatewayWrite,
    },
    scope,
  );

  for (const def of definitions) {
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.validateExtraKeys ? z.object(def.inputSchema).passthrough() : def.inputSchema,
        annotations: def.annotations,
      },
      async (input: unknown) => {
        const result = await def.execute((input ?? {}) as Record<string, unknown>, { scope });
        const isError =
          typeof result === 'object' &&
          result !== null &&
          'ok' in result &&
          (result as { ok?: unknown }).ok === false;
        return {
          ...(isError ? { isError: true } : {}),
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(result),
            },
          ],
        };
      },
    );
  }

  return server;
}
