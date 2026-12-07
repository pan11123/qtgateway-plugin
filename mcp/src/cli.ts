#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { getDefaultConfigPath, loadConfigFile } from './config-store.js';
import { loadMcpHttpTokens, startMcpHttpServer } from './http.js';
import {
  formatHelpText,
  runSetupWizard,
  runStatusCommand,
  runTestCommand,
} from './interactive.js';
import { McpScopeSchema } from './scope.js';
import { createGatewayMcpServer } from './server.js';
import { createStandaloneTargetResolver, loadStandaloneGatewayTargets } from './targets.js';

/** 支持的 CLI 子命令 */
export type CliCommand = 'serve' | 'setup' | 'status' | 'test' | 'help';

/** 解析后的 CLI 参数结构 */
export interface ParsedCliArgs {
  command: CliCommand;
  http: boolean;
  configPath?: string;
  target?: string;
}

/**
 * 解析 `qtgateway-mcp` 命令行参数。
 *
 * @param argv 命令行参数数组（不含 node 与脚本路径，即 `process.argv.slice(2)`）
 * @returns 解析后的子命令与选项
 * @throws Error 遇到未知参数、缺失参数值或多余位置参数时抛出
 */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let command: CliCommand = 'serve';
  let hasExplicitCommand = false;
  let http = false;
  let configPath: string | undefined;
  let target: string | undefined;
  let helpRequested = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      helpRequested = true;
      continue;
    }
    if (arg === '--http') {
      http = true;
      continue;
    }
    if (arg === '--config' || arg === '-c') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error(`${arg} 缺少配置文件路径参数`);
      }
      configPath = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--config=')) {
      const value = arg.slice('--config='.length);
      if (!value) {
        throw new Error('--config= 缺少配置文件路径参数');
      }
      configPath = value;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`未知参数：${arg}（运行 qtgateway-mcp --help 查看用法）`);
    }

    if (!hasExplicitCommand) {
      hasExplicitCommand = true;
      if (arg === 'setup' || arg === 'init' || arg === 'config') {
        command = 'setup';
      } else if (arg === 'status' || arg === 'show') {
        command = 'status';
      } else if (arg === 'test') {
        command = 'test';
      } else if (arg === 'serve') {
        command = 'serve';
      } else if (arg === 'help') {
        command = 'help';
      } else {
        throw new Error(`未知命令：${arg}（运行 qtgateway-mcp --help 查看用法）`);
      }
      continue;
    }

    if (command === 'test' && target === undefined) {
      target = arg;
      continue;
    }

    throw new Error(`多余的参数：${arg}（运行 qtgateway-mcp --help 查看用法）`);
  }

  if (helpRequested) {
    command = 'help';
  }

  return {
    command,
    http,
    ...(configPath !== undefined ? { configPath } : {}),
    ...(target !== undefined ? { target } : {}),
  };
}

function resolveHttpPort(envPort: string | undefined, configPort: number | undefined): number {
  if (envPort !== undefined && envPort.trim() !== '') {
    const parsed = Number(envPort);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
      throw new Error(`MCP_PORT 必须是 0 到 65535 之间的整数，当前值为：${envPort}`);
    }
    return parsed;
  }
  return configPort ?? 3100;
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));

  if (parsed.command === 'help') {
    console.log(formatHelpText());
    return;
  }

  if (parsed.command === 'setup') {
    await runSetupWizard({ configPath: parsed.configPath });
    return;
  }

  if (parsed.command === 'status') {
    await runStatusCommand({ configPath: parsed.configPath });
    return;
  }

  if (parsed.command === 'test') {
    const { allPassed } = await runTestCommand({
      target: parsed.target,
      configPath: parsed.configPath,
    });
    if (!allPassed) {
      process.exitCode = 1;
    }
    return;
  }

  const configPath = getDefaultConfigPath({ configPath: parsed.configPath });
  const configFile = await loadConfigFile(configPath);
  const useHttp = parsed.http || process.env.MCP_TRANSPORT === 'http';

  const targets = loadStandaloneGatewayTargets(process.env, configFile, { allowEmpty: !useHttp });
  const resolver = createStandaloneTargetResolver(targets, { allowEmpty: !useHttp });

  if (useHttp) {
    const tokens = loadMcpHttpTokens(process.env, configFile);
    const host = process.env.MCP_HOST?.trim() || configFile?.http?.host || '127.0.0.1';
    const port = resolveHttpPort(process.env.MCP_PORT, configFile?.http?.port);
    const { url, close } = await startMcpHttpServer({
      resolver,
      tokens,
      host,
      port,
    });
    console.error(JSON.stringify({ message: 'qtgateway-mcp HTTP 服务已启动', url: `${url}/mcp`, targets: targets.length }));

    const shutdown = () => {
      void close().finally(() => {
        resolver.close();
        process.exit(0);
      });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    return;
  }

  const scope = McpScopeSchema.parse(
    process.env.QTGATEWAY_SCOPE?.trim() ||
      process.env.CLAUDE_PLUGIN_OPTION_GATEWAY_SCOPE?.trim() ||
      configFile?.scope ||
      'full',
  );
  const server = createGatewayMcpServer({ resolver, scope });
  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = () => {
    void server.close().finally(() => {
      resolver.close();
      process.exit(0);
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

function isCliEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isCliEntrypoint()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
