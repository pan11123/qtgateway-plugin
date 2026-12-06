import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { McpScopeSchema, type McpScope } from './scope.js';
import { createGatewayMcpServer } from './server.js';
import type { GatewayTargetResolver, GatewayToolAuditEvent } from './tools/index.js';

/** 独立 HTTP MCP 服务的访问令牌配置 */
export interface McpHttpTokenConfig {
  name: string;
  token: string;
  scope: McpScope;
}

/** 单个 HTTP 访问令牌的 Zod schema */
export const TokenEntrySchema = z.object({
  name: z.string().min(1),
  token: z.string().min(1),
  scope: McpScopeSchema,
});

const TokensArraySchema = z.array(TokenEntrySchema).min(1);

/**
 * 从环境变量或配置文件解析 HTTP 模式的 Bearer Token 列表。
 *
 * 优先级：`MCP_TOKENS`（JSON 数组 `[{ name, token, scope }]`）> 单令牌 `MCP_API_TOKEN`（配合 `QTGATEWAY_SCOPE` 或配置文件默认档位）> `configFile.http.tokens`。
 *
 * @param env 环境变量映射，默认取 `process.env`
 * @param configFile 可选的已加载配置文件内容
 * @returns 解析后的访问令牌列表
 * @throws Error 未配置任何令牌或格式非法时抛出
 */
export function loadMcpHttpTokens(
  env: NodeJS.ProcessEnv = process.env,
  configFile?: { scope?: McpScope; http?: { tokens?: McpHttpTokenConfig[] } } | null,
): McpHttpTokenConfig[] {
  const rawTokens = env.MCP_TOKENS?.trim();
  if (rawTokens) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawTokens);
    } catch {
      throw new Error('MCP_TOKENS 不是合法的 JSON 数组');
    }
    const parsed = TokensArraySchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new Error(`MCP_TOKENS 配置无效：${parsed.error.issues[0]?.message ?? '格式错误'}`);
    }
    return parsed.data;
  }

  const singleToken = env.MCP_API_TOKEN?.trim();
  if (singleToken) {
    const scope = McpScopeSchema.parse(env.QTGATEWAY_SCOPE?.trim() || configFile?.scope || 'full');
    return [{ name: 'default', token: singleToken, scope }];
  }

  if (configFile?.http?.tokens && configFile.http.tokens.length > 0) {
    const parsed = TokensArraySchema.safeParse(configFile.http.tokens);
    if (!parsed.success) {
      throw new Error(`配置文件中的 HTTP 令牌无效：${parsed.error.issues[0]?.message ?? '格式错误'}`);
    }
    return parsed.data;
  }

  throw new Error(
    'HTTP 模式必须配置访问令牌：请运行 qtgateway-mcp setup 配置 HTTP 令牌，或设置 MCP_TOKENS / MCP_API_TOKEN',
  );
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function authenticateBearer(
  authorizationHeader: string | undefined,
  tokens: readonly McpHttpTokenConfig[],
): McpHttpTokenConfig | null {
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader ?? '');
  if (!match?.[1]) {
    return null;
  }
  const presented = match[1].trim();
  let matched: McpHttpTokenConfig | null = null;
  for (const candidate of tokens) {
    if (constantTimeEquals(presented, candidate.token)) {
      matched = candidate;
    }
  }
  return matched;
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function readJsonBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    request.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > 2 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    request.on('error', reject);
  });
}

/** 启动独立无状态 Streamable HTTP MCP 服务的选项 */
export interface StartMcpHttpServerOptions {
  resolver: GatewayTargetResolver;
  tokens: readonly McpHttpTokenConfig[];
  host?: string;
  port?: number;
  onGatewayWrite?: (event: GatewayToolAuditEvent & { tokenName: string }) => Promise<void> | void;
}

/**
 * 启动无状态 Streamable HTTP MCP 服务：
 * - `GET /health` 返回 `{ status: 'ok' }`
 * - `POST /mcp` 校验 Bearer Token 后按令牌权限档位处理 MCP 请求
 * - 每次请求独立创建 `McpServer` 与 `StreamableHTTPServerTransport({ sessionIdGenerator: undefined })`
 *
 * @param options 服务配置与网关解析器
 * @returns 已监听端口的服务实例、URL 与 `close()` 方法
 */
export async function startMcpHttpServer(
  options: StartMcpHttpServerOptions,
): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://qtgateway-mcp');
    const path = url.pathname;
    const method = request.method ?? 'GET';

    if (method === 'GET' && path === '/health') {
      writeJson(response, 200, { status: 'ok' });
      return;
    }

    if (path !== '/mcp') {
      writeJson(response, 404, { error: { code: 'NOT_FOUND', message: '接口不存在' } });
      return;
    }

    const tokenEntry = authenticateBearer(request.headers.authorization, options.tokens);
    if (!tokenEntry) {
      writeJson(response, 401, { error: { code: 'UNAUTHORIZED', message: '缺少或无效的访问令牌' } });
      return;
    }

    if (method !== 'POST') {
      response.setHeader('allow', 'POST');
      writeJson(response, 405, {
        error: { code: 'METHOD_NOT_ALLOWED', message: '无状态 MCP 端点仅支持 POST /mcp' },
      });
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      writeJson(response, 400, {
        error: { code: 'INVALID_REQUEST', message: error instanceof Error ? error.message : '请求体无效' },
      });
      return;
    }

    const mcpServer = createGatewayMcpServer({
      resolver: options.resolver,
      scope: tokenEntry.scope,
      onGatewayWrite: options.onGatewayWrite
        ? (event) => options.onGatewayWrite!({ ...event, tokenName: tokenEntry.name })
        : undefined,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    response.on('close', () => {
      void transport.close();
      void mcpServer.close();
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(request, response, body);
    } catch (error) {
      if (!response.headersSent) {
        writeJson(response, 500, {
          error: { code: 'INTERNAL_ERROR', message: error instanceof Error ? error.message : '处理 MCP 请求失败' },
        });
      }
    }
  });

  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 3100;
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  return {
    server,
    url: `http://${host}:${actualPort}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
