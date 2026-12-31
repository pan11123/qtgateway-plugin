/**
 * 访问网关 HTTP 接口的客户端，是中心请求网关的唯一出口。
 *
 * 网关的认证面向浏览器设计：访问令牌只有 15 分钟且只放在 Authorization 头里，刷新令牌放在 HttpOnly Cookie 中，
 * 每次使用都会轮换，旧令牌被重放会撤销整个会话。因此这里做三件事：
 *   - 没有会话时用账号密码登录，访问令牌临近到期时主动续期
 *   - 同一网关的登录与续期同一时刻只有一个在途请求，并发调用共享它的结果
 *   - 数据请求返回 401 时恢复会话（先续期，续期也被拒绝就重新登录）并重试一次
 *
 * 网关没有配置 CORS，所有对网关的请求都必须从服务端发出，浏览器不能直连。
 */

import { z } from 'zod';

/** 随系统状态接口返回的单个网卡流量摘要 */
export const GatewayNetworkInterfaceSummarySchema = z.object({
  interfaceName: z.string(),
  isUp: z.boolean(),
  isDefaultRoute: z.boolean(),
  todayRxBytes: z.number().nonnegative(),
  todayTxBytes: z.number().nonnegative(),
  monthRxBytes: z.number().nonnegative(),
  monthTxBytes: z.number().nonnegative(),
});
export type GatewayNetworkInterfaceSummary = z.infer<typeof GatewayNetworkInterfaceSummarySchema>;

/** 随系统状态接口返回的网络流量摘要 */
export const GatewayNetworkTrafficSummarySchema = z.object({
  sampledAtUtc: z.iso.datetime(),
  defaultInterfaceName: z.string().nullable(),
  interfaces: z.array(GatewayNetworkInterfaceSummarySchema),
});
export type GatewayNetworkTrafficSummary = z.infer<typeof GatewayNetworkTrafficSummarySchema>;

/** 访问令牌到期前多久开始续期 */
const RENEW_BEFORE_MS = 30_000;
/** 网关没有给出可解析的到期时间时，按这个时长估计访问令牌的寿命 */
const FALLBACK_TOKEN_LIFETIME_MS = 60_000;
const CLIENT_NAME = 'qtgateway-center';
/** 网关下发刷新令牌的 Cookie 名 */
const REFRESH_COOKIE_NAME = 'qtgateway.refresh';

/** 网关客户端的构造选项 */
export interface GatewayClientOptions {
  /** 网关根地址，不以斜杠结尾 */
  baseUrl: string;
  /** 网关上的普通账号 */
  username: string;
  /** 账号密码 */
  password: string;
  /** 时钟，返回当前时刻的毫秒数；测试用它把时间拨快 */
  now?: () => number;
  /** 普通请求的超时毫秒数，默认 5000 */
  requestTimeoutMs?: number;
  /** 上传升级包的超时毫秒数，默认 900000 */
  uploadTimeoutMs?: number;
}

/** 网关返回的失败，携带 HTTP 状态与 Problem Details 中的字段 */
export class GatewayError extends Error {
  constructor(
    /** HTTP 状态码；没有收到 HTTP 响应（超时、连不上）时为 `null` */
    readonly status: number | null,
    /** 稳定业务码；网关没有给出或没有收到响应时为 `null` */
    readonly code: string | null,
    /** 失败标题 */
    readonly title: string,
    /** 失败说明 */
    readonly detail: string | null,
    /** 网关的请求链路标识，排查网关日志时使用 */
    readonly traceId: string | null,
  ) {
    super(detail === null ? title : `${title}${code === null ? '' : `（${code}）`}：${detail}`);
    this.name = 'GatewayError';
  }
}

/** `GET /api/system/status` 返回的网关状态 */
export interface GatewaySystemStatus {
  cpuUsagePercent: number;
  memoryUsedBytes: number;
  memoryUsagePercent: number;
  onlineCount: number;
  pointCount: number;
  /** 应用版本，形如 `v0.2.9` */
  version: string;
  /** 节点标识，只用于展示 */
  nodeId: string;
  /** 安装标识；不提供系统升级接口的旧版本网关没有这个字段 */
  installationId: string | null;
  /** 搭便车返回的网络流量摘要；旧版本网关缺失该字段 */
  networkTraffic?: GatewayNetworkTrafficSummary;
}

/** `GET /api/system/upgrade/status` 返回的升级状态，字段与网关一致 */
export interface GatewayUpgradeStatus {
  state: 'idle' | 'running' | 'succeeded' | 'failed' | 'interrupted';
  jobId: string | null;
  fromVersion: string | null;
  targetVersion: string | null;
  step: string | null;
  message: string | null;
  startedAtUtc: string | null;
  finishedAtUtc: string | null;
  logTail: string[];
}

/** 支持的网关 HTTP 方法 */
type GatewayMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

interface RequestOptions {
  body?: RequestInit['body'];
  jsonBody?: unknown;
  timeoutMs?: number;
}

/** 查询参数，键与值按网关接口的参数名原样传递 */
export type GatewayQuery = Record<string, string | number | number[] | boolean | boolean[] | undefined | null>;

/** 客户端持有的网关会话 */
interface GatewaySession {
  accessToken: string;
  /** 访问令牌的到期时刻（毫秒时间戳） */
  accessTokenExpiresAt: number;
  /** 登录或续期时网关下发的刷新令牌 Cookie，形如 `qtgateway.refresh=…` */
  refreshCookie: string | null;
}

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof GatewayError && error.status === 401;
}

/**
 * 解析网关给出的时间。ASP.NET Core 把时间序列化为 7 位小数加偏移的写法，
 * 这里把小数截到 3 位再交给 `Date.parse`，不依赖运行时对超出规范的写法的容忍
 */
function parseTimestamp(value: unknown, now: () => number): number {
  if (typeof value === 'string') {
    const parsed = Date.parse(value.replace(/(\.\d{3})\d+/, '$1'));
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return now() + FALLBACK_TOKEN_LIFETIME_MS;
}

export class GatewayClient {
  private readonly baseUrl: string;
  private readonly username: string;
  private readonly password: string;
  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private readonly uploadTimeoutMs: number;
  private session: GatewaySession | null = null;
  private readonly missingRoutes = new Set<string>();
  /** 在途的登录或续期；并发调用共享它，刷新令牌因此不会被同时使用两次 */
  private pending: Promise<void> | null = null;

  constructor(options: GatewayClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.username = options.username;
    this.password = options.password;
    this.now = options.now ?? (() => Date.now());
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5000;
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? 900_000;
  }

  /** 健康检查，不需要登录；只关心状态字段，网关的服务名与时间不向外透传 */
  async health(): Promise<{ status: string }> {
    const response = await this.send('GET', '/api/health', { method: 'GET', headers: {} }, this.requestTimeoutMs);
    const data = await readData(response);
    const status = (data as Partial<Record<string, unknown>>).status;
    if (typeof status !== 'string') {
      throw new GatewayError(response.status, 'INVALID_RESPONSE', '网关响应与约定不符', '健康检查结果中没有状态字段', null);
    }
    return { status };
  }

  /** 系统状态：版本、节点标识、安装标识、资源占用与可选网络流量摘要 */
  async systemStatus(): Promise<GatewaySystemStatus> {
    const raw = (await this.request('GET', '/api/system/status')) as Partial<
      Omit<GatewaySystemStatus, 'networkTraffic'> & { networkTraffic?: unknown }
    >;
    const parsedTraffic = GatewayNetworkTrafficSummarySchema.safeParse(raw.networkTraffic);
    const { networkTraffic: _ignored, ...rest } = raw;
    return {
      ...EMPTY_STATUS,
      ...rest,
      installationId: raw.installationId ?? null,
      ...(parsedTraffic.success ? { networkTraffic: parsedTraffic.data } : {}),
    };
  }

  /** 硬件信息 */
  hardware(): Promise<unknown> {
    return this.request('GET', '/api/system/hardware');
  }

  /** 按需查询网关网络流量明细与趋势 */
  networkTraffic(query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', '/api/system/network-traffic', query);
  }

  /** 南向节点列表 */
  southboundNodes(query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', '/api/southbound-nodes', query);
  }

  /** 北向应用列表 */
  northboundApplications(query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', '/api/northbound-applications', query);
  }

  /** 最新监控值 */
  latestValues(query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', '/api/data-monitor/latest', query);
  }

  /** 采集历史的分组选项：当前与已删除的逻辑设备 */
  historyGroups(query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', '/api/history/groups', query);
  }

  /** 采集历史 */
  history(query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', '/api/history', query);
  }

  /** 旧网关没有统计路由时返回 undefined，按客户端和路由分别记住缺失的能力。 */
  async statistics(resource: 'history' | 'diagnostic-logs', query: GatewayQuery): Promise<unknown> {
    return this.optionalRoute(resource, () => this.request('GET', `/api/${resource}/statistics`, query));
  }

  // 仅路由缺失允许降级。权限、业务 404、设备故障及超时都不能触发第二次现场操作。
  private async optionalRoute(key: string, call: () => Promise<unknown>): Promise<unknown> {
    if (this.missingRoutes.has(key)) return undefined;
    try {
      return await call();
    } catch (error) {
      if (error instanceof GatewayError && (error.status === 404 || error.status === 405) &&
          (error.code === null || error.code === 'NOT_FOUND')) {
        this.missingRoutes.add(key);
        return undefined;
      }
      throw error;
    }
  }

  /** 南向插件目录 */
  southboundPlugins(): Promise<unknown> {
    return this.request('GET', '/api/plugins/southbound');
  }

  /** 北向插件目录 */
  northboundPlugins(): Promise<unknown> {
    return this.request('GET', '/api/plugins/northbound');
  }

  /** 立即采集最新值（范围只能通过查询串传递，严禁携带请求体） */
  collectNow(query: GatewayQuery = {}): Promise<unknown> {
    return this.request('POST', '/api/data-monitor/actions/collect-now', query, {
      timeoutMs: query.waitForCompletion ? Number(query.timeoutMilliseconds ?? 10000) + 3000 : undefined,
    });
  }

  /** 内存变量最新值 */
  memoryVariableLatest(query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', '/api/data-monitor/memory-variables', query);
  }

  /** 分页查询后台运行日志 */
  backendLogs(query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', '/api/backend-logs', query);
  }

  /** 查询后台运行日志七天统计 */
  backendLogStatistics(query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', '/api/backend-logs/statistics', query);
  }

  /** 分页查询命令记录 */
  commandLogs(query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', '/api/command-logs', query);
  }

  /** 分页查询通信诊断日志 */
  diagnosticLogs(query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', '/api/diagnostic-logs', query);
  }

  /** 分页查询对象日志 */
  objectLogs(query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', '/api/object-logs', query);
  }

  /** 分页查询网关操作日志 */
  operationLogs(query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', '/api/operation-logs', query);
  }

  /** 读取南向节点详情 */
  getSouthboundNode(nodeId: number): Promise<unknown> {
    return this.request('GET', `/api/southbound-nodes/${nodeId}`);
  }

  /** 创建南向节点 */
  createSouthboundNode(body: unknown): Promise<unknown> {
    return this.request('POST', '/api/southbound-nodes', {}, { jsonBody: body });
  }

  /** 更新南向节点 */
  updateSouthboundNode(nodeId: number, body: unknown): Promise<unknown> {
    return this.request('PATCH', `/api/southbound-nodes/${nodeId}`, {}, { jsonBody: body });
  }

  /** 删除南向节点（`version` 通过查询串传递） */
  deleteSouthboundNode(nodeId: number, version: number): Promise<unknown> {
    return this.request('DELETE', `/api/southbound-nodes/${nodeId}`, { version });
  }

  /** 分析南向节点删除影响 */
  southboundNodeDeletionImpact(nodeId: number): Promise<unknown> {
    return this.request('GET', `/api/southbound-nodes/${nodeId}/deletion-impact`);
  }

  /** 启动南向节点 */
  startSouthboundNode(nodeId: number, version: number): Promise<unknown> {
    return this.request('POST', `/api/southbound-nodes/${nodeId}/actions/start`, {}, { jsonBody: { version } });
  }

  /** 停止南向节点 */
  stopSouthboundNode(nodeId: number, version: number): Promise<unknown> {
    return this.request('POST', `/api/southbound-nodes/${nodeId}/actions/stop`, {}, { jsonBody: { version } });
  }

  /** 读取南向节点运行状态 */
  southboundNodeRuntimeStatus(nodeId: number): Promise<unknown> {
    return this.request('GET', `/api/southbound-nodes/${nodeId}/runtime-status`);
  }

  /** 整节点改周期，节点版本和设备总数共同约束已确认的范围。 */
  setNodeInterval(nodeId: number, version: number, expectedDeviceCount: number, collectionIntervalMilliseconds: number) {
    return this.request('POST', '/api/southbound-nodes/actions/batch', {}, { jsonBody: {
      action: 'SET_COLLECTION_INTERVAL', nodeIds: [nodeId], versions: { [nodeId]: version },
      expectedDeviceCount, collectionIntervalMilliseconds,
    } });
  }

  /** 复用测速模块的单事务写入接口，不启动测速。 */
  setDeviceIntervals(southboundNodeId: number, logicalDeviceIds: number[], deviceVersions: Record<number, number>,
    collectionIntervalMilliseconds: number) {
    return this.request('POST', '/api/debug-tools/collection-benchmark/apply-interval', {}, {
      jsonBody: { southboundNodeId, logicalDeviceIds, deviceVersions, collectionIntervalMilliseconds },
    });
  }

  /** 限定为启用动作，停用和删除仍走各自的单项授权流程。 */
  batchEnable(kind: 'node' | 'device' | 'point' | 'application', ids: number[], versions: Record<number, number>) {
    const [resource, key] = ({
      node: ['southbound-nodes', 'nodeIds'],
      device: ['logical-devices', 'deviceIds'],
      point: ['points', 'pointIds'],
      application: ['northbound-applications', 'applicationIds'],
    } as const)[kind];
    return this.request('POST', `/api/${resource}/actions/batch`, {}, {
      jsonBody: { action: kind === 'point' ? 'ENABLE' : 'START', [key]: ids, versions },
    });
  }

  /** 测试南向节点候选连接 */
  testSouthboundNodeConnection(body: unknown, timeoutMs?: number): Promise<unknown> {
    return this.request('POST', '/api/southbound-nodes/actions/test-connection', {}, { jsonBody: body, timeoutMs });
  }

  /** 查询逻辑设备列表 */
  logicalDevices(nodeId: number, query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', `/api/southbound-nodes/${nodeId}/devices`, query);
  }

  /** 读取逻辑设备详情 */
  getLogicalDevice(nodeId: number, deviceId: number): Promise<unknown> {
    return this.request('GET', `/api/southbound-nodes/${nodeId}/devices/${deviceId}`);
  }

  /** 创建逻辑设备 */
  createLogicalDevice(nodeId: number, body: unknown): Promise<unknown> {
    return this.request('POST', `/api/southbound-nodes/${nodeId}/devices`, {}, { jsonBody: body });
  }

  /** 更新逻辑设备 */
  updateLogicalDevice(nodeId: number, deviceId: number, body: unknown): Promise<unknown> {
    return this.request('PATCH', `/api/southbound-nodes/${nodeId}/devices/${deviceId}`, {}, { jsonBody: body });
  }

  /** 删除逻辑设备（`version` 通过查询串传递） */
  deleteLogicalDevice(nodeId: number, deviceId: number, version: number): Promise<unknown> {
    return this.request('DELETE', `/api/southbound-nodes/${nodeId}/devices/${deviceId}`, { version });
  }

  /** 查询逻辑设备删除影响 */
  logicalDeviceDeletionImpact(nodeId: number, deviceId: number): Promise<unknown> {
    return this.request('GET', `/api/southbound-nodes/${nodeId}/devices/${deviceId}/deletion-impact`);
  }

  /** 启用逻辑设备 */
  startLogicalDevice(nodeId: number, deviceId: number, version: number): Promise<unknown> {
    return this.request(
      'POST',
      `/api/southbound-nodes/${nodeId}/devices/${deviceId}/actions/start`,
      {},
      { jsonBody: { version } },
    );
  }

  /** 停用逻辑设备 */
  stopLogicalDevice(nodeId: number, deviceId: number, version: number): Promise<unknown> {
    return this.request(
      'POST',
      `/api/southbound-nodes/${nodeId}/devices/${deviceId}/actions/stop`,
      {},
      { jsonBody: { version } },
    );
  }

  /** 查询逻辑设备下的点位 */
  points(nodeId: number, deviceId: number, query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', `/api/southbound-nodes/${nodeId}/devices/${deviceId}/points`, query);
  }

  /** 读取点位详情 */
  getPoint(pointId: number): Promise<unknown> {
    return this.request('GET', `/api/points/${pointId}`);
  }

  /** 创建单个点位 */
  createPoint(nodeId: number, deviceId: number, body: unknown): Promise<unknown> {
    return this.request('POST', `/api/southbound-nodes/${nodeId}/devices/${deviceId}/points`, {}, { jsonBody: body });
  }

  /** 批量创建点位（单次 1–1000 个） */
  batchCreatePoints(nodeId: number, deviceId: number, points: unknown[]): Promise<unknown> {
    return this.request(
      'POST',
      `/api/southbound-nodes/${nodeId}/devices/${deviceId}/points/batch`,
      {},
      { jsonBody: { points } },
    );
  }

  /** 更新点位 */
  updatePoint(nodeId: number, deviceId: number, pointId: number, body: unknown): Promise<unknown> {
    return this.request(
      'PATCH',
      `/api/southbound-nodes/${nodeId}/devices/${deviceId}/points/${pointId}`,
      {},
      { jsonBody: body },
    );
  }

  /** 删除点位（`version` 通过查询串传递） */
  deletePoint(nodeId: number, deviceId: number, pointId: number, version: number): Promise<unknown> {
    return this.request('DELETE', `/api/southbound-nodes/${nodeId}/devices/${deviceId}/points/${pointId}`, { version });
  }

  /** 检查点位表达式 */
  checkPointExpression(body: unknown): Promise<unknown> {
    return this.request('POST', '/api/points/actions/expression-check', {}, { jsonBody: body });
  }

  /** 反推写入表达式 */
  invertPointExpression(body: unknown): Promise<unknown> {
    return this.request('POST', '/api/points/actions/expression-invert', {}, { jsonBody: body });
  }

  /** 使用网关保存的配置探测，旧版路由缺失时由调用方读取配置再测试。 */
  testSavedConnection(kind: 'southboundNode' | 'northboundEndpoint', id: number): Promise<unknown> {
    const path = kind === 'southboundNode'
      ? `/api/southbound-nodes/${id}/actions/test-saved-connection`
      : `/api/northbound-applications/${id}/actions/test-saved-endpoint`;
    return this.optionalRoute(kind, () => this.request('POST', path, {}, { timeoutMs: 33000 }));
  }

  /** 返回逐点结果。仅旧版网关缺少路由时返回 undefined。 */
  testReadPoints(pointIds: number[]): Promise<unknown> {
    return this.optionalRoute('testReadPoints', () =>
      this.request('POST', '/api/points/actions/test-read', {}, { jsonBody: { pointIds }, timeoutMs: 33000 }));
  }

  /** 测试读取单个点位 */
  testReadPoint(pointId: number): Promise<unknown> {
    return this.request('POST', `/api/points/${pointId}/actions/test-read`, {}, { timeoutMs: 33000 });
  }

  /** 测试写入单个点位 */
  testWritePoint(pointId: number, body: { value: unknown; confirmed: true; version: number }): Promise<unknown> {
    return this.request('POST', `/api/points/${pointId}/actions/test-write`, {}, { jsonBody: body });
  }

  /** 读取北向应用详情 */
  getNorthboundApplication(applicationId: number): Promise<unknown> {
    return this.request('GET', `/api/northbound-applications/${applicationId}`);
  }

  /** 创建北向应用 */
  createNorthboundApplication(body: unknown): Promise<unknown> {
    return this.request('POST', '/api/northbound-applications', {}, { jsonBody: body });
  }

  /** 更新北向应用 */
  updateNorthboundApplication(applicationId: number, body: unknown): Promise<unknown> {
    return this.request('PATCH', `/api/northbound-applications/${applicationId}`, {}, { jsonBody: body });
  }

  /** 删除北向应用（`version` 通过查询串传递） */
  deleteNorthboundApplication(applicationId: number, version: number): Promise<unknown> {
    return this.request('DELETE', `/api/northbound-applications/${applicationId}`, { version });
  }

  /** 分析北向应用删除影响 */
  northboundApplicationDeletionImpact(applicationId: number): Promise<unknown> {
    return this.request('GET', `/api/northbound-applications/${applicationId}/deletion-impact`);
  }

  /** 启动北向应用 */
  startNorthboundApplication(applicationId: number, version: number): Promise<unknown> {
    return this.request(
      'POST',
      `/api/northbound-applications/${applicationId}/actions/start`,
      {},
      { jsonBody: { version } },
    );
  }

  /** 停止北向应用 */
  stopNorthboundApplication(applicationId: number, version: number): Promise<unknown> {
    return this.request(
      'POST',
      `/api/northbound-applications/${applicationId}/actions/stop`,
      {},
      { jsonBody: { version } },
    );
  }

  /** 测试未保存的北向端点配置 */
  testUnsavedNorthboundEndpoint(body: unknown, timeoutMs = 13000): Promise<unknown> {
    return this.request('POST', '/api/northbound-applications/actions/test-endpoint', {}, { jsonBody: body, timeoutMs });
  }

  /** 测试已保存北向应用的端点配置 */
  testNorthboundEndpoint(applicationId: number, body: unknown, timeoutMs = 13000): Promise<unknown> {
    return this.request(
      'POST',
      `/api/northbound-applications/${applicationId}/actions/test-endpoint`,
      {},
      { jsonBody: body, timeoutMs },
    );
  }

  /** 查询全部可订阅逻辑设备选项 */
  subscriptionLogicalDevices(): Promise<unknown> {
    return this.request('GET', '/api/northbound-applications/subscription-logical-devices');
  }

  /** 查询北向应用的逻辑设备订阅列表 */
  northboundSubscriptions(applicationId: number, query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', `/api/northbound-applications/${applicationId}/subscriptions`, query);
  }

  /** 读取单条逻辑设备订阅 */
  getNorthboundSubscription(applicationId: number, subscriptionId: number): Promise<unknown> {
    return this.request('GET', `/api/northbound-applications/${applicationId}/subscriptions/${subscriptionId}`);
  }

  /** 创建逻辑设备订阅 */
  createNorthboundSubscription(applicationId: number, body: unknown): Promise<unknown> {
    return this.request(
      'POST',
      `/api/northbound-applications/${applicationId}/subscriptions`,
      {},
      { jsonBody: body },
    );
  }

  /** 按节点批量订阅逻辑设备 */
  subscribeNorthboundNode(applicationId: number, body: unknown): Promise<unknown> {
    return this.request(
      'POST',
      `/api/northbound-applications/${applicationId}/actions/subscribe-node`,
      {},
      { jsonBody: body },
    );
  }

  /** 更新逻辑设备订阅 */
  updateNorthboundSubscription(applicationId: number, subscriptionId: number, body: unknown): Promise<unknown> {
    return this.request(
      'PATCH',
      `/api/northbound-applications/${applicationId}/subscriptions/${subscriptionId}`,
      {},
      { jsonBody: body },
    );
  }

  /** 删除逻辑设备订阅（`version` 通过查询串传递） */
  deleteNorthboundSubscription(applicationId: number, subscriptionId: number, version: number): Promise<unknown> {
    return this.request(
      'DELETE',
      `/api/northbound-applications/${applicationId}/subscriptions/${subscriptionId}`,
      { version },
    );
  }

  /** 查询内存变量列表 */
  memoryVariables(query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', '/api/memory-variables', query);
  }

  /** 读取内存变量详情 */
  getMemoryVariable(id: number): Promise<unknown> {
    return this.request('GET', `/api/memory-variables/${id}`);
  }

  /** 创建内存变量 */
  createMemoryVariable(body: unknown): Promise<unknown> {
    return this.request('POST', '/api/memory-variables', {}, { jsonBody: body });
  }

  /** 更新内存变量（`version` 必须放在查询串，body 为全量替换配置） */
  updateMemoryVariable(id: number, version: number, body: unknown): Promise<unknown> {
    return this.request('PATCH', `/api/memory-variables/${id}`, { version }, { jsonBody: body });
  }

  /** 删除内存变量（`version` 通过查询串传递） */
  deleteMemoryVariable(id: number, version: number): Promise<unknown> {
    return this.request('DELETE', `/api/memory-variables/${id}`, { version });
  }

  /** 检查内存变量计算表达式 */
  checkMemoryVariableExpression(body: unknown): Promise<unknown> {
    return this.request('POST', '/api/memory-variables/expression-check', {}, { jsonBody: body });
  }

  /** 查询字段映射模板列表 */
  mappingTemplates(query: GatewayQuery = {}): Promise<unknown> {
    return this.request('GET', '/api/mapping-templates', query);
  }

  /** 读取字段映射模板详情 */
  getMappingTemplate(templateId: number): Promise<unknown> {
    return this.request('GET', `/api/mapping-templates/${templateId}`);
  }

  /** 原子创建字段映射模板聚合（模板、字段与值映射） */
  createMappingTemplateDefinition(body: unknown): Promise<unknown> {
    return this.request('POST', '/api/mapping-templates/definition', {}, { jsonBody: body });
  }

  /** 只更新模板基本信息与报文，保留原字段和值映射。 */
  updateMappingTemplate(templateId: number, body: unknown): Promise<unknown> {
    return this.request('PATCH', `/api/mapping-templates/${templateId}`, {}, { jsonBody: body });
  }

  /** 只替换目标字段的值映射，网关在事务内校验模板、字段与原有值映射版本。 */
  replaceMappingFieldValues(templateId: number, fieldId: number, body: unknown): Promise<unknown> {
    return this.request('PUT', `/api/mapping-templates/${templateId}/fields/${fieldId}/values`, {}, { jsonBody: body });
  }

  /** 原子更新字段映射模板聚合（模板、字段与值映射） */
  updateMappingTemplateDefinition(templateId: number, body: unknown): Promise<unknown> {
    return this.request('PUT', `/api/mapping-templates/${templateId}/definition`, {}, { jsonBody: body });
  }

  /** 删除字段映射模板（`version` 通过查询串传递） */
  deleteMappingTemplate(templateId: number, version: number): Promise<unknown> {
    return this.request('DELETE', `/api/mapping-templates/${templateId}`, { version });
  }

  /** 系统升级状态 */
  upgradeStatus(): Promise<GatewayUpgradeStatus> {
    return this.request('GET', '/api/system/upgrade/status') as Promise<GatewayUpgradeStatus>;
  }

  /**
   * 应用升级包：以 `multipart/form-data` 上传，文件字段名为 `bundle`
   *
   * @param bundle 升级包内容
   * @param fileName 上传的文件名
   * @returns 网关受理升级包后给出的任务号。受理成功不代表升级完成，结果以升级状态为准
   * @throws GatewayError 网关拒绝、链路失败，或受理结果里没有任务号时抛出
   */
  async applyUpgrade(bundle: Blob, fileName: string): Promise<{ jobId: string }> {
    const form = new FormData();
    form.append('bundle', bundle, fileName);
    const result = (await this.request(
      'POST',
      '/api/system/upgrade/actions/apply',
      {},
      { body: form, timeoutMs: this.uploadTimeoutMs },
    )) as Partial<{ jobId: unknown }>;
    // 任务号是中心认出「网关上报的是这一次升级」的唯一凭据，没有它就无法跟进结果
    if (typeof result.jobId !== 'string' || result.jobId === '') {
      throw new GatewayError(200, 'INVALID_RESPONSE', '网关响应与约定不符', '应用升级包的结果中没有任务号', null);
    }
    return { jobId: result.jobId };
  }

  /** 丢弃会话，下次请求重新登录 */
  close(): void {
    this.session = null;
  }

  private request(
    method: GatewayMethod,
    path: string,
    query: GatewayQuery = {},
    options: RequestOptions = {},
  ): Promise<unknown> {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (Array.isArray(value)) {
        for (const id of value) search.append(key, String(id));
      } else if (value !== undefined && value !== null) {
        search.set(key, String(value));
      }
    }
    const target = search.size === 0 ? path : `${path}?${search.toString()}`;
    return this.requestAuthorized(method, target, options);
  }

  /** 带访问令牌的请求；返回 401 说明会话已失效，恢复会话后重试一次 */
  private async requestAuthorized(
    method: GatewayMethod,
    path: string,
    options: RequestOptions,
  ): Promise<unknown> {
    await this.ensureSession();
    try {
      return await this.sendAndRead(method, path, options);
    } catch (error) {
      if (!isUnauthorized(error)) {
        throw error;
      }
      await this.runExclusively(() => this.recoverSession());
      return await this.sendAndRead(method, path, options);
    }
  }

  /** 保证手里有可用的访问令牌：没有会话就建立，临近到期就续期 */
  private ensureSession(): Promise<void> {
    const remaining = this.session ? this.session.accessTokenExpiresAt - this.now() : 0;
    if (remaining > RENEW_BEFORE_MS) {
      return Promise.resolve();
    }
    return this.runExclusively(() => this.renewOrLogin());
  }

  /** 会话在令牌到期之前失效：先尝试续期，续期也被拒绝说明会话已被撤销，只能重新登录 */
  private async recoverSession(): Promise<void> {
    if (this.session?.refreshCookie) {
      try {
        await this.refresh();
        return;
      } catch (error) {
        if (!isUnauthorized(error)) {
          throw error;
        }
      }
    }
    this.session = null;
    await this.login();
  }

  private async renewOrLogin(): Promise<void> {
    if (this.session?.refreshCookie) {
      try {
        await this.refresh();
        return;
      } catch (error) {
        if (!isUnauthorized(error)) {
          throw error;
        }
        // 刷新令牌已随会话的绝对有效期一起失效，用账号密码重新登录
        this.session = null;
      }
    }
    await this.login();
  }

  /**
   * 同一时刻只允许一个登录或续期在途：后到的调用等待它的结果，不再发起第二个。
   * 失败的结果同样共享给所有等待者
   */
  private async runExclusively(action: () => Promise<void>): Promise<void> {
    this.pending ??= action().finally(() => {
      this.pending = null;
    });
    await this.pending;
  }

  private async login(): Promise<void> {
    const response = await this.send(
      'POST',
      '/api/auth/login',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: this.username, password: this.password, clientName: CLIENT_NAME }),
      },
      this.requestTimeoutMs,
    );
    const data = (await readData(response)) as Partial<Record<string, unknown>>;
    if (typeof data.accessToken !== 'string') {
      throw new GatewayError(response.status, 'INVALID_RESPONSE', '网关响应与约定不符', '登录结果中没有访问令牌', null);
    }
    this.session = {
      accessToken: data.accessToken,
      accessTokenExpiresAt: parseTimestamp(data.accessTokenExpiresAtUtc, this.now),
      refreshCookie: readRefreshCookie(response),
    };
  }

  private async refresh(): Promise<void> {
    const cookie = this.session?.refreshCookie;
    if (!cookie) {
      throw new GatewayError(401, 'REFRESH_TOKEN_MISSING', '没有可用的刷新令牌', null, null);
    }
    const response = await this.send(
      'POST',
      '/api/auth/refresh',
      { method: 'POST', headers: { cookie } },
      this.requestTimeoutMs,
    );
    const data = (await readData(response)) as Partial<Record<string, unknown>>;
    if (typeof data.accessToken !== 'string') {
      throw new GatewayError(response.status, 'INVALID_RESPONSE', '网关响应与约定不符', '续期结果中没有访问令牌', null);
    }
    this.session = {
      accessToken: data.accessToken,
      accessTokenExpiresAt: parseTimestamp(data.accessTokenExpiresAtUtc, this.now),
      // 刷新令牌每次使用都会轮换，必须换成这次下发的新的
      refreshCookie: readRefreshCookie(response) ?? cookie,
    };
  }

  private async sendAndRead(
    method: GatewayMethod,
    path: string,
    options: RequestOptions,
  ): Promise<unknown> {
    const token = this.session?.accessToken;
    if (!token) {
      // 建立会话的步骤成功返回后会话一定存在；走到这里说明状态被并发地丢弃了，按未登录处理
      throw new GatewayError(401, 'SESSION_MISSING', '没有可用的访问令牌', null, null);
    }
    const hasJsonBody = options.jsonBody !== undefined;
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (hasJsonBody) {
      headers['content-type'] = 'application/json';
    }
    const body = hasJsonBody ? JSON.stringify(options.jsonBody) : options.body;
    const response = await this.send(method, path, {
      method,
      headers,
      body,
    }, options.timeoutMs ?? this.requestTimeoutMs);
    return await readData(response);
  }

  /** 发出请求并等待响应头；超时与连不上分别报告，不产生负向缓存，网关恢复后同一个客户端可以继续使用 */
  private async send(
    method: GatewayMethod,
    path: string,
    init: { method: GatewayMethod; headers: Record<string, string>; body?: RequestInit['body'] },
    timeoutMs: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(`${this.baseUrl}${path}`, { ...init, method, signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new GatewayError(null, 'TIMEOUT', '网关响应超时', null, null);
      }
      throw new GatewayError(null, 'UNREACHABLE', '无法连接网关', error instanceof Error ? error.message : null, null);
    } finally {
      clearTimeout(timer);
    }
  }
}

const EMPTY_STATUS: GatewaySystemStatus = {
  cpuUsagePercent: 0,
  memoryUsedBytes: 0,
  memoryUsagePercent: 0,
  onlineCount: 0,
  pointCount: 0,
  version: '',
  nodeId: '',
  installationId: null,
};

/** 从响应的 Set-Cookie 中取出刷新令牌，只保留“名字=值”，不保留属性 */
function readRefreshCookie(response: Response): string | null {
  const cookies = response.headers.getSetCookie();
  const refresh = cookies.find((cookie) => cookie.startsWith(`${REFRESH_COOKIE_NAME}=`));
  if (!refresh) {
    return null;
  }
  // 网关允许按实例改刷新 Cookie 的名字；登出时网关会下发一个清空的同名 Cookie，值为空表示没有刷新令牌
  const value = refresh.slice(0, refresh.indexOf(';') === -1 ? undefined : refresh.indexOf(';'));
  return value.includes('=') && !value.endsWith('=') ? value : null;
}

/** 读取响应体：成功时取出 data 字段，失败时转换成 GatewayError */
async function readData(response: Response): Promise<unknown> {
  const text = await response.text();
  let json: unknown = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  if (!response.ok) {
    // 网关的失败响应是 Problem Details；反向代理的错误页等不是 JSON 的响应也要能报告状态码
    // 部分网关只给出业务码。丢失它会将业务 404 误判为缺少接口，再次发起现场探测。
    const problem = isJsonObject(json) ? json : {};
    throw new GatewayError(
      response.status,
      typeof problem.code === 'string' ? problem.code : null,
      typeof problem.title === 'string' ? problem.title : response.statusText || `HTTP ${response.status}`,
      typeof problem.detail === 'string' ? problem.detail : null,
      typeof problem.traceId === 'string' ? problem.traceId : null,
    );
  }
  if (response.status === 204 && text.length === 0) {
    return null;
  }
  if (!isJsonObject(json) || !('data' in json)) {
    throw new GatewayError(response.status, 'INVALID_RESPONSE', '网关响应与约定不符', null, null);
  }
  return json.data;
}
