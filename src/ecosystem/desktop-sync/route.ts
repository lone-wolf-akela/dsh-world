// World Console HTTP route for the read-only desktop sync server (protocol v1).
// Prefix: `${worldPrefix}/desktop-sync`
//   GET  /status (or /)  -> current status, active clients, sanitized event logs
//   POST /simulate       -> { role: 'user' | 'edea', text: string } -> push simulated message to WS clients
//   POST /clear-logs     -> clear in-memory sanitized event logs

import type { IncomingMessage, ServerResponse } from 'node:http';
import { jsonObject, knownHost, readBody, sendJson, type JsonResult } from 'dsh-world-core/internal/http';
import type {
  DesktopSyncActivity,
  DesktopSyncLogEntry,
  DesktopSyncSimulateResult,
  DesktopSyncSimulateStateResult,
  DesktopSyncStatus,
} from './index.ts';
import { isDesktopSyncActivity } from './protocol.ts';

export const WRITE_HEADER = 'x-dsh-world';
const MAX_BODY_BYTES = 32 * 1024;
const ok = (body: unknown = { ok: true }): JsonResult => ({ status: 200, body });
const bad = (error: string): JsonResult => ({ status: 400, body: { error } });

export interface DesktopSyncConsoleView {
  enabled: boolean;
  running: boolean;
  status: DesktopSyncStatus | null;
  startError: string | null;
  logs: DesktopSyncLogEntry[];
}

function allowed(req: IncomingMessage, allowedHosts: readonly string[]): boolean {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  return knownHost(req.headers.host, allowedHosts);
}

export function desktopSyncRoute(
  worldPrefix: string,
  allowedHosts: readonly string[] = [],
  deps: {
    view: () => DesktopSyncConsoleView;
    simulate: (role: 'user' | 'edea', text: string) => DesktopSyncSimulateResult;
    simulateActivity: (activity: DesktopSyncActivity) => DesktopSyncSimulateStateResult;
    clearLogs: () => void;
  },
) {
  const prefix = `${worldPrefix}/desktop-sync`;
  return {
    kind: 'prefix' as const,
    path: prefix,
    handler: async (req: IncomingMessage, res: ServerResponse) => {
      if (!allowed(req, allowedHosts)) {
        sendJson(res, { status: 403, body: { error: 'forbidden' } });
        return;
      }
      const url = new URL(req.url ?? prefix, 'http://localhost');
      const path = url.pathname.slice(prefix.length) || '/';
      try {
        if (req.method === 'GET' && (path === '/' || path === '/status')) {
          sendJson(res, ok(deps.view()));
          return;
        }
        if (req.method !== 'POST') {
          sendJson(res, { status: 405, body: { error: 'method not allowed' }, headers: { allow: 'GET, POST' } });
          return;
        }
        if (String(req.headers[WRITE_HEADER] ?? '') === '') {
          sendJson(res, bad(`写操作必须带 ${WRITE_HEADER} 请求头`));
          return;
        }
        if (path === '/clear-logs') {
          deps.clearLogs();
          sendJson(res, ok());
          return;
        }
        if (path === '/simulate-activity') {
          let body: Record<string, unknown> | undefined;
          try {
            body = jsonObject(await readBody(req, MAX_BODY_BYTES));
          } catch (error) {
            sendJson(res, bad(error instanceof Error ? error.message : String(error)));
            return;
          }
          const activity = body?.activity;
          if (!isDesktopSyncActivity(activity)) {
            sendJson(res, bad("activity 必须是 'idle'、'thinking'、'working'、'listening' 或 'autonomous'"));
            return;
          }
          try {
            const result = deps.simulateActivity(activity);
            sendJson(res, ok({ ok: true, ...result }));
          } catch (error) {
            sendJson(res, bad(error instanceof Error ? error.message : String(error)));
          }
          return;
        }
        if (path === '/simulate') {
          let body: Record<string, unknown> | undefined;
          try {
            body = jsonObject(await readBody(req, MAX_BODY_BYTES));
          } catch (error) {
            sendJson(res, bad(error instanceof Error ? error.message : String(error)));
            return;
          }
          const role = body?.role;
          const text = body?.text;
          if (role !== 'user' && role !== 'edea') {
            sendJson(res, bad("role 必须是 'user' 或 'edea'"));
            return;
          }
          if (typeof text !== 'string' || !text.trim()) {
            sendJson(res, bad('text 必须是非空字符串'));
            return;
          }
          try {
            const result = deps.simulate(role, text);
            sendJson(res, ok({ ok: true, ...result }));
          } catch (error) {
            sendJson(res, bad(error instanceof Error ? error.message : String(error)));
          }
          return;
        }
        sendJson(res, { status: 404, body: { error: 'not found' } });
      } catch (error) {
        sendJson(res, { status: 500, body: { error: error instanceof Error ? error.message : String(error) } });
      }
    },
  };
}
