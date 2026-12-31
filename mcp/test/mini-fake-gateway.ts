import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';

/**
 * 供 `@qgc/mcp` 单元测试使用的最小假 QtGateway 服务，覆盖登录、状态、南向/北向/变量/模板 CRUD 与点位测试读写。
 */
export async function startMiniFakeGateway(
  read?: (url: URL) => unknown,
  write?: (url: URL, body: Record<string, unknown> | undefined) => unknown,
): Promise<{
  baseUrl: string;
  calls: Array<{ method: string; path: string; search: string; body?: unknown }>;
  close: () => Promise<void>;
}> {
  const calls: Array<{ method: string; path: string; search: string; body?: unknown }> = [];
  const validToken = 'mini-access-token';
  let nodeStopped = false;
  let appStopped = false;
  let deletedPoint = false;
  let lastWrittenValue: unknown = 235;

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://mini-gateway');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const rawText = Buffer.concat(chunks).toString('utf8').trim();
      const body = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : undefined;
      calls.push({ method, path, search: url.search, ...(body !== undefined ? { body } : {}) });

      const send = (status: number, data: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(data));
      };

      if (method === 'POST' && path === '/api/auth/login') {
        res.setHeader('set-cookie', 'qtgateway.refresh=mini-refresh; path=/api/auth; httponly');
        send(200, {
          data: {
            accessToken: validToken,
            accessTokenExpiresAtUtc: new Date(Date.now() + 3600_000).toISOString(),
          },
        });
        return;
      }

      if (req.headers.authorization !== `Bearer ${validToken}`) {
        send(401, { title: '未登录', status: 401, code: 'TOKEN_INVALID' });
        return;
      }

      const handle = method === 'GET' ? read : write;
      if (handle) {
        const data = handle(url, body);
        if (data instanceof Response) {
          send(data.status, await data.json());
          return;
        }
        if (data !== undefined) {
          send(200, { data });
          return;
        }
      }

      if (method === 'GET' && path === '/api/plugins/southbound') {
        send(200, { data: [
          { manifest: { pluginId: 'modbusTcp', capabilities: ['collection'] } },
          { manifest: { pluginId: 'mqttClient', capabilities: ['event-driven'] } },
          { manifest: { pluginId: 'httpClient', capabilities: ['node-batch', 'write-only-ack'] } },
        ] });
        return;
      }

      if (method === 'POST' && path === '/api/data-monitor/actions/collect-now') {
        send(200, { data: { requestedCount: 1 } });
        return;
      }

      if (method === 'POST' && path === '/api/points/10/actions/test-read') {
        send(200, { data: { pointId: 10, success: true } });
        return;
      }

      if (method === 'GET' && path === '/api/system/status') {
        send(200, {
          data: {
            cpuUsagePercent: 10,
            memoryUsedBytes: 100_000_000,
            memoryUsagePercent: 20,
            onlineCount: 1,
            pointCount: 1,
            version: 'v0.3.0',
            nodeId: 'gw-mini',
            installationId: '11111111-1111-4111-8111-111111111111',
          },
        });
        return;
      }

      if (method === 'GET' && path === '/api/southbound-nodes') {
        send(200, {
          data: {
            items: [{ id: 1, name: 'plc-1', version: 1, isEnabled: !nodeStopped }],
            total: 1,
            page: 1,
            pageSize: 50,
          },
        });
        return;
      }

      if (method === 'GET' && path === '/api/southbound-nodes/1') {
        send(200, { data: { id: 1, name: 'plc-1', version: 1, isEnabled: !nodeStopped } });
        return;
      }

      if (method === 'POST' && path === '/api/southbound-nodes/1/actions/start') {
        nodeStopped = false;
        send(200, { data: { id: 1, runtimeStatus: 'running', version: 2 } });
        return;
      }

      if (method === 'POST' && path === '/api/southbound-nodes/1/actions/stop') {
        nodeStopped = true;
        send(200, { data: { id: 1, runtimeStatus: 'stopped', version: 2 } });
        return;
      }

      if (method === 'POST' && path === '/api/southbound-nodes') {
        send(201, { data: { id: 2, name: body?.name ?? 'plc-2', version: 1 } });
        return;
      }

      if (method === 'GET' && path === '/api/points/10') {
        send(200, {
          data: {
            id: 10,
            name: '回风温度',
            dataType: 'int16',
            address: '1 / 40001 / 0',
            unit: '℃',
            version: 1,
          },
        });
        return;
      }

      if (method === 'DELETE' && path === '/api/southbound-nodes/1/devices/1/points/10') {
        deletedPoint = true;
        send(200, { data: null });
        return;
      }

      if (method === 'POST' && path === '/api/points/10/actions/test-write') {
        lastWrittenValue = body?.value;
        send(200, {
          data: {
            pointId: 10,
            success: true,
            requestedValue: String(body?.value),
            writtenRawValue: String(body?.value),
            unit: null,
            durationMilliseconds: 12,
            errorCode: null,
            error: null,
          },
        });
        return;
      }

      if (method === 'GET' && path === '/api/northbound-applications/1') {
        send(200, { data: { id: 1, name: 'mq', version: 1, isEnabled: !appStopped } });
        return;
      }

      if (method === 'POST' && path === '/api/northbound-applications/1/actions/stop') {
        appStopped = true;
        send(200, { data: { id: 1, connectionStatus: 'STOPPED', version: 2 } });
        return;
      }

      if (method === 'GET' && path === '/api/memory-variables/1') {
        send(200, { data: { id: 1, name: '平均温度', version: 1 } });
        return;
      }

      if (method === 'DELETE' && path === '/api/memory-variables/1') {
        send(200, { data: null });
        return;
      }

      if (method === 'GET' && path === '/api/mapping-templates/1') {
        send(200, { data: { id: 1, name: '风冷机组', version: 1 } });
        return;
      }

      if (method === 'GET' && path === '/api/test-state') {
        send(200, { data: { nodeStopped, appStopped, deletedPoint, lastWrittenValue, id: randomUUID() } });
        return;
      }

      send(404, { title: '不存在', status: 404, code: 'NOT_FOUND' });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}
