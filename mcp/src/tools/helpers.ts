import { z, type ZodRawShape } from 'zod';
import { GatewayError, type GatewayClient } from '../gateway-client.js';
import { hasMcpScope, type McpScope } from '../scope.js';
import { normalizeToolTimestampsToShanghai } from '../shanghai-time.js';

const MAX_RESULT_JSON_CHARS = 32_000;

/** 已解析的目标网关调用句柄 */
export interface ResolvedGatewayTarget {
  /** 网关唯一标识（安装标识或配置 ID） */
  id: string;
  /** 用于提示与操作日志的可读名称 */
  name: string;
  /** 通过复用的网关客户端执行请求 */
  call: <T>(fn: (client: GatewayClient) => Promise<T>) => Promise<T>;
}

/** 网关目标解析器：独立模式读取环境变量配置，中心模式读取数据库纳管记录 */
export interface GatewayTargetResolver {
  /** 列出当前可用的网关目标列表 */
  listTargets?: () => Promise<Array<{ id: string; name: string }>>;
  /** 根据可选目标标识或名称解析单个网关；省略时仅在存在唯一默认网关时自动选中 */
  resolve: (target?: string) => Promise<ResolvedGatewayTarget>;
}

/** 网关写操作审计事件 */
export interface GatewayToolAuditEvent {
  targetId: string;
  gatewayName: string;
  toolName: string;
  operation: string;
  summary: string;
  succeeded: boolean;
  reason?: string;
}

/** 构建网关工具集所需依赖 */
export interface GatewayToolDeps {
  resolver: GatewayTargetResolver;
  /** 可选写操作审计回调（中心模式写入 `audit_logs`，独立模式省略） */
  onGatewayWrite?: (event: GatewayToolAuditEvent) => Promise<void> | void;
}

/** MCP 标准工具行为注解 */
export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
}

/** 工具执行上下文（携带当前会话或令牌授予的权限档位） */
export interface McpToolExecutionContext {
  scope: McpScope;
}

/** 协议无关的工具定义：可同时注册到标准 MCP Server 与 Claude Agent SDK 进程内 MCP */
export interface McpToolDefinition<TShape extends ZodRawShape = ZodRawShape> {
  name: string;
  title: string;
  description: string;
  minScope: McpScope;
  annotations: McpToolAnnotations;
  inputSchema: TShape;
  /** 需要按资源提示可用参数时，保留未声明的键交给工具校验。 */
  validateExtraKeys?: boolean;
  /** 根据当前入参判断本次调用是否属于高风险操作（需人工确认） */
  isHighRisk?: (input: Record<string, unknown>) => boolean;
  /** 生成用于人工审批弹窗的中文风险提示（可预查网关对象与删除影响） */
  buildApprovalReason?: (input: Record<string, unknown>) => Promise<string>;
  /** 工具执行逻辑 */
  execute: (input: Record<string, unknown>, context: McpToolExecutionContext) => Promise<unknown>;
}

/** 所有网关工具共用的目标网关入参 schema */
export const targetSchema = z
  .string()
  .min(1)
  .optional()
  .describe('目标网关（安装标识 installationId 或网关名称；仅配置单台网关时可省略）');

/** 网关插件配置公共结构 */
export const PluginConfigurationSchema = z.object({
  pluginId: z.string(),
  schemaId: z.string(),
  schemaVersion: z.number().int(),
  values: z.record(z.string(), z.unknown()),
});

/**
 * 网关更新接口按完整对象写入。只补齐调用方省略的可写字段，一次详情读取同时校验对象和版本。
 * 显式 null、false、0 和空数组均表示调用方确认的值，不可用默认值替换。
 */
export async function prepareUpdate(
  id: number, version: number | undefined, input: Record<string, unknown>, keys: readonly string[],
  load: () => Promise<unknown>,
  readField: (row: Record<string, unknown>, key: string) => unknown = (row, key) => row[key],
) {
  const missing = keys.filter(key => input[key] === undefined);
  if (version !== undefined && !missing.length) return { version, body: input };
  const current = await load() as Record<string, unknown> | null;
  if (!current || current.id !== id || typeof current.version !== 'number' ||
      !Number.isSafeInteger(current.version) || current.version < 0) {
    throw new Error('网关详情缺少正确的对象标识或版本，已取消更新');
  }
  if (version !== undefined && version !== current.version) {
    throw new GatewayError(409, 'VERSION_CONFLICT', '配置版本已变化，请重新查询后确认', null, null);
  }
  const body = { ...input };
  for (const key of missing) {
    const value = readField(current, key);
    if (value === undefined) throw new Error(`网关详情缺少 ${key}，无法安全保留原值，已取消更新`);
    body[key] = value;
  }
  return { version: current.version, body };
}

/**
 * 包装工具返回值：把带时区的时间字段转换为上海时间，并在结果过长时截断以保护模型上下文。
 *
 * @param value 工具原始返回值
 * @returns 适合直接返回给模型与用户的结构化 JSON 对象
 */
export function compactToolResult(value: unknown): unknown {
  if (value === null || value === undefined) {
    return { ok: true };
  }
  const normalized = normalizeToolTimestampsToShanghai(value);
  // 页码及诊断游标指向整页结束位置。截短 items 会让下一页永远越过被截掉的记录。
  if (Array.isArray(normalized) || (normalized && typeof normalized === 'object' &&
    (('items' in normalized && Array.isArray(normalized.items)) || 'targets' in normalized))) {
    return normalized;
  }
  const raw = JSON.stringify(normalized);
  if (raw.length <= MAX_RESULT_JSON_CHARS) return normalized;
  return {
    truncated: true,
    preview: raw.slice(0, MAX_RESULT_JSON_CHARS),
    totalChars: raw.length,
    note: '结果超过长度限制已截断，请缩小查询范围。',
  };
}

/**
 * 把网关异常或普通异常转为模型可读的错误对象。
 *
 * @param error 捕获到的异常
 * @returns 标准化失败对象
 */
export function formatToolError(error: unknown): { ok: false; error: string; code?: string } {
  if (error instanceof GatewayError) {
    return {
      ok: false,
      code: error.code ?? undefined,
      error: error.message,
    };
  }
  if (error instanceof Error) {
    return { ok: false, error: error.message };
  }
  return { ok: false, error: String(error) };
}

/**
 * 乐观锁版本号读取兜底：调用方省略 `version` 时先读取最新对象提取 `version`。
 *
 * @param provided 调用方显式传入的修订号
 * @param fetchCurrent 读取对象当前详情的回调
 * @returns 合法修订号
 * @throws Error 无法从当前对象取得修订号时抛出
 */
export async function resolveVersion(
  provided: number | undefined,
  fetchCurrent: () => Promise<unknown>,
): Promise<number> {
  if (typeof provided === 'number' && Number.isInteger(provided) && provided >= 0) {
    return provided;
  }
  const current = await fetchCurrent();
  if (current && typeof current === 'object' && 'version' in current) {
    const version = (current as { version?: unknown }).version;
    if (typeof version === 'number' && Number.isInteger(version)) {
      return version;
    }
  }
  throw new Error('无法确定对象的当前修订号（version），请先查询对象详情后再试');
}

/**
 * 校验当前令牌或上下文是否满足操作所需的最低权限。
 *
 * @param granted 已授予权限
 * @param required 所需权限
 * @param actionName 动作说明
 * @throws Error 权限不足时抛出
 */
export function assertScope(granted: McpScope, required: McpScope, actionName: string): void {
  if (!hasMcpScope(granted, required)) {
    throw new Error(`权限不足：${actionName}需要 ${required} 权限，当前令牌仅有 ${granted} 权限`);
  }
}

/**
 * 执行只读或无副作用网关调用，并做上海时间转换与长度保护。
 *
 * @param deps 工具依赖
 * @param target 目标网关标识或名称
 * @param call 实际发起的网关客户端请求
 * @returns 工具结果对象
 */
export async function runGatewayRead(
  deps: GatewayToolDeps,
  target: string | undefined,
  call: (client: GatewayClient) => Promise<unknown>,
): Promise<unknown> {
  try {
    const resolved = await deps.resolver.resolve(target);
    const result = await resolved.call(call);
    return compactToolResult(result);
  } catch (error) {
    return formatToolError(error);
  }
}

/**
 * 执行网关写操作：在权限校验通过后调用网关，并触发可选的审计回调。
 *
 * @param deps 工具依赖
 * @param context 执行上下文
 * @param params 操作元数据与执行回调
 * @returns 工具结果对象
 */
export async function runAuditedGatewayWrite<T>(
  deps: GatewayToolDeps,
  context: McpToolExecutionContext,
  params: {
    target: string | undefined;
    requiredScope: McpScope;
    toolName: string;
    action: string;
    summary: string;
    call: (client: GatewayClient) => Promise<T>;
    /** 部分批量接口以 HTTP 200 返回逐项失败，必须在记录成功审计前核对。 */
    checkResult?: (result: T) => { code: string; error: string } | undefined;
  },
): Promise<{ ok: true; gatewayName: string; data: unknown } | { ok: false; error: string; code?: string; data?: unknown }> {
  try {
    assertScope(context.scope, params.requiredScope, params.summary);
  } catch (error) {
    return formatToolError(error);
  }

  let resolved: ResolvedGatewayTarget;
  try {
    resolved = await deps.resolver.resolve(params.target);
  } catch (error) {
    return formatToolError(error);
  }

  try {
    const result = await resolved.call(params.call);
    const failure = params.checkResult?.(result);
    await deps.onGatewayWrite?.({
      targetId: resolved.id,
      gatewayName: resolved.name,
      toolName: params.toolName,
      operation: params.action,
      summary: params.summary,
      succeeded: !failure,
      ...(failure ? { reason: failure.error } : {}),
    });
    if (failure) return { ok: false, ...failure, data: compactToolResult(result) };
    return { ok: true, gatewayName: resolved.name, data: compactToolResult(result) };
  } catch (error) {
    const formatted = formatToolError(error);
    await deps.onGatewayWrite?.({
      targetId: resolved.id,
      gatewayName: resolved.name,
      toolName: params.toolName,
      operation: params.action,
      summary: params.summary,
      succeeded: false,
      reason: formatted.error,
    });
    return formatted;
  }
}

/** 构造类型安全的工具定义，对外擦除泛型以统一收集 */
export function defineGatewayTool<TShape extends ZodRawShape>(config: {
  name: string;
  title: string;
  description: string;
  minScope: McpScope;
  annotations: McpToolAnnotations;
  inputSchema: TShape;
  validateExtraKeys?: boolean;
  isHighRisk?: (input: z.infer<z.ZodObject<TShape>>) => boolean;
  buildApprovalReason?: (input: z.infer<z.ZodObject<TShape>>) => Promise<string>;
  execute: (input: z.infer<z.ZodObject<TShape>>, context: McpToolExecutionContext) => Promise<unknown>;
}): McpToolDefinition {
  const schema = z.object(config.inputSchema);
  const parser = config.validateExtraKeys ? schema.passthrough() : schema;
  return {
    name: config.name,
    title: config.title,
    description: config.description,
    minScope: config.minScope,
    annotations: config.annotations,
    inputSchema: config.inputSchema,
    validateExtraKeys: config.validateExtraKeys,
    ...(config.isHighRisk
      ? { isHighRisk: (raw) => config.isHighRisk!(parser.parse(raw)) }
      : {}),
    ...(config.buildApprovalReason
      ? { buildApprovalReason: (raw) => config.buildApprovalReason!(parser.parse(raw)) }
      : {}),
    execute: async (raw, context) => {
      if (!hasMcpScope(context.scope, config.minScope)) {
        return { ok: false, error: `权限不足：${config.title}需要 ${config.minScope} 权限` };
      }
      return config.execute(parser.parse(raw), context);
    },
  };
}
