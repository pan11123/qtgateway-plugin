import { hasMcpScope, type McpScope } from '../scope.js';
import { batchEnableTool, collectionIntervalTool } from './batch.js';
import { createDiagnosticToolDefinitions } from './diagnostic.js';
import { collectionAnalysisTool } from './collection-analysis.js';
import { logAnalysisTool } from './log-analysis.js';
import type { GatewayToolDeps, McpToolDefinition } from './helpers.js';
import { createNorthboundToolDefinitions } from './northbound.js';
import { createSouthboundToolDefinitions } from './southbound.js';
import { createVariableAndTemplateToolDefinitions } from './variable-template.js';
import { profileTool } from './device-configuration.js';
import { dependenciesTool, validationTool } from './configuration-analysis.js';
import { changeListTool } from './change-list.js';
import { historyComparisonTool } from './history-comparison.js';
import { commandTraceTool } from './command-trace.js';

export type {
  GatewayTargetResolver,
  GatewayToolAuditEvent,
  GatewayToolDeps,
  McpToolAnnotations,
  McpToolDefinition,
  McpToolExecutionContext,
  ResolvedGatewayTarget,
} from './helpers.js';
export { compactToolResult, formatToolError } from './helpers.js';

/**
 * 构建完整的 QtGateway 运维工具定义清单，并可按权限档位过滤。
 *
 * @param deps 目标网关解析器与可选写操作审计回调
 * @param scope 可选权限过滤档位，默认 `'full'`（返回全部工具）
 * @returns 符合权限要求的工具定义数组
 */
export function createGatewayToolDefinitions(
  deps: GatewayToolDeps,
  scope: McpScope = 'full',
): McpToolDefinition[] {
  const all = [
    ...createDiagnosticToolDefinitions(deps),
    collectionAnalysisTool(deps),
    logAnalysisTool(deps),
    historyComparisonTool(deps),
    commandTraceTool(deps),
    profileTool(deps),
    dependenciesTool(deps),
    validationTool(deps),
    ...createSouthboundToolDefinitions(deps),
    collectionIntervalTool(deps),
    batchEnableTool(deps),
    changeListTool(deps),
    ...createVariableAndTemplateToolDefinitions(deps),
    ...createNorthboundToolDefinitions(deps),
  ];
  return all.filter((def) => hasMcpScope(scope, def.minScope));
}

/**
 * 按名称查找工具定义。
 *
 * @param tools 工具定义列表
 * @param name 工具名称
 * @returns 匹配的工具定义，未找到返回 `undefined`
 */
export function findGatewayTool(
  tools: readonly McpToolDefinition[],
  name: string,
): McpToolDefinition | undefined {
  return tools.find((tool) => tool.name === name);
}
