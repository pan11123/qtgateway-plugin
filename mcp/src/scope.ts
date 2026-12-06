import { z } from 'zod';

/** MCP 访问权限档位（由低到高：只读诊断 < 配置维护 < 完全控制） */
export const MCP_SCOPES = ['readOnly', 'configure', 'full'] as const;

/** MCP 访问权限档位 */
export type McpScope = (typeof MCP_SCOPES)[number];

/** MCP 访问权限 Zod schema */
export const McpScopeSchema = z.enum(MCP_SCOPES);

const SCOPE_RANK: Record<McpScope, number> = {
  readOnly: 0,
  configure: 1,
  full: 2,
};

/**
 * 判断已授予的权限档位是否满足所需的最低权限要求。
 *
 * @param granted 调用方令牌持有的权限档位
 * @param required 工具或操作要求的最低权限档位
 * @returns 满足时返回 `true`
 */
export function hasMcpScope(granted: McpScope, required: McpScope): boolean {
  return SCOPE_RANK[granted] >= SCOPE_RANK[required];
}
