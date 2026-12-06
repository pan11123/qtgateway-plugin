import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

/** 交互式单选选项 */
export interface PromptChoice<T> {
  label: string;
  value: T;
  description?: string;
}

/** 文本或密码输入选项 */
export interface PromptAskOptions {
  /** 默认值（直接回车时返回） */
  defaultValue?: string;
  /** 是否允许空字符串（默认 `false`） */
  allowEmpty?: boolean;
  /** 校验函数，返回错误文案表示不合法，返回 `null` 表示通过 */
  validate?: (value: string) => string | null;
}

/** 交互式终端输入输出接口（支持在测试中替换为内存假实现） */
export interface PromptIO {
  /** 询问普通文本输入 */
  ask: (question: string, options?: PromptAskOptions) => Promise<string>;
  /** 询问敏感输入（终端输入不回显明文） */
  askSecret: (question: string, options?: PromptAskOptions) => Promise<string>;
  /** 询问是/否确认 */
  confirm: (question: string, defaultValue?: boolean) => Promise<boolean>;
  /** 从编号列表中选择一项 */
  select: <T>(question: string, choices: readonly PromptChoice<T>[], defaultValue?: T) => Promise<T>;
  /** 输出一行提示文本 */
  print: (line?: string) => void;
  /** 关闭底层输入输出资源 */
  close: () => void;
}

/** 创建终端交互实例的选项 */
export interface TerminalPromptIOOptions {
  /** 输入流，默认 `process.stdin` */
  input?: NodeJS.ReadableStream;
  /** 输出流，默认 `process.stdout` */
  output?: NodeJS.WritableStream;
}

class MutedWritable extends Writable {
  muted = false;

  constructor(private readonly target: NodeJS.WritableStream) {
    super();
  }

  override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.muted) {
      callback();
      return;
    }
    if (typeof chunk === 'string') {
      this.target.write(chunk, encoding, callback);
    } else {
      this.target.write(chunk, callback);
    }
  }
}

/**
 * 基于 `node:readline` 创建终端交互封装，支持默认值、校验、单选、管道多行输入与无回显密钥输入。
 *
 * @param options 可选的输入与输出流覆盖
 * @returns 终端 `PromptIO` 实例
 */
export function createTerminalPromptIO(options: TerminalPromptIOOptions = {}): PromptIO {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const mutedOutput = new MutedWritable(output);
  const isTty =
    Boolean((input as { isTTY?: boolean }).isTTY) && Boolean((output as { isTTY?: boolean }).isTTY);

  const rl = createInterface({
    input,
    output: mutedOutput,
    terminal: isTty,
  });

  const pendingLines: string[] = [];
  const waiters: Array<{ resolve: (line: string) => void; reject: (error: Error) => void }> = [];
  let closed = false;

  rl.on('line', (line) => {
    const waiter = waiters.shift();
    if (waiter) {
      waiter.resolve(line);
    } else {
      pendingLines.push(line);
    }
  });

  rl.on('close', () => {
    closed = true;
    while (waiters.length > 0) {
      const waiter = waiters.shift()!;
      waiter.reject(new Error('输入流已结束，操作已取消'));
    }
  });

  const readLine = async (promptText: string, muted = false): Promise<string> => {
    output.write(promptText);
    if (pendingLines.length > 0) {
      if (muted && isTty) {
        output.write('\n');
      }
      return pendingLines.shift()!;
    }
    if (closed) {
      throw new Error('输入流已结束，操作已取消');
    }

    if (muted) {
      mutedOutput.muted = true;
    }
    try {
      return await new Promise<string>((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
    } finally {
      if (muted) {
        mutedOutput.muted = false;
        if (isTty) {
          output.write('\n');
        }
      }
    }
  };

  const print = (line = ''): void => {
    output.write(`${line}\n`);
  };

  const ask = async (question: string, askOptions: PromptAskOptions = {}): Promise<string> => {
    const suffix = askOptions.defaultValue !== undefined ? ` [${askOptions.defaultValue}]` : '';
    while (true) {
      const raw = await readLine(`${question}${suffix}: `);
      const trimmed = raw.trim();
      const value = trimmed === '' && askOptions.defaultValue !== undefined ? askOptions.defaultValue : trimmed;

      if (value === '' && !askOptions.allowEmpty) {
        print('输入不能为空，请重新输入。');
        continue;
      }

      if (askOptions.validate) {
        const error = askOptions.validate(value);
        if (error) {
          print(error);
          continue;
        }
      }

      return value;
    }
  };

  const askSecret = async (question: string, askOptions: PromptAskOptions = {}): Promise<string> => {
    while (true) {
      const raw = await readLine(`${question}: `, true);
      const value = raw.trim();
      if (value === '' && !askOptions.allowEmpty) {
        print('输入不能为空，请重新输入。');
        continue;
      }

      if (askOptions.validate) {
        const error = askOptions.validate(value);
        if (error) {
          print(error);
          continue;
        }
      }

      return value;
    }
  };

  const confirm = async (question: string, defaultValue = true): Promise<boolean> => {
    const hint = defaultValue ? 'Y/n' : 'y/N';
    while (true) {
      const raw = await readLine(`${question} [${hint}]: `);
      const normalized = raw.trim().toLowerCase();
      if (normalized === '') {
        return defaultValue;
      }
      if (normalized === 'y' || normalized === 'yes' || normalized === '是') {
        return true;
      }
      if (normalized === 'n' || normalized === 'no' || normalized === '否') {
        return false;
      }
      print('请输入 y 或 n。');
    }
  };

  const select = async <T>(
    question: string,
    choices: readonly PromptChoice<T>[],
    defaultValue?: T,
  ): Promise<T> => {
    if (choices.length === 0) {
      throw new Error('可选项列表不能为空');
    }

    print(question);
    let defaultIndex = 0;
    for (const [index, choice] of choices.entries()) {
      const isDefault = defaultValue !== undefined && Object.is(choice.value, defaultValue);
      if (isDefault) {
        defaultIndex = index;
      }
      const desc = choice.description ? ` - ${choice.description}` : '';
      const marker = isDefault ? '（默认）' : '';
      print(`  ${index + 1}) ${choice.label}${desc}${marker}`);
    }

    const defaultNumber = defaultValue !== undefined ? String(defaultIndex + 1) : undefined;
    while (true) {
      const answer = await ask('请输入选项编号', { defaultValue: defaultNumber });
      const parsed = Number(answer);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= choices.length) {
        return choices[parsed - 1]!.value;
      }
      print(`请输入 1 到 ${choices.length} 之间的整数。`);
    }
  };

  return {
    ask,
    askSecret,
    confirm,
    select,
    print,
    close: () => {
      rl.close();
    },
  };
}
