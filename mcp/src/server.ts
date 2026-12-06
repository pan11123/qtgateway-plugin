import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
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
  /** 服务端版本号，默认 `0.1.0` */
  version?: string;
}

const DEFAULT_MCP_INSTRUCTIONS = [
  '使用 QtGateway MCP 工具时的通用约束：',
  '1. 时间统一使用中国上海时间（Asia/Shanghai，UTC+08:00），查询入参与展示口径保持一致。',
  '2. 修改网关配置遵循先查后改，确保传入最新 version（乐观锁）及完整必填字段；保存内存变量或字段映射模板会全量覆盖控制目标/字段列表。',
  '3. 向设备写点位（gateway_write_point）、删除资源（gateway_delete_*）或停止运行对象（stop）属于高风险操作，执行前先确认对象状态并征得用户同意。',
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
      version: options.version ?? '0.1.0',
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
        inputSchema: def.inputSchema,
        annotations: def.annotations,
      },
      async (input) => {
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
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      },
    );
  }

  return server;
}
