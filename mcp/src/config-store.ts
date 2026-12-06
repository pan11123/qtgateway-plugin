import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir as getOsHomedir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { z } from 'zod';
import { TokenEntrySchema, type McpHttpTokenConfig } from './http.js';
import { McpScopeSchema, type McpScope } from './scope.js';
import { TargetConfigSchema, type StandaloneGatewayTargetConfig } from './targets.js';

/** 独立 MCP 本地配置文件中的 HTTP 服务配置 */
export interface StandaloneMcpHttpConfig {
  host?: string;
  port?: number;
  tokens: McpHttpTokenConfig[];
}

/** 独立 MCP 本地配置文件结构（version 1） */
export interface StandaloneMcpConfigFile {
  version: 1;
  scope?: McpScope;
  targets: StandaloneGatewayTargetConfig[];
  http?: StandaloneMcpHttpConfig;
}

const StandaloneMcpHttpConfigSchema = z.object({
  host: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  tokens: z.array(TokenEntrySchema),
});

/** 独立 MCP 本地配置文件的 Zod schema */
export const StandaloneMcpConfigFileSchema = z.object({
  version: z.literal(1),
  scope: McpScopeSchema.optional(),
  targets: z
    .array(TargetConfigSchema)
    .min(1, '至少需要配置一台网关')
    .superRefine((targets, ctx) => {
      const seen = new Set<string>();
      for (const [index, target] of targets.entries()) {
        if (seen.has(target.id)) {
          ctx.addIssue({
            code: 'custom',
            path: [index, 'id'],
            message: `网关 ID 不能重复：${target.id}`,
          });
        }
        seen.add(target.id);
      }
    }),
  http: StandaloneMcpHttpConfigSchema.optional(),
});

/** 解析默认配置文件路径的选项 */
export interface ResolveConfigPathOptions {
  /** 命令行显式传入的配置文件路径 */
  configPath?: string;
  /** 环境变量映射，默认取 `process.env` */
  env?: NodeJS.ProcessEnv;
  /** 平台标识，默认取 `process.platform` */
  platform?: NodeJS.Platform;
  /** 用户主目录路径，默认取 `os.homedir()` */
  homedir?: string;
}

/**
 * 解析 `qtgateway-mcp` 本地配置文件路径。
 *
 * 优先级：`options.configPath` > `env.QTGATEWAY_CONFIG` > Windows `APPDATA/qtgateway-mcp/config.json` > `XDG_CONFIG_HOME/qtgateway-mcp/config.json` > `~/.config/qtgateway-mcp/config.json`。
 *
 * @param options 路径解析覆盖选项（常用于 CLI 参数传递与单元测试）
 * @returns 配置文件绝对或显式路径
 */
export function getDefaultConfigPath(options: ResolveConfigPathOptions = {}): string {
  const explicit = options.configPath?.trim();
  if (explicit) {
    return explicit;
  }

  const env = options.env ?? process.env;
  const fromEnv = env.QTGATEWAY_CONFIG?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  const platform = options.platform ?? process.platform;
  const home = options.homedir ?? getOsHomedir();
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || win32.join(home, 'AppData', 'Roaming');
    return win32.join(appData, 'qtgateway-mcp', 'config.json');
  }

  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim() || join(home, '.config');
  return join(xdgConfigHome, 'qtgateway-mcp', 'config.json');
}

function isEnoentError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: string }).code === 'ENOENT';
}

/**
 * 读取并校验本地 `qtgateway-mcp` 配置文件。
 *
 * @param filePath 配置文件路径
 * @returns 文件存在且合法时返回配置对象；文件不存在（`ENOENT`）时返回 `null`
 * @throws Error 文件读取失败、JSON 语法错误或配置结构非法时抛出中文说明
 */
export async function loadConfigFile(filePath: string): Promise<StandaloneMcpConfigFile | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isEnoentError(error)) {
      return null;
    }
    throw new Error(`读取配置文件失败（${filePath}）：${error instanceof Error ? error.message : String(error)}`);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    throw new Error(`配置文件不是合法的 JSON（${filePath}）`);
  }

  const parsed = StandaloneMcpConfigFileSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    throw new Error(`配置文件内容无效（${filePath}）：${firstIssue?.message ?? '格式错误'}`);
  }
  return parsed.data;
}

/**
 * 校验并写入本地 `qtgateway-mcp` 配置文件，且将文件权限收紧为 `0600`（父目录 `0700`）。
 *
 * @param config 待保存的配置对象
 * @param filePath 目标文件路径
 * @returns 无返回值
 * @throws Error 配置结构非法或写入失败时抛出
 */
export async function saveConfigFile(config: StandaloneMcpConfigFile, filePath: string): Promise<void> {
  const parsed = StandaloneMcpConfigFileSchema.safeParse(config);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    throw new Error(`配置无效，无法保存：${firstIssue?.message ?? '格式错误'}`);
  }

  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const content = `${JSON.stringify(parsed.data, null, 2)}\n`;
  await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    await chmod(filePath, 0o600);
  }
}
