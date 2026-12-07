# QtGateway Claude Code 插件与跨客户端独立 MCP（`qtgateway-plugin`）

面向工业边缘网关 **QtGateway** 的独立插件与 MCP 工具包，整合了 `qtgateway-helper` 点表配置编排技能与零依赖单文件 `qtgateway-mcp` 服务（25 个网关诊断与配置工具，支持多网关、三级权限与 Streamable HTTP）。

## 1. 在 Claude Code 中使用

### 安装插件

```bash
# 终端一行安装
claude plugin marketplace add pan11123/qtgateway-plugin
claude plugin install qtgateway@qtgateway-marketplace
```

或在 Claude Code 会话内执行 `/plugin marketplace add pan11123/qtgateway-plugin` 与 `/plugin install qtgateway@qtgateway-marketplace`。

### 配置方式（二选一）

- **单网关零命令配置**：安装时按提示填写，或随时在会话内执行 `/plugin configure`，密码会直接存入系统密钥链（`sensitive: true`），不进入对话与大模型。
- **多网关交互向导**：使用下方短命令运行 `qtgateway-mcp setup` 配置多台网关（两种配置来源自动兼容，显式环境变量优先级最高）。

## 2. 在其他 AI 客户端中使用（Cursor / Cline / Windsurf / Claude Desktop / Codex CLI）

不依赖 Claude Code 插件体系，只需在终端配置一次，所有客户端共用 `~/.config/qtgateway-mcp/config.json`：

```bash
# 方式 A：安装全局短命令（推荐，装一次以后永远最短）
npm i -g github:pan11123/qtgateway-plugin
qtgateway-mcp setup

# 方式 B：免全局安装，直接运行
npx github:pan11123/qtgateway-plugin setup
```

在客户端的 MCP 配置中添加：

- 已全局安装时：
  ```json
  {
    "mcpServers": {
      "qtgateway": {
        "command": "qtgateway-mcp"
      }
    }
  }
  ```
- 免全局安装时：
  ```json
  {
    "mcpServers": {
      "qtgateway": {
        "command": "npx",
        "args": ["-y", "github:pan11123/qtgateway-plugin"]
      }
    }
  }
  ```

常用命令：

```bash
qtgateway-mcp status             # 查看当前生效配置与来源（凭据自动脱敏）
qtgateway-mcp test [target]      # 测试全部或指定网关连通性
qtgateway-mcp --http             # 启动无状态 Streamable HTTP 服务（POST /mcp）
```

## 3. 在 QtGatewayCenter 中挂载使用（可选）

将本仓库放在中心部署机上并配置环境变量，即可让 `QtGatewayCenter` 内置 AI 助手获得点表编排与网关控制能力：

```bash
AI_PLUGIN_DIR=/path/to/qtgateway-plugin
```

## 4. 环境变量覆盖优先级（容器 / CI 场景）

从高到低：`QTGATEWAY_TARGETS` > 单网关 `QTGATEWAY_URL`/`QTGATEWAY_USERNAME`/`QTGATEWAY_PASSWORD` > Claude Code `userConfig`（`CLAUDE_PLUGIN_OPTION_GATEWAY_*`）> `~/.config/qtgateway-mcp/config.json`。

## 5. 目录结构与开发构建

```text
qtgateway-plugin/
├─ .claude-plugin/
│  ├─ marketplace.json        插件市场清单（qtgateway-marketplace）
│  └─ plugin.json             插件元数据与 userConfig（qtgateway）
├─ .mcp.json                  MCP 入口（node ${CLAUDE_PLUGIN_ROOT}/mcp/bundle/cli.mjs）
├─ package.json               根 CLI 入口（bin: qtgateway-mcp）
├─ skills/qtgateway-helper/   点表梳理、物模型与配置编排技能
├─ mcp/
│  ├─ bundle/cli.mjs          零依赖单文件产物
│  └─ src/                    qtgateway-mcp 源码
├─ LICENSE
└─ README.md
```

修改 `mcp/src/` 源码后重新构建：

```bash
pnpm --dir mcp install
pnpm --dir mcp build
pnpm --dir mcp test
```
