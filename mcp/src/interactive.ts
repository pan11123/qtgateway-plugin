import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  getDefaultConfigPath,
  loadConfigFile,
  saveConfigFile,
  type StandaloneMcpConfigFile,
  type StandaloneMcpHttpConfig,
} from './config-store.js';
import { GatewayClient } from './gateway-client.js';
import { loadMcpHttpTokens, type McpHttpTokenConfig } from './http.js';
import { createTerminalPromptIO, type PromptChoice, type PromptIO } from './prompt.js';
import { McpScopeSchema, type McpScope } from './scope.js';
import {
  loadStandaloneGatewayTargets,
  type StandaloneGatewayTargetConfig,
} from './targets.js';

/** 单台网关连通性测试结果 */
export interface GatewayConnectionTestResult {
  id: string;
  name: string;
  url: string;
  ok: boolean;
  durationMs: number;
  nodeId?: string;
  version?: string;
  error?: string;
}

/** 网关连通性测试器签名 */
export type GatewayConnectionTester = (
  target: StandaloneGatewayTargetConfig,
) => Promise<GatewayConnectionTestResult>;

/** 交互式配置向导选项 */
export interface RunSetupWizardOptions {
  /** 显式配置文件路径（优先级高于环境变量与默认路径） */
  configPath?: string;
  /** 环境变量映射，默认取 `process.env` */
  env?: NodeJS.ProcessEnv;
  /** 交互式输入输出实现（测试时可注入假件） */
  prompt?: PromptIO;
  /** 网关连通性测试函数（测试时可注入假件） */
  tester?: GatewayConnectionTester;
}

/** `status` 子命令选项 */
export interface RunStatusCommandOptions {
  /** 显式配置文件路径 */
  configPath?: string;
  /** 环境变量映射，默认取 `process.env` */
  env?: NodeJS.ProcessEnv;
  /** 文本输出函数，默认 `console.log` */
  print?: (line: string) => void;
}

/** `test` 子命令选项 */
export interface RunTestCommandOptions {
  /** 指定要测试的网关 ID 或名称，省略时测试全部已配置网关 */
  target?: string;
  /** 显式配置文件路径 */
  configPath?: string;
  /** 环境变量映射，默认取 `process.env` */
  env?: NodeJS.ProcessEnv;
  /** 网关连通性测试函数 */
  tester?: GatewayConnectionTester;
  /** 文本输出函数，默认 `console.log` */
  print?: (line: string) => void;
}

const GatewayUrlSchema = z.url({ protocol: /^https?$/ });

const SCOPE_CHOICES: readonly PromptChoice<McpScope>[] = [
  {
    value: 'full',
    label: 'full（完全控制）',
    description: '允许所有诊断、配置修改以及写设备点位/删除/停止运行对象',
  },
  {
    value: 'configure',
    label: 'configure（配置维护）',
    description: '允许诊断、试读、立即采集与保存/启动采集配置，禁止写点位、删除与停止',
  },
  {
    value: 'readOnly',
    label: 'readOnly（只读诊断）',
    description: '仅允许状态、监控、历史、日志与配置查询等只读操作',
  },
];

function maskSecretHint(value: string): string {
  if (value.length <= 4) {
    return '******';
  }
  return `****${value.slice(-4)}`;
}

function generateBearerToken(): string {
  return `qgc_${randomBytes(24).toString('base64url')}`;
}

function deriveDefaultTargetId(url: string, existingTargets: readonly StandaloneGatewayTargetConfig[]): string {
  if (existingTargets.length === 0) {
    return 'default';
  }
  let base = 'gateway';
  try {
    const parsed = new URL(url);
    const cleaned = parsed.hostname.replaceAll(/[^a-zA-Z0-9_-]/g, '-').replaceAll(/-+/g, '-').replaceAll(/^-|-$/g, '');
    if (cleaned) {
      base = cleaned;
    }
  } catch {
    // 忽略异常并使用保底标识
  }

  const used = new Set(existingTargets.map((item) => item.id));
  if (!used.has(base)) {
    return base;
  }
  let index = 2;
  while (used.has(`${base}-${index}`)) {
    index += 1;
  }
  return `${base}-${index}`;
}

function deriveDefaultTargetName(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host || 'default';
  } catch {
    return 'default';
  }
}

/**
 * 默认网关连通性测试器：通过 `GatewayClient.getSystemStatus()` 登录并读取节点信息，不保存明文凭据。
 *
 * @param target 目标网关连接配置
 * @returns 包含状态、节点 ID、版本与耗时的测试结果
 */
export async function testGatewayConnection(
  target: StandaloneGatewayTargetConfig,
): Promise<GatewayConnectionTestResult> {
  const startedAt = Date.now();
  const client = new GatewayClient({
    baseUrl: target.url,
    username: target.username,
    password: target.password,
  });
  try {
    const status = await client.systemStatus();
    return {
      id: target.id,
      name: target.name,
      url: target.url,
      ok: true,
      durationMs: Date.now() - startedAt,
      nodeId: status.nodeId,
      version: status.version,
    };
  } catch (error) {
    return {
      id: target.id,
      name: target.name,
      url: target.url,
      ok: false,
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    client.close();
  }
}

function formatTestResultLine(result: GatewayConnectionTestResult): string {
  if (result.ok) {
    const parts = [result.nodeId ? `nodeId=${result.nodeId}` : '', result.version ? `version=${result.version}` : '']
      .filter(Boolean)
      .join(', ');
    const detail = parts ? ` (${parts})` : '';
    return `  ✓ [${result.id}] ${result.name} (${result.url}) 连通正常${detail} - ${result.durationMs}ms`;
  }
  return `  ✗ [${result.id}] ${result.name} (${result.url}) 连通失败：${result.error ?? '未知错误'} - ${result.durationMs}ms`;
}

function printTargetsSummary(targets: readonly StandaloneGatewayTargetConfig[], print: (line?: string) => void): void {
  print('当前已配置网关：');
  for (const [index, target] of targets.entries()) {
    print(`  ${index + 1}. [${target.id}] ${target.name} -> ${target.url} (用户名: ${target.username}, 密码: ******)`);
  }
}

async function promptSingleTarget(
  prompt: PromptIO,
  targets: readonly StandaloneGatewayTargetConfig[],
  tester: GatewayConnectionTester,
): Promise<StandaloneGatewayTargetConfig> {
  let draftUrl: string | undefined;
  let draftId: string | undefined;
  let draftName: string | undefined;
  let draftUsername: string | undefined;
  let draftPassword: string | undefined;

  while (true) {
    const url = await prompt.ask('网关地址（例如 https://192.168.1.10:31110）', {
      defaultValue: draftUrl,
      validate: (value) =>
        GatewayUrlSchema.safeParse(value).success ? null : '请输入合法的 http:// 或 https:// 地址',
    });

    const suggestedId = draftId ?? deriveDefaultTargetId(url, targets);
    const id = await prompt.ask('网关 ID（唯一标识，用于多网关时指定 target）', {
      defaultValue: suggestedId,
    });

    const existing = targets.find((item) => item.id === id);
    if (existing) {
      prompt.print(`检测到已有网关 ID「${id}」，本次将更新该网关配置。`);
    }

    const name = await prompt.ask('网关显示名称', {
      defaultValue: draftName ?? existing?.name ?? deriveDefaultTargetName(url),
    });

    const username = await prompt.ask('网关登录用户名', {
      defaultValue: draftUsername ?? existing?.username ?? 'center',
    });

    const previousPassword = draftPassword ?? existing?.password;
    const passwordPrompt = previousPassword
      ? '网关登录密码（直接回车保留原密码）'
      : '网关登录密码';
    const inputPassword = await prompt.askSecret(passwordPrompt, {
      allowEmpty: Boolean(previousPassword),
    });
    const password = inputPassword || previousPassword || '';

    const candidate: StandaloneGatewayTargetConfig = { id, name, url, username, password };
    const shouldTest = await prompt.confirm('是否立即测试该网关连通性？', true);
    if (shouldTest) {
      const result = await tester(candidate);
      prompt.print(formatTestResultLine(result));
      if (!result.ok) {
        const retry = await prompt.confirm('连通性测试未通过，是否重新填写该网关连接信息？', true);
        if (retry) {
          draftUrl = url;
          draftId = id;
          draftName = name;
          draftUsername = username;
          draftPassword = password;
          continue;
        }
      }
    }

    return candidate;
  }
}

async function promptHttpConfig(
  prompt: PromptIO,
  existingHttp?: StandaloneMcpHttpConfig,
): Promise<StandaloneMcpHttpConfig | undefined> {
  const enableHttp = await prompt.confirm(
    '是否配置远程 Streamable HTTP 服务（供云平台 AI 通过 Bearer Token 接入）？',
    Boolean(existingHttp),
  );
  if (!enableHttp) {
    if (existingHttp) {
      const clearExisting = await prompt.confirm('是否清除原有的 HTTP 服务配置？', true);
      if (!clearExisting) {
        return existingHttp;
      }
    }
    return undefined;
  }

  const host = await prompt.ask('HTTP 监听地址（host）', {
    defaultValue: existingHttp?.host ?? '127.0.0.1',
  });

  const portText = await prompt.ask('HTTP 监听端口（port）', {
    defaultValue: String(existingHttp?.port ?? 3100),
    validate: (value) => {
      const port = Number(value);
      return Number.isInteger(port) && port >= 1 && port <= 65535
        ? null
        : '请输入 1 到 65535 之间的整数端口';
    },
  });
  const port = Number(portText);

  let tokens: McpHttpTokenConfig[] = existingHttp?.tokens ? [...existingHttp.tokens] : [];
  if (tokens.length > 0) {
    prompt.print('当前已配置的 HTTP 访问令牌：');
    for (const entry of tokens) {
      prompt.print(`  - ${entry.name}（权限: ${entry.scope}, 令牌: ${maskSecretHint(entry.token)}）`);
    }
    const tokenMode = await prompt.select<'keep' | 'add' | 'replace'>(
      '请选择 HTTP 访问令牌处理方式：',
      [
        { value: 'keep', label: '保留现有令牌' },
        { value: 'add', label: '在现有基础上新增令牌' },
        { value: 'replace', label: '清空并重新配置令牌' },
      ],
      'keep',
    );
    if (tokenMode === 'replace') {
      tokens = [];
    } else if (tokenMode === 'keep') {
      return { host, port, tokens };
    }
  }

  let adding = true;
  while (adding) {
    const defaultName = tokens.length === 0 ? 'cloud-ai' : `cloud-ai-${tokens.length + 1}`;
    const name = await prompt.ask('令牌名称（仅用于标识与审计记录）', { defaultValue: defaultName });
    const scope = await prompt.select<McpScope>('选择该令牌的权限档位：', SCOPE_CHOICES, 'configure');
    const customToken = await prompt.askSecret('访问令牌（直接回车将自动生成随机高强度令牌）', {
      allowEmpty: true,
    });
    const token = customToken || generateBearerToken();
    if (!customToken) {
      prompt.print(`已生成访问令牌（请立即复制保存，后续 status 命令不会再显示明文）：${token}`);
    }
    tokens.push({ name, token, scope });
    adding = await prompt.confirm('是否继续添加其他 HTTP 访问令牌？', false);
  }

  return { host, port, tokens };
}

/**
 * 运行交互式配置向导，引导完成网关连接、默认权限档位与可选 HTTP 令牌配置，并写入本地 `0600` 配置文件。
 *
 * @param options 向导运行选项（支持注入配置文件路径、交互接口与测试器）
 * @returns 已保存的配置对象；用户取消覆写损坏配置时返回 `null`
 */
export async function runSetupWizard(
  options: RunSetupWizardOptions = {},
): Promise<StandaloneMcpConfigFile | null> {
  const ownsPrompt = !options.prompt;
  const prompt = options.prompt ?? createTerminalPromptIO();
  const tester = options.tester ?? testGatewayConnection;
  const configPath = getDefaultConfigPath({ configPath: options.configPath, env: options.env });

  try {
    prompt.print('=== QtGateway MCP 交互式配置向导 ===');
    prompt.print(`配置文件位置：${configPath}`);
    prompt.print('');

    let existing: StandaloneMcpConfigFile | null = null;
    try {
      existing = await loadConfigFile(configPath);
      if (existing) {
        prompt.print(`已加载现有配置（共 ${existing.targets.length} 台网关），可直接增量修改。`);
      }
    } catch (error) {
      prompt.print(`现有配置文件无法加载：${error instanceof Error ? error.message : String(error)}`);
      const overwrite = await prompt.confirm('是否忽略损坏的配置并重新创建？', false);
      if (!overwrite) {
        prompt.print('已取消配置。');
        return null;
      }
    }

    const targets: StandaloneGatewayTargetConfig[] = existing ? existing.targets.map((t) => ({ ...t })) : [];

    if (targets.length === 0) {
      prompt.print('尚未配置任何 QtGateway 网关，先添加第一台网关：');
      const created = await promptSingleTarget(prompt, targets, tester);
      targets.push(created);
    }

    let editingTargets = true;
    while (editingTargets) {
      prompt.print('');
      printTargetsSummary(targets, prompt.print);
      const action = await prompt.select<'next' | 'add' | 'delete' | 'test'>(
        '请选择网关清单操作：',
        [
          { value: 'next', label: '完成网关配置，继续下一步' },
          { value: 'add', label: '添加或更新一台网关' },
          { value: 'delete', label: '删除一台网关' },
          { value: 'test', label: '测试全部已配置网关连通性' },
        ],
        'next',
      );

      if (action === 'add') {
        const candidate = await promptSingleTarget(prompt, targets, tester);
        const existingIndex = targets.findIndex((item) => item.id === candidate.id);
        if (existingIndex >= 0) {
          targets[existingIndex] = candidate;
        } else {
          targets.push(candidate);
        }
      } else if (action === 'delete') {
        if (targets.length <= 1) {
          prompt.print('至少需要保留一台网关；如需替换，请先添加新网关或使用相同 ID 更新。');
          continue;
        }
        const targetId = await prompt.select(
          '请选择要删除的网关：',
          targets.map((item) => ({
            value: item.id,
            label: `[${item.id}] ${item.name} (${item.url})`,
          })),
        );
        const targetItem = targets.find((item) => item.id === targetId);
        if (targetItem && (await prompt.confirm(`确认删除网关「${targetItem.name} (${targetItem.id})」？`, false))) {
          const idx = targets.findIndex((item) => item.id === targetId);
          if (idx >= 0) {
            targets.splice(idx, 1);
          }
        }
      } else if (action === 'test') {
        prompt.print('正在测试网关连通性...');
        for (const item of targets) {
          const result = await tester(item);
          prompt.print(formatTestResultLine(result));
        }
      } else {
        editingTargets = false;
      }
    }

    prompt.print('');
    const scope = await prompt.select<McpScope>(
      '请选择默认 stdio 权限档位（供 Claude Code 等本地客户端使用）：',
      SCOPE_CHOICES,
      existing?.scope ?? 'full',
    );

    prompt.print('');
    const httpConfig = await promptHttpConfig(prompt, existing?.http);

    const nextConfig: StandaloneMcpConfigFile = {
      version: 1,
      scope,
      targets,
      ...(httpConfig ? { http: httpConfig } : {}),
    };

    await saveConfigFile(nextConfig, configPath);

    prompt.print('');
    prompt.print(`配置已保存至：${configPath}（文件权限已设为仅当前用户可读写的 0600）`);
    prompt.print('后续可直接启动（无需再手工导出环境变量）：');
    prompt.print('  - 查看当前生效配置：qtgateway-mcp status');
    prompt.print('  - 测试网关连通性：  qtgateway-mcp test');
    prompt.print('  - Claude Code 插件：claude --plugin-dir ./plugin');
    if (httpConfig) {
      prompt.print(`  - 远程 HTTP 服务：  qtgateway-mcp --http`);
    }

    return nextConfig;
  } finally {
    if (ownsPrompt) {
      prompt.close();
    }
  }
}

/**
 * 查看当前 `qtgateway-mcp` 生效配置来源与脱敏摘要（绝不输出明文密码或 Token）。
 *
 * @param options 状态查看选项
 * @returns 无返回值
 */
export async function runStatusCommand(options: RunStatusCommandOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  const print = options.print ?? console.log;
  const configPath = getDefaultConfigPath({ configPath: options.configPath, env });

  print(`配置文件路径：${configPath}`);

  let configFile: StandaloneMcpConfigFile | null = null;
  let configLoadError: string | null = null;
  try {
    configFile = await loadConfigFile(configPath);
  } catch (error) {
    configLoadError = error instanceof Error ? error.message : String(error);
  }

  if (configLoadError) {
    print(`配置文件状态：无效（${configLoadError}）`);
  } else if (configFile) {
    print('配置文件状态：已配置');
  } else {
    print('配置文件状态：未创建（可运行 qtgateway-mcp setup 创建）');
  }

  let targetSource = '未配置';
  if (env.QTGATEWAY_TARGETS?.trim()) {
    targetSource = '环境变量 QTGATEWAY_TARGETS';
  } else if (env.QTGATEWAY_URL?.trim() || env.QTGATEWAY_USERNAME?.trim() || env.QTGATEWAY_PASSWORD) {
    targetSource = '单网关环境变量 QTGATEWAY_URL/USERNAME/PASSWORD';
  } else if (
    env.CLAUDE_PLUGIN_OPTION_GATEWAY_URL?.trim() ||
    env.CLAUDE_PLUGIN_OPTION_GATEWAY_USERNAME?.trim() ||
    env.CLAUDE_PLUGIN_OPTION_GATEWAY_PASSWORD
  ) {
    targetSource = 'Claude Code 插件配置 (userConfig)';
  } else if (configFile?.targets.length) {
    targetSource = '本地配置文件';
  }

  print('');
  print(`网关连接配置（来源：${targetSource}）：`);
  try {
    const targets = loadStandaloneGatewayTargets(env, configFile);
    for (const item of targets) {
      print(`  - [${item.id}] ${item.name} -> ${item.url} (用户名: ${item.username}, 密码: ******)`);
    }
  } catch (error) {
    print(`  （未就绪：${error instanceof Error ? error.message : String(error)}）`);
  }

  const effectiveScopeRaw =
    env.QTGATEWAY_SCOPE?.trim() ||
    env.CLAUDE_PLUGIN_OPTION_GATEWAY_SCOPE?.trim() ||
    configFile?.scope ||
    'full';
  const scopeParsed = McpScopeSchema.safeParse(effectiveScopeRaw);
  const scopeSource = env.QTGATEWAY_SCOPE?.trim()
    ? '环境变量 QTGATEWAY_SCOPE'
    : env.CLAUDE_PLUGIN_OPTION_GATEWAY_SCOPE?.trim()
      ? 'Claude Code 插件配置 (userConfig)'
      : configFile?.scope
        ? '本地配置文件'
        : '默认值';
  print('');
  print(
    `stdio 权限档位：${scopeParsed.success ? scopeParsed.data : `${effectiveScopeRaw}（无效值）`}（来源：${scopeSource}）`,
  );

  const effectiveHost = env.MCP_HOST?.trim() || configFile?.http?.host || '127.0.0.1';
  const effectivePort = env.MCP_PORT?.trim() || String(configFile?.http?.port ?? 3100);
  print('');
  print(`Streamable HTTP 监听：http://${effectiveHost}:${effectivePort}/mcp`);
  try {
    const tokens = loadMcpHttpTokens(env, configFile);
    const tokenSource = env.MCP_TOKENS?.trim()
      ? '环境变量 MCP_TOKENS'
      : env.MCP_API_TOKEN?.trim()
        ? '环境变量 MCP_API_TOKEN'
        : '本地配置文件';
    print(`HTTP 访问令牌（来源：${tokenSource}）：`);
    for (const entry of tokens) {
      print(`  - ${entry.name}（权限: ${entry.scope}, 令牌: ${maskSecretHint(entry.token)}）`);
    }
  } catch {
    print('HTTP 访问令牌：未配置（仅使用 stdio 时无需配置；如需启用 HTTP 请运行 qtgateway-mcp setup 或设置 MCP_TOKENS）');
  }
}

/**
 * 测试全部或指定网关的登录与系统状态连通性。
 *
 * @param options 连通性测试选项
 * @returns 是否全部通过及逐台结果
 */
export async function runTestCommand(options: RunTestCommandOptions = {}): Promise<{
  allPassed: boolean;
  results: GatewayConnectionTestResult[];
}> {
  const env = options.env ?? process.env;
  const print = options.print ?? console.log;
  const tester = options.tester ?? testGatewayConnection;
  const configPath = getDefaultConfigPath({ configPath: options.configPath, env });
  const configFile = await loadConfigFile(configPath);
  const allTargets = loadStandaloneGatewayTargets(env, configFile);

  let selectedTargets = allTargets;
  const requested = options.target?.trim();
  if (requested) {
    const matched = allTargets.filter((item) => item.id === requested || item.name === requested);
    if (matched.length === 0) {
      const names = allTargets.map((item) => `${item.name}(${item.id})`).join('、');
      throw new Error(`未找到目标网关「${requested}」，当前已配置：${names}`);
    }
    selectedTargets = matched;
  }

  print(`正在测试 ${selectedTargets.length} 台 QtGateway 网关连通性...`);
  const results: GatewayConnectionTestResult[] = [];
  for (const item of selectedTargets) {
    const result = await tester(item);
    results.push(result);
    print(formatTestResultLine(result));
  }

  const allPassed = results.every((item) => item.ok);
  return { allPassed, results };
}

/**
 * 生成 `qtgateway-mcp` 命令行帮助文本。
 *
 * @returns 中文命令行帮助说明
 */
export function formatHelpText(): string {
  return [
    'qtgateway-mcp - QtGateway 独立 MCP 服务与配置工具',
    '',
    '用法：',
    '  qtgateway-mcp setup [--config <path>]     交互式配置网关连接、权限档位与 HTTP 令牌',
    '  qtgateway-mcp status [--config <path>]    查看当前生效配置与来源（凭据自动脱敏）',
    '  qtgateway-mcp test [target] [--config <path>]',
    '                                            测试全部或指定网关连通性',
    '  qtgateway-mcp [--config <path>]           以 stdio 模式启动 MCP（默认，供 Claude Code 使用）',
    '  qtgateway-mcp --http [--config <path>]    以无状态 Streamable HTTP 模式启动 MCP',
    '  qtgateway-mcp --help                      显示此帮助信息',
    '',
    '常用选项：',
    '  -c, --config <path>   指定本地配置文件路径（默认 ~/.config/qtgateway-mcp/config.json）',
    '  --http                启用 Streamable HTTP 服务（POST /mcp 与 GET /health）',
    '  -h, --help            显示帮助信息',
    '',
    '配置优先级（高 -> 低）：',
    '  环境变量（QTGATEWAY_TARGETS / QTGATEWAY_URL+USERNAME+PASSWORD / MCP_TOKENS / MCP_API_TOKEN）',
    '  > --config 指定文件 / QTGATEWAY_CONFIG > 用户本地配置文件',
  ].join('\n');
}
