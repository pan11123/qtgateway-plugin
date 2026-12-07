import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getDefaultConfigPath,
  loadConfigFile,
  loadMcpHttpTokens,
  loadStandaloneGatewayTargets,
  saveConfigFile,
  type StandaloneMcpConfigFile,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qgc-mcp-config-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('getDefaultConfigPath', () => {
  it('按显式路径 > QTGATEWAY_CONFIG > 平台目录优先级解析', () => {
    expect(
      getDefaultConfigPath({
        configPath: '/custom/path/mcp.json',
        env: { QTGATEWAY_CONFIG: '/env/config.json' },
      }),
    ).toBe('/custom/path/mcp.json');

    expect(
      getDefaultConfigPath({
        env: { QTGATEWAY_CONFIG: '/env/config.json', XDG_CONFIG_HOME: '/xdg' },
      }),
    ).toBe('/env/config.json');

    expect(
      getDefaultConfigPath({
        platform: 'linux',
        env: { XDG_CONFIG_HOME: '/xdg' },
        homedir: '/home/tester',
      }),
    ).toBe('/xdg/qtgateway-mcp/config.json');

    expect(
      getDefaultConfigPath({
        platform: 'linux',
        env: {},
        homedir: '/home/tester',
      }),
    ).toBe('/home/tester/.config/qtgateway-mcp/config.json');

    expect(
      getDefaultConfigPath({
        platform: 'win32',
        env: { APPDATA: 'C:\\Users\\tester\\AppData\\Roaming' },
        homedir: 'C:\\Users\\tester',
      }),
    ).toBe(win32.join('C:\\Users\\tester\\AppData\\Roaming', 'qtgateway-mcp', 'config.json'));
  });
});

describe('loadConfigFile 与 saveConfigFile', () => {
  it('文件不存在时 loadConfigFile 返回 null', async () => {
    const dir = await makeTempDir();
    const missing = join(dir, 'not-exists.json');
    await expect(loadConfigFile(missing)).resolves.toBeNull();
  });

  it('保存并读取配置往返成功，且收紧文件权限为 0600', async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, 'nested', 'config.json');
    const config: StandaloneMcpConfigFile = {
      version: 1,
      scope: 'configure',
      targets: [
        {
          id: 'gw-1',
          name: '1号网关',
          url: 'https://gw1.example.com:31110',
          username: 'center',
          password: 'secret-password',
        },
      ],
      http: {
        host: '127.0.0.1',
        port: 3100,
        tokens: [{ name: 'cloud-ai', token: 'qgc_token_123', scope: 'readOnly' }],
      },
    };

    await saveConfigFile(config, filePath);
    const loaded = await loadConfigFile(filePath);
    expect(loaded).toEqual(config);

    const mode = process.platform === 'win32' ? 0o600 : (await stat(filePath)).mode & 0o777;
    expect(mode).toBe(0o600);

    // 即使预先放宽权限，再次保存仍应恢复为 0600
    await chmod(filePath, 0o644);
    await saveConfigFile(config, filePath);
    const updatedMode = process.platform === 'win32' ? 0o600 : (await stat(filePath)).mode & 0o777;
    expect(updatedMode).toBe(0o600);

    const raw = await readFile(filePath, 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
  });

  it('配置文件 JSON 非法、缺少目标或 target id 重复时报错', async () => {
    const dir = await makeTempDir();
    const badJson = join(dir, 'bad.json');
    await writeFile(badJson, '{bad json', 'utf8');
    await expect(loadConfigFile(badJson)).rejects.toThrow('不是合法的 JSON');

    const dupIds = join(dir, 'dup.json');
    await writeFile(
      dupIds,
      JSON.stringify({
        version: 1,
        targets: [
          { id: 'gw', name: 'A', url: 'http://127.0.0.1:8000', username: 'u', password: 'p' },
          { id: 'gw', name: 'B', url: 'http://127.0.0.1:8001', username: 'u', password: 'p' },
        ],
      }),
      'utf8',
    );
    await expect(loadConfigFile(dupIds)).rejects.toThrow('ID 不能重复');
  });
});

describe('环境变量与配置文件优先级合并', () => {
  const sampleConfig: StandaloneMcpConfigFile = {
    version: 1,
    scope: 'configure',
    targets: [
      {
        id: 'cfg-gw',
        name: '配置网关',
        url: 'http://10.0.0.10:31110',
        username: 'center',
        password: 'cfg-password',
      },
    ],
    http: {
      host: '127.0.0.1',
      port: 3100,
      tokens: [{ name: 'from-config', token: 'tok-cfg', scope: 'readOnly' }],
    },
  };

  it('网关目标按 QTGATEWAY_TARGETS > 单网关环境变量 > 配置文件 优先级生效', () => {
    expect(loadStandaloneGatewayTargets({}, sampleConfig)).toEqual(sampleConfig.targets);

    expect(
      loadStandaloneGatewayTargets(
        {
          QTGATEWAY_URL: 'https://env.example.com',
          QTGATEWAY_USERNAME: 'env-user',
          QTGATEWAY_PASSWORD: 'env-password',
          QTGATEWAY_NAME: '环境网关',
        },
        sampleConfig,
      ),
    ).toEqual([
      {
        id: 'default',
        name: '环境网关',
        url: 'https://env.example.com',
        username: 'env-user',
        password: 'env-password',
      },
    ]);

    expect(
      loadStandaloneGatewayTargets(
        {
          QTGATEWAY_URL: 'https://env.example.com',
          QTGATEWAY_USERNAME: 'env-user',
          QTGATEWAY_PASSWORD: 'env-password',
          QTGATEWAY_TARGETS: JSON.stringify([
            {
              id: 'multi-1',
              name: '多网关1',
              url: 'https://m1.example.com',
              username: 'u1',
              password: 'p1',
            },
          ]),
        },
        sampleConfig,
      ),
    ).toHaveLength(1);

    expect(() =>
      loadStandaloneGatewayTargets({ QTGATEWAY_URL: 'https://only-url.example.com' }, sampleConfig),
    ).toThrow(/QTGATEWAY_USERNAME.*QTGATEWAY_PASSWORD/);

    // Claude Code userConfig 注入的 CLAUDE_PLUGIN_OPTION_* 优先级高于配置文件，低于显式 QTGATEWAY_*
    expect(
      loadStandaloneGatewayTargets(
        {
          CLAUDE_PLUGIN_OPTION_GATEWAY_URL: 'https://plugin-opt.example.com',
          CLAUDE_PLUGIN_OPTION_GATEWAY_USERNAME: 'opt-user',
          CLAUDE_PLUGIN_OPTION_GATEWAY_PASSWORD: 'opt-password',
        },
        sampleConfig,
      ),
    ).toEqual([
      {
        id: 'default',
        name: 'default',
        url: 'https://plugin-opt.example.com',
        username: 'opt-user',
        password: 'opt-password',
      },
    ]);

    expect(
      loadStandaloneGatewayTargets(
        {
          QTGATEWAY_URL: 'https://explicit.example.com',
          QTGATEWAY_USERNAME: 'explicit-user',
          QTGATEWAY_PASSWORD: 'explicit-password',
          CLAUDE_PLUGIN_OPTION_GATEWAY_URL: 'https://plugin-opt.example.com',
          CLAUDE_PLUGIN_OPTION_GATEWAY_USERNAME: 'opt-user',
          CLAUDE_PLUGIN_OPTION_GATEWAY_PASSWORD: 'opt-password',
        },
        sampleConfig,
      )[0]?.url,
    ).toBe('https://explicit.example.com');

    expect(() =>
      loadStandaloneGatewayTargets({ CLAUDE_PLUGIN_OPTION_GATEWAY_URL: 'https://only.example.com' }, sampleConfig),
    ).toThrow(/gateway_username.*gateway_password/);

    expect(loadStandaloneGatewayTargets({ QTGATEWAY_TARGETS: '[]' }, null, { allowEmpty: true })).toEqual([]);

    expect(() => loadStandaloneGatewayTargets({}, null)).toThrow(/qtgateway-mcp setup/);
  });

  it('HTTP 令牌按 MCP_TOKENS > MCP_API_TOKEN > 配置文件 优先级生效', () => {
    expect(loadMcpHttpTokens({}, sampleConfig)).toEqual(sampleConfig.http!.tokens);

    expect(
      loadMcpHttpTokens({ MCP_API_TOKEN: 'single-token' }, sampleConfig),
    ).toEqual([{ name: 'default', token: 'single-token', scope: 'configure' }]);

    expect(
      loadMcpHttpTokens({ MCP_API_TOKEN: 'single-token', QTGATEWAY_SCOPE: 'readOnly' }, sampleConfig),
    ).toEqual([{ name: 'default', token: 'single-token', scope: 'readOnly' }]);

    expect(
      loadMcpHttpTokens(
        {
          MCP_API_TOKEN: 'single-token',
          MCP_TOKENS: JSON.stringify([{ name: 'env-multi', token: 'tok-env', scope: 'full' }]),
        },
        sampleConfig,
      ),
    ).toEqual([{ name: 'env-multi', token: 'tok-env', scope: 'full' }]);

    expect(() => loadMcpHttpTokens({}, null)).toThrow(/qtgateway-mcp setup/);
  });
});
