import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const project = new URL('../../../.claude/skills/qtgateway-helper/', import.meta.url);
const bundled = new URL('../../skills/qtgateway-helper/', import.meta.url);

// 独立插件仓库只包含发布副本，主仓库构建时逐文件核对规则、示例和工作簿。
it.skipIf(!existsSync(project))('发布副本包含项目助手完整规则和插件操作说明，示例、工作表及列定义一致', () => {
  const read = (root: URL) => readFileSync(new URL('SKILL.md', root), 'utf8');
  const [shared, extra] = read(bundled).split('## 配合 QtGateway MCP 工具使用');
  expect(shared?.trim()).toEqual(read(project).trim());
  expect(extra).toContain('gateway_get_runtime_overview');
  for (const sub of ['assets/', 'references/']) {
    const files = (root: URL) => readdirSync(new URL(sub, root)).sort();
    expect(files(bundled)).toEqual(files(project));
    for (const name of files(project)) {
      expect(readFileSync(new URL(sub + name, bundled)).equals(readFileSync(new URL(sub + name, project))), name).toBe(true);
    }
  }
});
