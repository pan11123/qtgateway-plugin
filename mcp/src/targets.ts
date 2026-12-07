import { z } from 'zod';
import { GatewayClient } from './gateway-client.js';
import type { GatewayTargetResolver } from './tools/helpers.js';

/** 独立模式下的单台网关连接配置 */
export interface StandaloneGatewayTargetConfig {
  id: string;
  name: string;
  url: string;
  username: string;
  password: string;
}

/** 单台独立网关连接配置的 Zod schema */
export const TargetConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  url: z.url({ protocol: /^https?$/ }),
  username: z.string().min(1),
  password: z.string().min(1),
});

const TargetsArraySchema = z.array(TargetConfigSchema).min(1);

interface SingleEnvFields {
  label: string;
  url: string | undefined;
  username: string | undefined;
  password: string | undefined;
  name: string | undefined;
  missingNames: { url: string; username: string; password: string };
}

function resolveSingleTargetFromFields(fields: SingleEnvFields): StandaloneGatewayTargetConfig | null {
  const url = fields.url?.trim();
  const username = fields.username?.trim();
  const password = fields.password;
  if (!url && !username && !password) {
    return null;
  }

  const missing: string[] = [];
  if (!url) missing.push(fields.missingNames.url);
  if (!username) missing.push(fields.missingNames.username);
  if (!password) missing.push(fields.missingNames.password);
  if (missing.length > 0) {
    throw new Error(`${fields.label}不完整，缺少：${missing.join('、')}`);
  }

  const name = fields.name?.trim() || 'default';
  const parsed = TargetConfigSchema.safeParse({
    id: 'default',
    name,
    url,
    username,
    password,
  });
  if (!parsed.success) {
    throw new Error(`${fields.label}无效：${parsed.error.issues[0]?.message ?? '格式错误'}`);
  }
  return parsed.data;
}

/**
 * 从环境变量或配置文件解析独立运行模式的目标网关清单。
 *
 * 优先级（从高到低）：
 * 1. 多网关环境变量：`QTGATEWAY_TARGETS`（JSON 数组 `[{ id, name, url, username, password }]`）
 * 2. 单网关环境变量：`QTGATEWAY_URL`、`QTGATEWAY_USERNAME`、`QTGATEWAY_PASSWORD`（可选 `QTGATEWAY_NAME`）
 * 3. Claude Code 插件 `userConfig`：`CLAUDE_PLUGIN_OPTION_GATEWAY_URL/USERNAME/PASSWORD`
 * 4. 本地配置文件：`configFile.targets`
 *
 * @param env 环境变量映射，默认取 `process.env`
 * @param configFile 可选的已加载配置文件内容（未传入时不会隐式读取磁盘）
 * @param options 可选解析控制选项（如 `allowEmpty` 允许显式 `QTGATEWAY_TARGETS='[]'`）
 * @returns 解析后的目标网关列表
 * @throws Error 未配置任何网关、部分环境变量缺失或格式无效时抛出
 */
export function loadStandaloneGatewayTargets(
  env: NodeJS.ProcessEnv = process.env,
  configFile?: { targets?: StandaloneGatewayTargetConfig[] } | null,
  options: { allowEmpty?: boolean } = {},
): StandaloneGatewayTargetConfig[] {
  const rawTargets = env.QTGATEWAY_TARGETS?.trim();
  if (rawTargets) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawTargets);
    } catch {
      throw new Error('QTGATEWAY_TARGETS 不是合法的 JSON 数组');
    }
    if (options.allowEmpty && Array.isArray(parsedJson) && parsedJson.length === 0) {
      return [];
    }
    const parsed = TargetsArraySchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new Error(`QTGATEWAY_TARGETS 配置无效：${parsed.error.issues[0]?.message ?? '格式错误'}`);
    }
    return parsed.data;
  }

  const singleFromEnv = resolveSingleTargetFromFields({
    label: '单网关环境变量',
    url: env.QTGATEWAY_URL,
    username: env.QTGATEWAY_USERNAME,
    password: env.QTGATEWAY_PASSWORD,
    name: env.QTGATEWAY_NAME,
    missingNames: {
      url: 'QTGATEWAY_URL',
      username: 'QTGATEWAY_USERNAME',
      password: 'QTGATEWAY_PASSWORD',
    },
  });
  if (singleFromEnv) {
    return [singleFromEnv];
  }

  const singleFromPluginOption = resolveSingleTargetFromFields({
    label: 'Claude Code 插件配置（userConfig）',
    url: env.CLAUDE_PLUGIN_OPTION_GATEWAY_URL,
    username: env.CLAUDE_PLUGIN_OPTION_GATEWAY_USERNAME,
    password: env.CLAUDE_PLUGIN_OPTION_GATEWAY_PASSWORD,
    name: env.CLAUDE_PLUGIN_OPTION_GATEWAY_NAME,
    missingNames: {
      url: 'gateway_url',
      username: 'gateway_username',
      password: 'gateway_password',
    },
  });
  if (singleFromPluginOption) {
    return [singleFromPluginOption];
  }

  if (configFile?.targets && configFile.targets.length > 0) {
    const parsed = TargetsArraySchema.safeParse(configFile.targets);
    if (!parsed.success) {
      throw new Error(`配置文件中的网关目标无效：${parsed.error.issues[0]?.message ?? '格式错误'}`);
    }
    return parsed.data;
  }

  throw new Error(
    '缺少网关连接配置：请运行 qtgateway-mcp setup（或 Claude Code 内执行 /plugin configure）完成配置，或设置 QTGATEWAY_URL/QTGATEWAY_USERNAME/QTGATEWAY_PASSWORD',
  );
}

/**
 * 创建带客户端会话缓存的独立网关解析器。
 *
 * @param targets 目标网关配置清单
 * @param clientOptions 可选超时与时钟覆盖（主要供测试使用）
 * @returns `GatewayTargetResolver` 与 `close()` 清理方法
 */
export function createStandaloneTargetResolver(
  targets: readonly StandaloneGatewayTargetConfig[],
  clientOptions: { requestTimeoutMs?: number; allowEmpty?: boolean } = {},
): GatewayTargetResolver & { close: () => void } {
  if (targets.length === 0 && !clientOptions.allowEmpty) {
    throw new Error('至少需要配置一台 QtGateway 目标网关');
  }

  const clients = new Map<string, GatewayClient>();
  const getClient = (config: StandaloneGatewayTargetConfig): GatewayClient => {
    let client = clients.get(config.id);
    if (!client) {
      client = new GatewayClient({
        baseUrl: config.url,
        username: config.username,
        password: config.password,
        requestTimeoutMs: clientOptions.requestTimeoutMs,
      });
      clients.set(config.id, client);
    }
    return client;
  };

  return {
    listTargets: async () => targets.map((item) => ({ id: item.id, name: item.name })),
    resolve: async (target?: string) => {
      if (targets.length === 0) {
        throw new Error('当前尚未配置任何 QtGateway 目标网关');
      }
      const normalized = target?.trim();
      let matched: StandaloneGatewayTargetConfig | undefined;
      if (!normalized) {
        if (targets.length === 1) {
          matched = targets[0];
        } else {
          const names = targets.map((item) => `${item.name}(${item.id})`).join('、');
          throw new Error(`当前配置了多台网关（${names}），请在 target 参数中指定网关名称或 ID`);
        }
      } else {
        matched = targets.find((item) => item.id === normalized || item.name === normalized);
        if (!matched) {
          throw new Error(`未找到目标网关「${normalized}」`);
        }
      }
      const selected = matched!;
      const client = getClient(selected);
      return {
        id: selected.id,
        name: selected.name,
        call: (fn) => fn(client),
      };
    },
    close: () => {
      for (const client of clients.values()) {
        client.close();
      }
      clients.clear();
    },
  };
}
