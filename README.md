# QtGateway 插件与独立 MCP 服务

QtGateway 插件提供 [点位配置助手](skills/qtgateway-helper/SKILL.md) 和可独立运行的 `qtgateway-mcp`。助手用于整理点表、生成导入文件和核对迁移结果。MCP 可连接多台网关，支持 stdio 和 Streamable HTTP。运行环境需要 Node.js 22 或更高版本。

**0.3.0** 提供 36 个工具。只读档位 `readOnly` 可用 17 个工具，配置维护档位 `configure` 可用 31 个，完全控制档位 `full` 可用全部 36 个。网关账号仍须具备相应权限。独立 stdio 服务默认使用 `full`。日常巡检建议指定 `QTGATEWAY_SCOPE=readOnly`。

- [设备巡检](#5-设备采集巡检)按插件调度方式区分设备轮询、节点轮询和事件驱动。
- [配置核查与迁移](#7-配置核查与迁移)支持查看设备配置、反查依赖、检查枚举和预览变更清单。迁移时可参考[控制验收与恢复步骤](skills/qtgateway-helper/references/迁移与控制验收.md)。
- [命令与历史核查](#8-命令与历史核查)分别列出厂家应答、MQTT 回复及后续采样，并可按时差与容差对比多设备读数。

**升级提示**

替换单字段值映射需要网关支持 `ReplaceMappingFieldValues` 并完成配置库 V045 迁移。核实变量是否在命令后重新计算需要网关历史接口返回 `variableComputedAtUtc`。旧网关缺少计算时间时，变量反馈显示为未知。

## 1. 在 Claude Code 中使用

### 安装插件

```bash
# 终端一行安装
claude plugin marketplace add pan11123/qtgateway-plugin
claude plugin install qtgateway@qtgateway-marketplace
```

或在 Claude Code 会话内执行 `/plugin marketplace add pan11123/qtgateway-plugin` 与 `/plugin install qtgateway@qtgateway-marketplace`。

### 配置方式（二选一）

- 单网关可在安装时填写配置，也可在会话内执行 `/plugin configure`。密码字段标记为 `sensitive: true`。
- 多网关使用 `qtgateway-mcp setup` 配置。环境变量的优先级最高。

## 2. 在其他 AI 客户端中使用（Cursor / Cline / Windsurf / Claude Desktop / Codex CLI）

在终端完成配置后，多个客户端可共用同一份配置文件。下面的命令指定 0.3.0 版本。

```bash
# 全局安装
npm install --global "github:pan11123/qtgateway-plugin#v0.3.0"
qtgateway-mcp setup

# 临时运行
npx "github:pan11123/qtgateway-plugin#v0.3.0" setup
```

也可从 [GitHub Releases](https://github.com/pan11123/qtgateway-plugin/releases/tag/v0.3.0) 下载 `qtgateway-plugin-0.3.0.tgz`，然后运行 `npm install --global ./qtgateway-plugin-0.3.0.tgz`。仅使用 MCP 时，可直接用 Node.js 运行发布页的单文件 `qtgateway-mcp-0.3.0.mjs`。

按安装方式选择客户端的 MCP 配置。

- 已全局安装
  ```json
  {
    "mcpServers": {
      "qtgateway": {
        "command": "qtgateway-mcp"
      }
    }
  }
  ```
- 使用 npx 临时运行
  ```json
  {
    "mcpServers": {
      "qtgateway": {
        "command": "npx",
        "args": ["-y", "github:pan11123/qtgateway-plugin#v0.3.0"]
      }
    }
  }
  ```

### 常用命令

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

## 5. 设备采集巡检

使用 `gateway_list_targets` 确认目标后，按需调用以下只读工具。两项分析在 MCP 进程内使用现有网关查询接口，单次分析最多并行读取四个对象。现场网关的登录账号仍须具备对应的查询权限。

| 工具 | 默认窗口 | 用途 |
|---|---|---|
| `gateway_analyze_collection` | 最近 1 小时 | 检查节点连接、当前点位质量、未采集与过期、设备运行累计、历史批次、错误点次和采集间隔 |
| `gateway_analyze_logs` | 最近 24 小时 | 关联南向节点及逻辑设备通信诊断与后台采集故障事件，统计错误码、重试、跳读、恢复与未恢复设备 |

两个工具均接受 `target`、`nodeId`、`logicalDeviceIds`、`detail`。省略节点和设备时按当前网关配置查询，指定设备须属于所选范围。窗口可选 `range`（`1h`、`24h`、`7d`），也可同时提供 `from`、`to`（含两端，最多 30 天）。无时区的时间按北京时间解释，返回时间按北京时间显示。

按节点查询最近一小时的异常设备可向 `gateway_analyze_collection` 传入以下参数。

```json
{ "target": "示例网关", "nodeId": 1, "range": "1h", "detail": "exceptions" }
```

### 返回范围

- 分析工具自动读取所有相关页，默认 `summary` 返回统计，`exceptions` 附异常设备，`detail` 附全部设备的统计。查询失败、分页缺失、游标循环、损坏日志或扫描中断时返回错误，需重新核实。
- `gateway_query_*` 的列表查询默认 `detail` 返回完整请求页，`summary` 汇总本页，`exceptions` 只保留本页异常。后两种返回 `scope=page`、`inspected`、`exceptionCount` 及原分页信息。翻页以原始总数或 `nextCursor` 为准，异常列表为空也可能有后续页。单条查询仍返回完整对象。原始诊断页需检查 `scanLimitReached`、`skippedInvalidLines`。
- 节点、设备停用或无启用的可读点位时单列。轮询点位超过两个当前周期未更新计为过期，过期与质量分别统计。采集分析读取 `QuerySouthboundPlugins` 判断调度方式。优先使用设备的 `effectiveCollectionIntervalMilliseconds`，仅在旧接口缺少此字段时读取所属层配置。轮询周期无效时 `intervalStatisticsComplete=false`，`intervalIssues` 列出设备与原因。事件驱动和周期异常的设备仅统计实际批次，单台的预期、缺口和间隔判定均为 `null`。
- `runtimeStatistics` 统计当前启用且有可读点位的设备自本次进程启用以来的累计。成功率分母为成功加失败，综合采集率再计入漏采。无分母时返回 `null`。采集异常列表包含当前异常、运行累计失败或漏采、历史失败或周期缺口，当前健康状态看 `current` 和设备的 `status`。
- `history` 统计窗口内实际保存的批次，含人工采集与写后回采。按设备分别计算窗口时长除以当前周期的整数部分，再汇总为 `estimatedExpected`。逐台正缺口之和为 `estimatedShortfall`，其他设备多出的批次不能抵消。相邻批次间隔达到两周期的设备计入 `gapDevices`。配置变化及停机均可影响估算，实际漏采以运行计数为准。
- 日志只反映已记录且保留的事件。按设备关联 `collection.failure` 与 `collection.recovered`，窗口内最后一条为失败时计入 `unresolvedDevices`。持续失败可能合并记录，日志错误码按故障事件计，实际失败批次和点次查历史。Modbus 块读告警后，同一链路有重试成功记录且未见最终失败、逐点失败或跳读，才计入 `recoveredByRetry`。

### 主动通信

采集分析按设备批量查询历史统计，日志分析按节点和设备查询通信诊断统计。每批最多 100 个对象，按 ID 校验完整性。仅当路由缺失（404 或 405，且无业务码或为 `NOT_FOUND`）时，回退到分页明细。当前客户端按网关和接口记住缺少的路由，后续巡检仍读取最新明细。旧网关在线升级后，重连 MCP 可重新探测。权限、网络、服务和数据不完整错误直接报告。通过 V040 升级的现有明细授权自动包含对应统计操作，后续新增授权需包含统计操作。

`gateway_query_monitor_values` 只查最新值。原 `action=collectNow` 调用迁移至 `gateway_collect_now`，指定 `nodeId`、`logicalDeviceId` 或单独传 `all=true`。立即采集和 `gateway_test_connection`（含点位试读）都要求 `configure` 或 `full`。日常巡检使用 `readOnly` 即可。

### 诊断与主动试读

| 目标 | 工具 | 参数示例 |
| --- | --- | --- |
| 同时核对采集与通信 | `gateway_analyze_collection` | `{"nodeId":1,"range":"1h","includeLogs":true,"detail":"exceptions"}` |
| 触发并等待本次采样 | `gateway_collect_now` | `{"logicalDeviceId":1,"waitForCompletion":true,"timeoutMilliseconds":10000}` |
| 试读多个点位 | `gateway_test_connection` | `{"probeTarget":"pointTestRead","pointIds":[1,2,3]}` |
| 测试已保存的南向节点 | `gateway_test_connection` | `{"probeTarget":"southboundNode","nodeId":1}` |
| 测试已保存的北向应用 | `gateway_test_connection` | `{"probeTarget":"northboundEndpoint","applicationId":1}` |
| 查看插件简表 | `gateway_get_runtime_overview` | `{"resource":"southboundPlugins","detail":"summary"}` |

- 联合巡检共用时间窗口、节点和设备清单，通信分析在 `logs` 中。插件查询支持用 `pluginId` 选取单个插件，省略 `detail` 可查看完整配置定义。
- 立即采集默认异步受理。等待模式允许 1–30000 毫秒，默认 10000。检查 `data.status` 和 `data.items`，区分本次完成 `completed`、失败 `failed` 和等待超时 `timeout`。超时后任务仍可完成，历史与日志异步写入。旧网关仅能确认受理时返回 `accepted` 和 `completionVerified=false`，不会重复触发。查询历史可以核对后续批次，但无法凭时间确定由哪次请求触发。
- 主动试读使用 `pointId` 或 1–100 个不重复的 `pointIds`，按输入顺序返回结果。新网关附设备和节点启用状态及最近采样时间。试读不会刷新周期采集结果。Modbus TCP 的 `stage=tcp` 仅说明 TCP 可达，验证寄存器需试读。MQTT 探测会实际连接，请避免与在线客户端共用 `clientId`。测试候选配置仍可传 `pluginConfiguration`。
- 探测或采集失败时即使 HTTP 为 200，工具也会标记 `isError` 并保留分项结果。表达式校验看 `valid` 和分项原因，校验不通过与工具执行错误分别处理。
- 旧网关缺少批量试读路由时，MCP 按顺序逐点调用并返回 `mode=individual`。缺少按 ID 探测路由时，先查询配置再调用候选测试，需有配置查询权限。每个缺失路由首次增加一次探测请求，后续复用判断。权限、超时和业务失败直接报告。新后端升级需执行 V041 权限迁移。

`gateway_query_logs` 的 `query` 时间按北京时间或带时区的 ISO 输入。支持 `from/to`、`fromUtc/toUtc`、`since/until`、`startTime/endTime` 和 `startTimeUtc/endTimeUtc`。同一端点的别名值冲突、参数未知或不适用于该日志时会在发出请求前报错。通信诊断和对象日志使用 `kind`、`targetId` 和 `limit`，后台日志、命令和操作记录使用 `page/pageSize`。后台统计只接受 `utcOffsetMinutes`，默认 480。

`gateway_query_monitor_values` 的 `latestMemoryVariables` 支持 `quality=GOOD|BAD|UNKNOWN`。新后端先过滤再分页。旧网关未确认筛选条件时，MCP 读取并核对全部匹配范围的分页后再筛选，数据量较大时会产生额外请求。

## 6. 批量配置

写入需要 `configure` 或 `full` 档位和相应网关权限。用 `gateway_list_targets` 确认网关，多网关时在每次调用中传入同一个 `target`。

### 设置采集周期

先按 `QuerySouthboundPlugins` 返回的能力确认配置位置。修改周期还需南向节点查询权限。新建和修改通过 `gateway_save_southbound_node`、`gateway_save_logical_device` 提交配置周期 `collectionIntervalMilliseconds`，生效周期只读。

| 插件能力 | 节点周期 | 设备周期 | 可修改范围 |
|---|---|---|---|
| 设备轮询，如 Modbus | 空 | 新建必填 | 整节点或指定设备 |
| `node-batch`，如 HTTP Client | 新建必填，更新省略时保留并回查 | 空，继承节点周期 | 仅整节点 |
| `event-driven`，如设备侧 MQTT | 空 | 空 | 不提供改周期操作 |

1. 调用 `gateway_query_southbound`，传入 `{"resource":"nodes","detail":"compact"}`。核对节点类型、`id`、`version` 和包含停用设备的 `logicalDeviceCount`。如只改部分设备，改用 `{"resource":"devices","nodeId":3,"detail":"compact","pageSize":200}` 获取设备 ID 和版本。
2. 在同一轮询节点下调用一次 `gateway_set_collection_interval`，周期范围为 1000 至 86400000 毫秒。以下两种范围互斥。
3. 重新查询设备列表，按 ID 核对周期、启用状态和新版本。实际采集间隔和异常可再用 `gateway_analyze_collection` 与 `gateway_analyze_logs` 检查。

**整节点**包含停用设备。确认全部设备都在修改范围内后，将节点版本和设备总数原样传回。网关校验这两项，整批成功或失败。返回的 `successCount` 统计节点数，`expectedDeviceCount` 表示确认的设备数。

```json
{"nodeId":3,"allDevices":true,"nodeVersion":7,"expectedDeviceCount":36,"collectionIntervalMilliseconds":15000}
```

**选中设备**仅适用于设备级轮询，更新清单中列出的 1 至 1000 台设备。每个 ID 必须唯一并带有版本，归属或版本冲突会回滚整批。此方式调用测速模块的应用周期接口，不启动测速。

```json
{"nodeId":3,"devices":[{"id":12,"version":4},{"id":19,"version":7}],"collectionIntervalMilliseconds":15000}
```

| 操作 | 网关操作授权 | 功能权限 |
|---|---|---|
| 整节点改周期 | `BatchSouthboundNodeAction` | `southbound.query`、`southbound.update` |
| 选中设备改周期 | `ApplyCollectionBenchmarkInterval` | `debug.benchmark.operate`、`southbound.update` |
| 启用节点、设备、点位 | 对应的 `BatchSouthboundNodeAction`、`BatchLogicalDeviceAction` 或 `BatchPointAction` | `southbound.query`、`southbound.update` |
| 启用北向应用 | `BatchNorthboundApplicationAction` | `northbound.query`、`northbound.update` |
| 整节点订阅 | `SubscribeNorthboundNodeDevices` | `northbound.create` |

### 批量启用与订阅

- `gateway_batch_enable` 一次启用 1 至 1000 个同类对象。传入 `{"objectType":"device","items":[{"id":12,"version":4},{"id":19,"version":7}]}`。类型可选 `node`、`device`、`point` 或 `application`。
- `gateway_save_northbound_subscription` 传入 `{"mode":"subscribeNode","applicationId":1,"southboundNodeId":3,"mappingTemplateId":2}`，将该节点的设备订阅至同一北向应用。新建订阅启用，已有订阅跳过。检查 `createdCount`、`skippedCount`、`failedCount` 和逐项的 `missingFieldNames`。
- 启用和订阅逐项执行。部分失败时 MCP 返回 `ok=false` 和逐项结果，已成功的操作仍然有效。遇到响应不完整、超时或版本冲突时先回读配置。旧网关缺少批量接口或权限不足时，工具会报告错误，不会扩大范围或自动改为逐台写入。

### 精简查询与保留原配置

南向、北向、内存变量和字段映射模板列表支持 `detail=compact`。结果保留本页 ID、名称、版本、启用状态和各类对象的关键配置，按原分页元数据继续翻页。单条详情仍返回完整内容。

修改单个对象时，若省略可选配置，MCP 读取一次当前详情，核对传入版本并补齐省略的字段。详情不完整时停止写入。显式传入的 `false`、`0` 和允许的 `null` 均生效。传入 `pluginConfiguration`、`controlTargets` 或 `fields` 会整体替换对应内容，空数组表示清空。未传 `fields` 的模板更新使用 `UpdateMappingTemplate`，保留已有字段和值映射。

## 7. 配置核查与迁移

先用 `gateway_list_targets` 核对目标。下列 ID 和名称为示例。多网关时每次传同一个 `target`。读操作可用 `readOnly`，账号还需具备相应网关查询权限。配置核查组合读取南向节点、设备、点位、插件、变量、北向应用、订阅和模板，跨页或跨对象读取期间如遇配置变动应重新核实。

### 查找订阅和控制路径

`gateway_query_northbound` 查询订阅时由网关先筛选再分页，筛选字段有 `southboundNodeName`、`logicalDeviceName`、`deviceName`、`mappingTemplateName` 和 `isEnabled`。启用状态可传布尔值或布尔数组。`keyword` 仅用于应用列表。

```json
{"resource":"subscriptions","applicationId":1,"mappingTemplateName":"智能空调（HTTP）","detail":"compact","page":1,"pageSize":2}
```

| 工具 | 示例参数 | 阅读结果 |
|---|---|---|
| `gateway_get_device_profile` | `{"logicalDeviceId":10,"includeLatest":true}` | 从 `subscriptions[].fields` 按 `sourceType` 和 `sourceId` 找点位或变量，再用 `statePointId` 和 `commandPointId` 查 `items`。可选最新值来自缓存 |
| `gateway_analyze_dependencies` | `{"nodeId":2,"pointIds":[42,43]}` | 可按节点、`logicalDeviceIds` 或点位限定来源。反查全网关变量与订阅，`uses` 分开列出表达式引用链、状态点、命令点和直接订阅。仅有历史用途或未发现配置引用的点仍需核实现网用途 |
| `gateway_validate_configuration` | `{"logicalDeviceIds":[10],"enumOptions":[{"templateId":7,"field":"remote","values":["远程","就地"]}],"optionalFields":[{"logicalDeviceId":10,"templateId":7,"field":"valve","reason":"该机型未装阀门"}]}` | 分别核对 `error`、`review` 和 `info`。提供物模型枚举才能确定缺项。仅将已说明的设备选配缺失列为信息，其他配置问题照常检查 |

### 按清单修改

`gateway_batch_update_configuration` 要求 `configure` 或 `full` 及各项对应的查询、修改权限。以下示例预览补充单个字段的完整有序枚举，同时迁移一条订阅，保留原启停状态。

```json
{
  "mode": "preview",
  "items": [
    {
      "kind": "fieldValues", "id": 8, "version": 2, "templateId": 7, "templateVersion": 3,
      "valueMappings": [
        {"northboundValue": "远程", "southboundValue": "远程"},
        {"northboundValue": "就地", "southboundValue": "就地"}
      ]
    },
    {"kind": "subscription", "applicationId": 4, "id": 13, "version": 3, "patch": {"logicalDeviceId": 10}}
  ]
}
```

- `items` 传 1 至 1000 项，每项均传对象 `id`、`version`，同一对象只列一次。`point` 另传 `nodeId`、`logicalDeviceId`，`variable` 另传 `logicalDeviceId`，`subscription` 另传 `applicationId`。这三类用 `patch` 指定修改项，显式提供的插件配置或控制目标数组整体替换。
- `fieldValues` 使用字段 ID 和字段版本，另传模板 ID 和模板版本。先核对 `affectedSubscriptionIds`。每次清单每个模板限一个字段，`[]` 清空该字段映射。需网关支持 `ReplaceMappingFieldValues` 且具有 `northbound.update` 和对应操作授权。配置库 V045 沿用原有整模板更新操作授权。旧网关缺少该接口时停止，保留其他字段。
- 停用节点、设备、应用分别用 `stopNode`、`stopDevice`、`stopApplication`。设备另传 `nodeId`。这些操作及 `patch.isEnabled=false` 提交前均需明确授权和 `full` 档位。
- 默认只预览。核对网关、差异和影响范围后用相同目标、原始 `items`、返回的 `previewId` 和 `mode=apply` 提交。预览在同一 MCP 进程有效 10 分钟，最多保留最近 32 份，提交后失效。
- 按清单顺序逐项提交和审计。首个失败后停止，已成功的修改保留。检查 `succeeded`、`failed`、`unexecuted` 和订阅缺失字段。超时或回查失败时先查实际配置，剩余修改重新预览。

## 8. 命令与历史核查

`gateway_trace_command` 按应用和逻辑设备限定记录，默认用平台编号查询 `correlationId`。传 `idType=gateway` 时改用网关命令编号。需要命令记录、节点诊断、配置和采集历史的查询权限。

```json
{"applicationId":4,"logicalDeviceId":10,"commandId":"cmd-7","followUpSeconds":300}
```

`fields` 按当前订阅和模板推算目标，仅展示能关联的非敏感字段。厂家接受需要与内部命令编号、节点和命令点一致的 HTTP 业务应答证据。`mqttReply` 代表回复发布结果，`replySuccess` 表示回执中的成功标记。两者均不能证明现场动作。后续采样默认查完成后 300 秒，未完成时从请求开始，状态点原值与变量计算值单列。缺少证据时保留 `unknown`。工具不重放命令。

`gateway_compare_history` 在同一窗口对比多组来源，单次最多 30 天。按时间升序，每个样本和容许时差内最早可配的对侧样本匹配一次。数值用绝对容差，布尔值和字符串按 JSON 类型和值比较。

```json
{
  "from": "2026-12-30 10:00:00", "to": "2026-12-30 11:00:00",
  "maxTimeDifferenceSeconds": 5, "tolerance": 0.5,
  "pairs": [{
    "oldSource": {"logicalDeviceId": 20, "pointName": "温度设定"},
    "newSource": {"logicalDeviceId": 10, "sourceType": "memoryVariable", "pointName": "设定值"}
  }]
}
```

`oldSamples` 和 `newSamples` 统计有效样本。分别核对无效批次、未配对数、配对数和 `anomalyPeriods`。`agreementRate` 为一致数占有效配对的百分比，零配对时为 `null`。没有数值配对时 `maxDeviation` 为 `null`。点位优先使用 `collectedAtUtc`，旧接口使用秒级 `collectedAt`。变量只覆盖批次中可见的对齐结果，按 `variableComputedAtUtc` 识别实际计算时刻。旧网关缺少该字段时，变量计入无效批次，命令后的变量反馈标记未知。

## 9. 目录结构与开发构建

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

修改 `mcp/src/` 后完成类型检查和测试，再构建单文件入口。

```bash
pnpm --dir mcp install --frozen-lockfile
pnpm --dir mcp typecheck
pnpm --dir mcp test
pnpm --dir mcp build
```
