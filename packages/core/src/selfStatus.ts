import type { Context } from '@deepseek-ai/cordis';
import type { LlmConfigurableProvider } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';

export type ChannelState = 'connected' | 'offline' | 'unconfigured';

export interface ChannelStatusEntry {
  id: string;
  label: string;
  state: ChannelState;
  detail?: string;
}

export interface ModelRouteStatus {
  role: 'chat' | 'sidecar';
  provider: string;
  model: string;
  source?: string;
  reasoningEffort?: string;
  reasoningDefault?: boolean;
  /** When sidecar explicitly follows the chat model. */
  followsChat?: boolean;
  /** For VA-CfC sidecar: whether VA-CfC is enabled in settings. */
  enabled?: boolean;
  /** Optional breakdown for sidecar reasoning (observe / reflect / proactive). */
  sidecarReasoning?: { observe?: string; reflect?: string; proactive?: string };
}

export interface ProviderProbeResult {
  provider: string;
  url?: string;
  ok: boolean;
  status?: number;
  latencyMs?: number;
  hasKey: boolean;
  detail: string;
}

export interface SelfStatusReport {
  channels: readonly ChannelStatusEntry[];
  chat: ModelRouteStatus | null;
  sidecar: ModelRouteStatus | null;
  providers: readonly ProviderProbeResult[];
}

export interface ProbeTarget {
  provider: string;
  url: string;
  headers: Record<string, string>;
  hasKey: boolean;
  keyValue?: string;
}

export const SELF_STATUS_TOOL_NAME = 'self_status';
export const STATUS_COMMAND = '/status';
const DEFAULT_PROBE_TIMEOUT_MS = 6_000;

export function isStatusCommand(text: string): boolean {
  return text.trim() === STATUS_COMMAND;
}

export function channelStateLabel(state: ChannelState): string {
  if (state === 'connected') return '已连上';
  if (state === 'offline') return '掉线';
  return '未配置';
}

function firstEnvValue(names: readonly string[] | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (!names) return undefined;
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

function joinModelsUrl(baseUrl: string, suffix = '/models'): string {
  const cleaned = baseUrl.trim().replace(/\/+$/, '');
  if (/\/models$/i.test(cleaned)) return cleaned;
  return `${cleaned}${suffix}`;
}

function normalizeGoogleModelsUrl(baseUrl: string): string {
  const cleaned = baseUrl.trim().replace(/\/+$/, '');
  if (/\/models$/i.test(cleaned)) return cleaned;
  if (/\/v1beta$/i.test(cleaned)) return `${cleaned}/models`;
  return `${cleaned}/v1beta/models`;
}

function isHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function resolveProbeTarget(
  provider: string,
  meta: LlmConfigurableProvider | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ProbeTarget | { provider: string; reason: string } {
  const lower = provider.toLowerCase();
  const baseFromEnv = firstEnvValue(meta?.baseURLEnv, env);
  const rawBase = baseFromEnv || meta?.defaultBaseURL;

  const isGoogle = lower === 'google' || lower === 'google-vertex-argon'
    || Boolean(rawBase && rawBase.includes('generativelanguage.googleapis.com'));
  if (isGoogle) {
    const base = rawBase && isHttpUrl(rawBase) ? rawBase : 'https://generativelanguage.googleapis.com/v1beta';
    const keyValue = firstEnvValue(meta?.nativeAuth?.env, env) ?? firstEnvValue(['GEMINI_API_KEY', 'GOOGLE_API_KEY'], env);
    return {
      provider,
      url: normalizeGoogleModelsUrl(base),
      headers: keyValue ? { 'x-goog-api-key': keyValue } : {},
      hasKey: Boolean(keyValue),
      ...(keyValue ? { keyValue } : {}),
    };
  }

  const isDeepSeek = lower === 'deepseek-official' || lower === 'deepseek' || lower.startsWith('deepseek-')
    || Boolean(rawBase && rawBase.includes('api.deepseek.com'));
  if (isDeepSeek) {
    const base = rawBase && isHttpUrl(rawBase) ? rawBase : 'https://api.deepseek.com';
    const keyValue = firstEnvValue(meta?.nativeAuth?.env, env) ?? firstEnvValue(['DEEPSEEK_API_KEY'], env);
    return {
      provider,
      url: joinModelsUrl(base),
      headers: keyValue ? { Authorization: `Bearer ${keyValue}` } : {},
      hasKey: Boolean(keyValue),
      ...(keyValue ? { keyValue } : {}),
    };
  }

  if (rawBase && isHttpUrl(rawBase)) {
    const keyValue = firstEnvValue(meta?.nativeAuth?.env, env);
    return {
      provider,
      url: joinModelsUrl(rawBase),
      headers: keyValue ? { Authorization: `Bearer ${keyValue}` } : {},
      hasKey: Boolean(keyValue),
      ...(keyValue ? { keyValue } : {}),
    };
  }

  if (lower === 'openai') {
    const keyValue = firstEnvValue(meta?.nativeAuth?.env, env) ?? firstEnvValue(['OPENAI_API_KEY'], env);
    return {
      provider,
      url: 'https://api.openai.com/v1/models',
      headers: keyValue ? { Authorization: `Bearer ${keyValue}` } : {},
      hasKey: Boolean(keyValue),
      ...(keyValue ? { keyValue } : {}),
    };
  }

  return { provider, reason: '未知接口地址，未探测' };
}

function sanitizeError(error: unknown, secret?: string): string {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return '超时';
  const raw = error instanceof Error ? error.message : String(error);
  let text = raw.replace(/[\r\n]+/g, ' ').trim();
  if (secret) text = text.split(secret).join('***');
  const chars = Array.from(text);
  return chars.length > 80 ? `${chars.slice(0, 80).join('')}…` : (text || '未知错误');
}

export async function probeProvider(
  provider: string,
  meta: LlmConfigurableProvider | undefined,
  options: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<ProviderProbeResult> {
  const target = resolveProbeTarget(provider, meta, options.env ?? process.env);
  if ('reason' in target) {
    return { provider, ok: false, hasKey: false, detail: target.reason };
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const startedAt = Date.now();
  try {
    const response = await fetchImpl(target.url, {
      method: 'GET',
      headers: { Accept: 'application/json', ...target.headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    try { await response.body?.cancel(); } catch { /* ignore drain errors */ }
    if (response.ok) {
      return {
        provider,
        url: target.url,
        ok: true,
        status: response.status,
        latencyMs,
        hasKey: target.hasKey,
        detail: `正常（HTTP ${response.status}，${latencyMs}ms）`,
      };
    }
    if (response.status === 401 || response.status === 403) {
      const label = target.hasKey ? '鉴权失败' : '可达但未检测到 API Key';
      return {
        provider,
        url: target.url,
        ok: false,
        status: response.status,
        latencyMs,
        hasKey: target.hasKey,
        detail: `${label}（HTTP ${response.status}，${latencyMs}ms）`,
      };
    }
    return {
      provider,
      url: target.url,
      ok: false,
      status: response.status,
      latencyMs,
      hasKey: target.hasKey,
      detail: `异常（HTTP ${response.status}，${latencyMs}ms）`,
    };
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    return {
      provider,
      url: target.url,
      ok: false,
      latencyMs,
      hasKey: target.hasKey,
      detail: `无法连接（${sanitizeError(error, target.keyValue)}）`,
    };
  }
}

function formatSidecarEffort(sidecar: ModelRouteStatus): string {
  const sr = sidecar.sidecarReasoning;
  if (!sr) return sidecar.reasoningEffort ?? '未指定';
  const parts: string[] = [];
  if (sr.observe && sr.reflect && sr.observe === sr.reflect) {
    parts.push(`observe/reflect=${sr.observe}`);
  } else {
    if (sr.observe) parts.push(`observe=${sr.observe}`);
    if (sr.reflect) parts.push(`reflect=${sr.reflect}`);
  }
  if (sr.proactive) parts.push(`proactive=${sr.proactive}`);
  return parts.length ? parts.join('，') : (sidecar.reasoningEffort ?? '未指定');
}

export function formatSelfStatus(report: SelfStatusReport): string {
  const lines: string[] = ['状态检查'];

  lines.push('聊天端口：');
  if (!report.channels.length) {
    lines.push('- 无已注册端口');
  } else {
    for (const channel of report.channels) {
      const suffix = channel.detail ? `（${channel.detail}）` : '';
      lines.push(`- ${channel.label}：${channelStateLabel(channel.state)}${suffix}`);
    }
  }

  lines.push('模型设置：');
  if (report.chat) {
    const effort = report.chat.reasoningEffort
      ? `${report.chat.reasoningEffort}${report.chat.reasoningDefault ? '（默认）' : ''}`
      : '未指定';
    lines.push(`- 对话模型：${report.chat.provider} / ${report.chat.model}（强度：${effort}）`);
  } else {
    lines.push('- 对话模型：未配置');
  }

  if (report.sidecar) {
    const disabledNote = report.sidecar.enabled === false ? '，VA-CfC 未启用' : '';
    const routeText = report.sidecar.followsChat
      ? `跟随对话模型（${report.sidecar.provider} / ${report.sidecar.model}）`
      : `${report.sidecar.provider} / ${report.sidecar.model}`;
    lines.push(`- 后台思考模型：${routeText}（强度：${formatSidecarEffort(report.sidecar)}${disabledNote}）`);
  } else {
    lines.push('- 后台思考模型：未配置');
  }

  lines.push('Provider 连接：');
  if (!report.providers.length) {
    lines.push('- 无可探测的 provider');
  } else {
    for (const probe of report.providers) {
      lines.push(`- ${probe.provider}：${probe.detail}`);
    }
  }

  return lines.join('\n');
}

export interface SelfStatusDeps {
  ctx: Context;
  channels(): readonly ChannelStatusEntry[];
  chat(): { provider: string; model: string; reasoningEffort?: string; source?: string } | null;
  sidecar(): { provider: string; model: string; source?: string } | null;
  sidecarReasoning(): { observe?: string; reflect?: string; proactive?: string } | undefined;
  cfcEnabled(): boolean;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

const textOutput = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
};

export function createSelfStatus(deps: SelfStatusDeps) {
  function configurableProviders(): Map<string, LlmConfigurableProvider> {
    const map = new Map<string, LlmConfigurableProvider>();
    const llm = deps.ctx.get('llm') as Context['llm'] | undefined;
    if (!llm || typeof llm.listConfigurableProviders !== 'function') return map;
    try {
      for (const entry of llm.listConfigurableProviders()) {
        map.set(entry.provider, entry);
      }
    } catch { /* metadata unavailable; fall back to known endpoints */ }
    return map;
  }

  async function resolveDefaultEffort(provider: string, model: string): Promise<string | undefined> {
    const llm = deps.ctx.get('llm') as Context['llm'] | undefined;
    if (!llm || typeof llm.resolveModelInfo !== 'function') return undefined;
    try {
      const info = await llm.resolveModelInfo(provider, model);
      return info?.reasoning?.defaultEffort ? String(info.reasoning.defaultEffort) : undefined;
    } catch {
      return undefined;
    }
  }

  async function query(): Promise<SelfStatusReport> {
    const channels = deps.channels();
    const rawChat = deps.chat();
    const rawSidecar = deps.sidecar();
    const cfcEnabled = deps.cfcEnabled();
    const sidecarReasoning = deps.sidecarReasoning();

    let chat: ModelRouteStatus | null = null;
    if (rawChat?.provider && rawChat.model) {
      let reasoningEffort = rawChat.reasoningEffort;
      let reasoningDefault = false;
      if (!reasoningEffort) {
        const fallback = await resolveDefaultEffort(rawChat.provider, rawChat.model);
        if (fallback) {
          reasoningEffort = fallback;
          reasoningDefault = true;
        }
      }
      chat = {
        role: 'chat',
        provider: rawChat.provider,
        model: rawChat.model,
        ...(rawChat.source ? { source: rawChat.source } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(reasoningDefault ? { reasoningDefault: true } : {}),
      };
    }

    let sidecar: ModelRouteStatus | null = null;
    if (rawSidecar?.provider && rawSidecar.model) {
      sidecar = {
        role: 'sidecar',
        provider: rawSidecar.provider,
        model: rawSidecar.model,
        ...(rawSidecar.source ? { source: rawSidecar.source } : {}),
        enabled: cfcEnabled,
        ...(sidecarReasoning ? { sidecarReasoning } : {}),
      };
    } else if (chat) {
      sidecar = {
        role: 'sidecar',
        provider: chat.provider,
        model: chat.model,
        followsChat: true,
        enabled: cfcEnabled,
        ...(sidecarReasoning ? { sidecarReasoning } : {}),
      };
    }

    const providerSet = new Set<string>();
    if (chat?.provider) providerSet.add(chat.provider);
    if (sidecar?.provider) providerSet.add(sidecar.provider);
    const metaByProvider = configurableProviders();
    const providers = await Promise.all(
      [...providerSet].map(provider => probeProvider(provider, metaByProvider.get(provider), {
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.env ? { env: deps.env } : {}),
        ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
      })),
    );

    return { channels, chat, sidecar, providers };
  }

  async function text(): Promise<string> {
    return formatSelfStatus(await query());
  }

  function tool() {
    return defineTool({
      name: SELF_STATUS_TOOL_NAME,
      description: 'Check current runtime status: chat channel connections (QQ, WeChat, and any other registered chat ports), active conversation model and background thinking model with reasoning effort settings, and connectivity probe results for their model providers.',
      parameters: {},
      output: textOutput,
      execute: async () => text(),
    });
  }

  return { query, format: formatSelfStatus, text, tool };
}
