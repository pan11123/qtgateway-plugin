import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(scriptDir, '..');
const entryPoint = resolve(pkgRoot, 'src', 'cli.ts');
const outfile = resolve(pkgRoot, 'bundle', 'cli.mjs');

const result = await esbuild.build({
  entryPoints: [entryPoint],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  minify: false,
  sourcemap: false,
  write: false,
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);",
  },
});

const built = result.outputFiles[0];
if (!built) {
  throw new Error('esbuild 未生成任何输出文件');
}

// 确保单文件顶部保留唯一一行 shebang，使全局 link 或直接执行时正常生效
const rawCode = built.text;
const withoutShebang = rawCode.replace(/^#!\/usr\/bin\/env node\r?\n/, '');
const finalCode = `#!/usr/bin/env node\n${withoutShebang}`;

await mkdir(dirname(outfile), { recursive: true });
await writeFile(outfile, finalCode, 'utf8');
await chmod(outfile, 0o755);
console.log(`已生成单文件构建产物：${outfile} (${Math.ceil(finalCode.length / 1024)} KB)`);
