# QtGateway Claude Code 插件（`qtgateway-plugin`）

面向工业边缘网关 **QtGateway** 的独立 Claude Code 插件，整合了 `qtgateway-helper` 点表配置编排技能与零依赖单文件 `qtgateway-mcp` 服务（25 个网关诊断与配置工具，支持多网关与三级权限隔离）。

## 1. 一键安装到 Claude Code

### 方式一：终端命令行直接安装

```bash
claude plugin marketplace add pan11123/qtgateway-plugin
claude plugin install qtgateway@qtgateway-marketplace
```

### 方式二：Claude Code 会话内安装

```text
/plugin marketplace add pan11123/qtgateway-plugin
/plugin install qtgateway@qtgateway-marketplace
```

> 插件已内置零 `node_modules` 依赖的单文件产物 `mcp/bundle/cli.mjs`（仅需本机安装 Node.js 22+），安装后开箱即用。

## 2. 配置网关连接（交互式向导）

安装完成后，运行交互式配置向导录入一台或多台 QtGateway 网关凭据（写入本机 `~/.config/qtgateway-mcp/config.json`，权限 `0600`）：

```bash
# 如从缓存插件路径运行（或先从源码目录执行一次）
node ~/.claude/plugins/cache/qtgateway-marketplace/qtgateway/*/mcp/bundle/cli.mjs setup
```

或在克隆本仓库后直接执行：

```bash
node mcp/bundle/cli.mjs setup
# 常用辅助命令：
node mcp/bundle/cli.mjs status        # 查看当前生效配置与来源（凭据自动脱敏）
node mcp/bundle/cli.mjs test          # 测试已配置网关连通性
```

如需在容器中无交互使用，也可直接通过环境变量覆盖（优先级：`环境变量` > `--config` / `QTGATEWAY_CONFIG` > `本地配置文件`）：

- **单网关**：`QTGATEWAY_URL`、`QTGATEWAY_USERNAME`、`QTGATEWAY_PASSWORD`（可选 `QTGATEWAY_NAME`）
- **多网关**：`QTGATEWAY_TARGETS='[{"id":"gw-a","name":"1号站网关","url":"https://gw-a.example.com","username":"center","password":"***"}]'`
- **stdio 权限档位**：`QTGATEWAY_SCOPE=readOnly|configure|full`（默认 `full`）

## 3. 在 QtGatewayCenter 中挂载使用（可选）

如果希望集中管理平台 `QtGatewayCenter` 的内置 AI 助手也具备点表编排与网关配置能力，将本仓库克隆到部署机器并通过环境变量挂载即可：

```bash
AI_PLUGIN_DIR=/path/to/qtgateway-plugin
```

## 4. 为云平台 AI 提供远程 MCP（Streamable HTTP 模式）

支持启动无状态 Streamable HTTP MCP 服务（`POST /mcp`，`GET /health`），通过 Bearer Token 区分 `readOnly` / `configure` / `full` 三档权限：

```bash
node mcp/bundle/cli.mjs setup   # 按提示开启 HTTP 服务并生成分档 Bearer Token
node mcp/bundle/cli.mjs --http
```

## 5. 目录结构与开发构建

```text
qtgateway-plugin/
├─ .claude-plugin/
│  ├─ marketplace.json        插件市场清单（qtgateway-marketplace）
│  └─ plugin.json             插件元数据（qtgateway）
├─ .mcp.json                  MCP 入口（node ${CLAUDE_PLUGIN_ROOT}/mcp/bundle/cli.mjs）
├─ skills/qtgateway-helper/   点表梳理、物模型与配置编排技能（含参考文档与导入模板）
├─ mcp/
│  ├─ bundle/cli.mjs          零依赖单文件产物
│  └─ src/                    qtgateway-mcp 源码
├─ LICENSE
└─ README.md
```

修改 `mcp/src/` 源码后重新构建单文件产物并更新插件版本：

```bash
pnpm --dir mcp install
pnpm --dir mcp build
pnpm --dir mcp test
```
