import type { Context } from '@deepseek-ai/cordis';
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent';
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { cfcRouteKey, type createWorldSwitch, type ModelRouteSelection } from '../worldSwitch.ts';
import type { ModelSettingsPatch, ModelSettingsResult } from './routes.ts';
import type { ModelOption, ModelsSnapshot } from './snapshot.ts';

type WorldSwitch = ReturnType<typeof createWorldSwitch>;

interface SessionControllerModelLike {
  selectModel?(request: {
    sessionId: SessionId;
    provider: string;
    model: string;
    reasoningEffort?: string;
  }): Promise<unknown>;
}

interface AgentDefaultModelLike {
  currentSelection?(): { provider: string; model: string; reasoningEffort?: string } | undefined;
  saveSelection?(next: ModelSelection): Promise<void>;
}

export interface WorldModelsDeps {
  ctx: Context;
  power: Pick<WorldSwitch, 'chatModel' | 'setChatModel' | 'sidecarModel' | 'setSidecarModel' | 'sidecarReasoningEffort' | 'setSidecarReasoningEffort' | 'cfcSettings' | 'setCfcSettings'>;
  configSidecarRoute?: { provider: string; model: string };
  sidecarDefaultReasoning?: string;
  sidecarSupported: boolean;
  homeSessionId(): string | undefined;
  isArchived(sessionId: string): boolean;
  resolveHomeAgent(sessionId: string): Promise<Agent | undefined>;
  resolveAgentRoute(agent?: Agent): ModelRouteSelection | undefined;
  onChanged(): void;
}

function isSessionNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return code === 'session/not-found';
}

function toAgentSelection(route: ModelRouteSelection): ModelSelection {
  return {
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort as ReasoningEffortId } : {}),
  };
}

export function createWorldModels(deps: WorldModelsDeps) {
  function effectiveSidecar(): ModelsSnapshot['sidecar'] {
    const stored = deps.power.sidecarModel();
    if (stored === null) return null;
    if (stored) return { provider: stored.provider, model: stored.model, source: 'world' };
    if (deps.configSidecarRoute?.provider && deps.configSidecarRoute.model) {
      return {
        provider: deps.configSidecarRoute.provider,
        model: deps.configSidecarRoute.model,
        source: 'config',
      };
    }
    return null;
  }

  function currentChat(): ModelsSnapshot['chat'] {
    const homeId = deps.homeSessionId();
    const homeAgent = homeId ? deps.ctx.agents.get(SessionId(homeId)) : undefined;
    if (homeAgent) {
      const live = deps.resolveAgentRoute(homeAgent);
      if (live) return { ...live, source: 'home' };
    }
    const stored = deps.power.chatModel();
    if (stored) return { ...stored, source: 'world' };
    const defaultModel = deps.ctx.get('agentDefaultModel') as AgentDefaultModelLike | undefined;
    const fallback = defaultModel?.currentSelection?.();
    if (fallback?.provider && fallback.model) {
      return {
        provider: fallback.provider,
        model: fallback.model,
        ...(fallback.reasoningEffort ? { reasoningEffort: String(fallback.reasoningEffort) } : {}),
        source: 'default',
      };
    }
    return null;
  }

  async function listCatalogOptions(): Promise<ModelOption[]> {
    const llm = deps.ctx.get('llm') as Context['llm'] | undefined;
    if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return [];
    let providers: ReturnType<Context['llm']['listProviders']>;
    try { providers = llm.listProviders(); } catch { return []; }
    const options: ModelOption[] = [];
    for (const provider of providers) {
      let models: Awaited<ReturnType<Context['llm']['listModels']>>;
      try { models = await llm.listModels(provider.id); } catch { continue; }
      for (const item of models) {
        let efforts: { id: string; name: string }[] | undefined;
        let defaultEffort: string | undefined;
        if (typeof llm.resolveModelInfo === 'function') {
          try {
            const info = await llm.resolveModelInfo(provider.id, item.id);
            const rawEfforts = info?.reasoning?.efforts;
            if (Array.isArray(rawEfforts) && rawEfforts.length) {
              efforts = rawEfforts.map(e => ({ id: String(e.id), name: e.name || String(e.id) }));
            }
            if (info?.reasoning?.defaultEffort) defaultEffort = String(info.reasoning.defaultEffort);
          } catch { /* metadata lookup failure does not hide the model */ }
        }
        options.push({
          provider: provider.id,
          providerName: provider.name || provider.id,
          model: item.id,
          name: item.name || item.id,
          ...(efforts ? { efforts } : {}),
          ...(defaultEffort ? { defaultEffort } : {}),
        });
      }
    }
    return options;
  }

  async function validateRoute(route: ModelRouteSelection, validateCallConfig: boolean): Promise<void> {
    const llm = deps.ctx.get('llm') as Context['llm'] | undefined;
    if (!llm) return;
    if (typeof llm.isModelInCatalog === 'function') {
      const available = await llm.isModelInCatalog(route.provider, route.model);
      if (!available) throw new Error(`模型不可用或未在当前配置目录中：${route.provider}/${route.model}`);
    }
    if (validateCallConfig && typeof llm.resolveCallConfig === 'function') {
      await llm.resolveCallConfig(toAgentSelection(route));
    }
  }

  async function snapshot(): Promise<ModelsSnapshot> {
    const sidecarReasoningEffort = deps.power.sidecarReasoningEffort();
    return {
      chat: currentChat(),
      sidecar: effectiveSidecar(),
      ...(sidecarReasoningEffort ? { sidecarReasoningEffort } : {}),
      ...(deps.sidecarDefaultReasoning ? { sidecarDefaultReasoning: deps.sidecarDefaultReasoning } : {}),
      sidecarSupported: deps.sidecarSupported,
      homeSessionId: deps.homeSessionId() ?? null,
      options: await listCatalogOptions(),
    };
  }

  async function apply(patch: ModelSettingsPatch): Promise<ModelSettingsResult> {
    if (patch.chat !== undefined) await validateRoute(patch.chat, true);
    if (patch.sidecar !== undefined && patch.sidecar !== null) await validateRoute(patch.sidecar, false);
    if (typeof patch.sidecarReasoningEffort === 'string') {
      const targetSidecar = patch.sidecar !== undefined
        ? (patch.sidecar ?? patch.chat ?? currentChat())
        : (effectiveSidecar() ?? patch.chat ?? currentChat());
      if (targetSidecar) {
        await validateRoute({
          provider: targetSidecar.provider,
          model: targetSidecar.model,
          reasoningEffort: patch.sidecarReasoningEffort,
        }, true);
      }
    }

    const homeId = deps.homeSessionId() ?? null;
    let homeSwitched = false;

    if (patch.chat !== undefined) {
      const selection = toAgentSelection(patch.chat);
      const defaultModel = deps.ctx.get('agentDefaultModel') as AgentDefaultModelLike | undefined;
      if (homeId && !deps.isArchived(homeId)) {
        const controller = deps.ctx.get('sessionController') as SessionControllerModelLike | undefined;
        if (typeof controller?.selectModel === 'function') {
          try {
            await controller.selectModel({
              sessionId: SessionId(homeId),
              provider: selection.provider,
              model: selection.model,
              ...(selection.reasoningEffort !== undefined ? { reasoningEffort: String(selection.reasoningEffort) } : {}),
            });
            homeSwitched = true;
            const liveAgent = deps.ctx.agents.get(SessionId(homeId));
            if (liveAgent && typeof deps.ctx.sessions?.flush === 'function') {
              try { await deps.ctx.sessions.flush(liveAgent.session); } catch { /* durability retry handled by session */ }
            }
          } catch (error) {
            if (!isSessionNotFound(error)) throw error;
            await defaultModel?.saveSelection?.(selection);
          }
        } else {
          const agent = deps.ctx.agents.get(SessionId(homeId)) ?? await deps.resolveHomeAgent(homeId);
          if (agent) {
            agent.model.select(selection);
            homeSwitched = true;
            if (typeof deps.ctx.sessions?.flush === 'function') {
              try { await deps.ctx.sessions.flush(agent.session); } catch { /* durability retry handled by session */ }
            }
          }
          await defaultModel?.saveSelection?.(selection);
        }
      } else {
        await defaultModel?.saveSelection?.(selection);
      }
      deps.power.setChatModel(patch.chat);
    }

    if (patch.sidecar !== undefined) {
      deps.power.setSidecarModel(patch.sidecar);
    }
    if (patch.sidecarReasoningEffort !== undefined) {
      deps.power.setSidecarReasoningEffort(patch.sidecarReasoningEffort ?? undefined);
    }

    if (patch.auditCfcRoute === true && deps.sidecarSupported) {
      const cfcSw = deps.power.cfcSettings();
      if (cfcSw.enabled && cfcSw.audited) {
        const target = patch.chat ?? currentChat();
        const routeKey = cfcRouteKey(target?.provider, target?.model);
        if (routeKey) deps.power.setCfcSettings({ audited: true, auditedRoute: routeKey });
      }
    }

    deps.onChanged();

    const latestChat = currentChat();
    const latestSidecar = effectiveSidecar();
    const latestSidecarEffort = deps.power.sidecarReasoningEffort();
    return {
      homeSwitched,
      homeSessionId: homeId,
      chat: latestChat
        ? {
            provider: latestChat.provider,
            model: latestChat.model,
            ...(latestChat.reasoningEffort ? { reasoningEffort: latestChat.reasoningEffort } : {}),
          }
        : null,
      sidecar: latestSidecar ? { provider: latestSidecar.provider, model: latestSidecar.model } : null,
      ...(latestSidecarEffort ? { sidecarReasoningEffort: latestSidecarEffort } : {}),
    };
  }

  function applyToNewHome(agent: Agent): void {
    const saved = deps.power.chatModel();
    if (!saved || !agent.model?.select) return;
    if (agent.session.requestHeader()) return;
    const current = agent.model.current?.();
    if (
      current
      && current.provider === saved.provider
      && current.model === saved.model
      && (current.reasoningEffort ? String(current.reasoningEffort) : undefined) === saved.reasoningEffort
    ) return;
    try { agent.model.select(toAgentSelection(saved)); } catch { /* ignore if session unavailable */ }
  }

  return {
    effectiveSidecar,
    currentChat,
    snapshot,
    apply,
    applyToNewHome,
  };
}
