import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { parseCliArgs } from '../src/cli.js';
import {
  createTerminalPromptIO,
  loadConfigFile,
  runSetupWizard,
  runStatusCommand,
  runTestCommand,
  type PromptChoice,
  type PromptIO,
} from '../src/index.js';
import { startMiniFakeGateway } from './mini-fake-gateway.js';

type ScriptedStep =
  | { kind: 'ask'; value?: string }
  | { kind: 'secret'; value?: string }
  | { kind: 'confirm'; value?: boolean }
  | { kind: 'select'; value: unknown };

function createScriptedPromptIO(steps: ScriptedStep[]): { prompt: PromptIO; outputs: string[] } {
  let cursor = 0;
  const outputs: string[] = [];

  const nextStep = (expectedKind: ScriptedStep['kind'], question: string): ScriptedStep => {
    const step = steps[cursor];
    cursor += 1;
    if (!step) {
      throw new Error(`测试交互脚本已耗尽，缺少步骤（${expectedKind}: ${question}）`);
    }
    if (step.kind !== expectedKind) {
      throw new Error(`交互步骤类型不匹配：期望 ${step.kind}，实际处理 ${expectedKind}（${question}）`);
    }
    return step;
  };

  return {
    outputs,
    prompt: {
      ask: async (question, options = {}) => {
        const step = nextStep('ask', question) as Extract<ScriptedStep, { kind: 'ask' }>;
        const raw = step.value ?? '';
        const value = raw === '' && options.defaultValue !== undefined ? options.defaultValue : raw;
        if (options.validate) {
          const err = options.validate(value);
          if (err) {
            throw new Error(`脚本输入未通过校验（${question}）：${err}`);
          }
        }
        return value;
      },
      askSecret: async (question, options = {}) => {
        const step = nextStep('secret', question) as Extract<ScriptedStep, { kind: 'secret' }>;
        const value = step.value ?? '';
        if (value === '' && !options.allowEmpty) {
          throw new Error(`密码输入不能为空（${question}）`);
        }
        return value;
      },
      confirm: async (question, defaultValue = true) => {
        const step = nextStep('confirm', question) as Extract<ScriptedStep, { kind: 'confirm' }>;
        return step.value ?? defaultValue;
      },
      select: async <T>(question: string, choices: readonly PromptChoice<T>[]) => {
        const step = nextStep('select', question) as Extract<ScriptedStep, { kind: 'select' }>;
        const exists = choices.some((item) => Object.is(item.value, step.value));
        if (!exists) {
          throw new Error(`脚本选择项不在候选列表中（${question}）：${String(step.value)}`);
        }
        return step.value as T;
      },
      print: (line = '') => {
        outputs.push(line);
      },
      close: () => {},
    },
  };
}

let gateway: Awaited<ReturnType<typeof startMiniFakeGateway>>;
const tempDirs: string[] = [];

async function makeConfigPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qgc-mcp-interactive-'));
  tempDirs.push(dir);
  return join(dir, 'config.json');
}

beforeAll(async () => {
  gateway = await startMiniFakeGateway();
});

afterAll(async () => {
  await gateway.close();
});

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('qtgateway-mcp 交互式配置、状态与连通性测试', () => {
  it('runSetupWizard 完整向导：新增网关、实测连通性、配置 HTTP 并自动生成 0600 文件', async () => {
    const configPath = await makeConfigPath();
    const { prompt, outputs } = createScriptedPromptIO([
      { kind: 'ask', value: gateway.baseUrl },
      { kind: 'ask', value: 'gw-1' },
      { kind: 'ask', value: '1号现场网关' },
      { kind: 'ask', value: 'center' },
      { kind: 'secret', value: 'secret' },
      { kind: 'confirm', value: true }, // 立即测试连通性
      { kind: 'select', value: 'next' }, // 完成网关配置
      { kind: 'select', value: 'configure' }, // stdio 权限档位
      { kind: 'confirm', value: true }, // 启用 HTTP
      { kind: 'ask', value: '127.0.0.1' },
      { kind: 'ask', value: '3200' },
      { kind: 'ask', value: 'cloud-ai' },
      { kind: 'select', value: 'configure' },
      { kind: 'secret', value: '' }, // 留空自动生成随机令牌
      { kind: 'confirm', value: false }, // 不再继续添加令牌
    ]);

    const saved = await runSetupWizard({ configPath, prompt });
    expect(saved).not.toBeNull();
    expect(saved?.scope).toBe('configure');
    expect(saved?.targets).toEqual([
      {
        id: 'gw-1',
        name: '1号现场网关',
        url: gateway.baseUrl,
        username: 'center',
        password: 'secret',
      },
    ]);
    expect(saved?.http?.host).toBe('127.0.0.1');
    expect(saved?.http?.port).toBe(3200);
    expect(saved?.http?.tokens[0]?.name).toBe('cloud-ai');
    expect(saved?.http?.tokens[0]?.token).toMatch(/^qgc_/);

    const onDisk = await loadConfigFile(configPath);
    expect(onDisk).toEqual(saved);

    const mode = process.platform === 'win32' ? 0o600 : (await stat(configPath)).mode & 0o777;
    expect(mode).toBe(0o600);

    const printed = outputs.join('\n');
    expect(printed).toContain('连通正常');
    expect(printed).toContain('nodeId=gw-mini');
    expect(printed).toContain(saved!.http!.tokens[0]!.token);
    expect(printed).not.toContain('password: secret');
  });

  it('runSetupWizard 增量修改：追加第二台网关、留空密码更新原网关并删除第二台网关', async () => {
    const configPath = await makeConfigPath();
    const initial = await runSetupWizard({
      configPath,
      prompt: createScriptedPromptIO([
        { kind: 'ask', value: gateway.baseUrl },
        { kind: 'ask', value: 'gw-1' },
        { kind: 'ask', value: '主网关' },
        { kind: 'ask', value: 'center' },
        { kind: 'secret', value: 'secret' },
        { kind: 'confirm', value: false },
        { kind: 'select', value: 'next' },
        { kind: 'select', value: 'full' },
        { kind: 'confirm', value: false },
      ]).prompt,
    });
    expect(initial?.targets).toHaveLength(1);

    const updated = await runSetupWizard({
      configPath,
      prompt: createScriptedPromptIO([
        { kind: 'select', value: 'add' }, // 添加第二台
        { kind: 'ask', value: gateway.baseUrl },
        { kind: 'ask', value: 'gw-2' },
        { kind: 'ask', value: '备用网关' },
        { kind: 'ask', value: 'center' },
        { kind: 'secret', value: 'secret-2' },
        { kind: 'confirm', value: false },
        { kind: 'select', value: 'add' }, // 用同 ID 更新 gw-1，密码留空保留原值
        { kind: 'ask', value: gateway.baseUrl },
        { kind: 'ask', value: 'gw-1' },
        { kind: 'ask', value: '主网关（已改名）' },
        { kind: 'ask', value: 'center' },
        { kind: 'secret', value: '' },
        { kind: 'confirm', value: false },
        { kind: 'select', value: 'delete' }, // 删除 gw-2
        { kind: 'select', value: 'gw-2' },
        { kind: 'confirm', value: true },
        { kind: 'select', value: 'next' },
        { kind: 'select', value: 'readOnly' },
        { kind: 'confirm', value: false },
      ]).prompt,
    });

    expect(updated?.scope).toBe('readOnly');
    expect(updated?.targets).toEqual([
      {
        id: 'gw-1',
        name: '主网关（已改名）',
        url: gateway.baseUrl,
        username: 'center',
        password: 'secret',
      },
    ]);
  });

  it('runStatusCommand 脱敏展示配置来源并禁止输出明文密码与令牌', async () => {
    const configPath = await makeConfigPath();
    await runSetupWizard({
      configPath,
      prompt: createScriptedPromptIO([
        { kind: 'ask', value: gateway.baseUrl },
        { kind: 'ask', value: 'gw-1' },
        { kind: 'ask', value: '状态网关' },
        { kind: 'ask', value: 'center' },
        { kind: 'secret', value: 'ultra-secret-pw' },
        { kind: 'confirm', value: false },
        { kind: 'select', value: 'next' },
        { kind: 'select', value: 'configure' },
        { kind: 'confirm', value: true },
        { kind: 'ask', value: '127.0.0.1' },
        { kind: 'ask', value: '3100' },
        { kind: 'ask', value: 'cloud-ro' },
        { kind: 'select', value: 'readOnly' },
        { kind: 'secret', value: 'tok_super_secret_9876' },
        { kind: 'confirm', value: false },
      ]).prompt,
    });

    const lines: string[] = [];
    await runStatusCommand({ configPath, env: {}, print: (line) => lines.push(line) });
    const text = lines.join('\n');

    expect(text).toContain('来源：本地配置文件');
    expect(text).toContain('状态网关');
    expect(text).toContain('****9876');
    expect(text).not.toContain('ultra-secret-pw');
    expect(text).not.toContain('tok_super_secret_9876');

    const envLines: string[] = [];
    await runStatusCommand({
      configPath,
      env: { QTGATEWAY_SCOPE: 'readOnly' },
      print: (line) => envLines.push(line),
    });
    expect(envLines.join('\n')).toContain('来源：环境变量 QTGATEWAY_SCOPE');

    const pluginOptLines: string[] = [];
    await runStatusCommand({
      configPath,
      env: {
        CLAUDE_PLUGIN_OPTION_GATEWAY_URL: 'https://opt.example.com',
        CLAUDE_PLUGIN_OPTION_GATEWAY_USERNAME: 'opt-admin',
        CLAUDE_PLUGIN_OPTION_GATEWAY_PASSWORD: 'opt-secret-password',
        CLAUDE_PLUGIN_OPTION_GATEWAY_SCOPE: 'configure',
      },
      print: (line) => pluginOptLines.push(line),
    });
    const pluginOptText = pluginOptLines.join('\n');
    expect(pluginOptText).toContain('来源：Claude Code 插件配置 (userConfig)');
    expect(pluginOptText).toContain('https://opt.example.com');
    expect(pluginOptText).not.toContain('opt-secret-password');
  });

  it('runTestCommand 支持全部与单台网关连通性测试，凭据错误时返回失败', async () => {
    const configPath = await makeConfigPath();
    await runSetupWizard({
      configPath,
      prompt: createScriptedPromptIO([
        { kind: 'ask', value: gateway.baseUrl },
        { kind: 'ask', value: 'gw-ok' },
        { kind: 'ask', value: '正常网关' },
        { kind: 'ask', value: 'center' },
        { kind: 'secret', value: 'secret' },
        { kind: 'confirm', value: false },
        { kind: 'select', value: 'add' },
        { kind: 'ask', value: 'http://127.0.0.1:1' },
        { kind: 'ask', value: 'gw-bad' },
        { kind: 'ask', value: '不可达网关' },
        { kind: 'ask', value: 'center' },
        { kind: 'secret', value: 'wrong' },
        { kind: 'confirm', value: false },
        { kind: 'select', value: 'next' },
        { kind: 'select', value: 'full' },
        { kind: 'confirm', value: false },
      ]).prompt,
    });

    const okLines: string[] = [];
    const okRes = await runTestCommand({
      target: 'gw-ok',
      configPath,
      env: {},
      print: (line) => okLines.push(line),
    });
    expect(okRes.allPassed).toBe(true);
    expect(okRes.results).toHaveLength(1);
    expect(okLines.join('\n')).toContain('nodeId=gw-mini');

    const allLines: string[] = [];
    const allRes = await runTestCommand({
      configPath,
      env: {},
      print: (line) => allLines.push(line),
    });
    expect(allRes.allPassed).toBe(false);
    expect(allRes.results.map((r) => r.ok)).toEqual([true, false]);
  });

  it('createTerminalPromptIO 支持流式文本、密码静音、确认与编号单选', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));

    const prompt = createTerminalPromptIO({ input, output });
    const run = async () => {
      const host = await prompt.ask('地址', { defaultValue: '127.0.0.1' });
      const password = await prompt.askSecret('密码');
      const yes = await prompt.confirm('确认', false);
      const mode = await prompt.select('模式', [
        { value: 'a', label: 'A' },
        { value: 'b', label: 'B' },
      ]);
      prompt.close();
      return { host, password, yes, mode };
    };

    const promise = run();
    input.write('\n');
    input.write('my-secret-pw\n');
    input.write('y\n');
    input.write('2\n');
    input.end();

    const result = await promise;
    expect(result).toEqual({ host: '127.0.0.1', password: 'my-secret-pw', yes: true, mode: 'b' });
    expect(chunks.join('')).not.toContain('my-secret-pw');
  });

  it('parseCliArgs 正确解析子命令与选项', () => {
    expect(parseCliArgs([])).toEqual({ command: 'serve', http: false });
    expect(parseCliArgs(['setup'])).toEqual({ command: 'setup', http: false });
    expect(parseCliArgs(['init', '--config', '/tmp/a.json'])).toEqual({
      command: 'setup',
      http: false,
      configPath: '/tmp/a.json',
    });
    expect(parseCliArgs(['status', '-c', '/tmp/b.json'])).toEqual({
      command: 'status',
      http: false,
      configPath: '/tmp/b.json',
    });
    expect(parseCliArgs(['test', 'gw-1', '--config=/tmp/c.json'])).toEqual({
      command: 'test',
      http: false,
      target: 'gw-1',
      configPath: '/tmp/c.json',
    });
    expect(parseCliArgs(['--http'])).toEqual({ command: 'serve', http: true });
    expect(parseCliArgs(['setup', '--help'])).toEqual({ command: 'help', http: false });
    expect(() => parseCliArgs(['--unknown'])).toThrow('未知参数');
    expect(() => parseCliArgs(['unknown-cmd'])).toThrow('未知命令');
  });
});
