// Connects DSH session/LLM/tool lifecycle events and VA-CfC autonomous events
// to the read-only desktop-sync activity tracker (protocol v1.1).

import type { Context } from '@deepseek-ai/cordis';
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm';
import type { Session } from '@deepseek-ai/dsh-session';
import type { CfcActivityEvent } from 'dsh-world-core/internal/senses/cfc/controller';

export interface DesktopSyncActivityDeps {
  ctx: Context;
  botQQ: string;
  ownerQQ: string;
  isHome: (sessionId: string) => boolean;
  inWorld: (session: Session) => boolean;
  cfcController?: {
    currentActivities(): ReadonlyArray<{ token: string; source: 'reflection' | 'proactive' }>;
    subscribeActivity(listener: (event: CfcActivityEvent) => void): () => void;
  };
  sync: {
    beginActivity(kind: 'working' | 'thinking' | 'autonomous', token: string): void;
    endActivity(kind: 'working' | 'thinking' | 'autonomous', token: string): void;
  };
}

interface TurnClassification {
  kind: 'target-qq' | 'autonomous' | 'other';
  autoToken?: string;
}

function isTargetQqPrivateSource(source: unknown, botQQ: string, ownerQQ: string): boolean {
  if (!source || typeof source !== 'object') return false;
  const s = source as Record<string, unknown>;
  if (s.kind !== 'user') return false;
  const id = s.identity;
  if (!id || typeof id !== 'object') return false;
  const info = id as Record<string, unknown>;
  return (
    info.channel === 'qq' &&
    info.conversationType === 'private' &&
    info.accountId === botQQ &&
    info.conversationId === ownerQQ
  );
}

export function attachDesktopSyncActivity(deps: DesktopSyncActivityDeps): () => void {
  const { ctx, botQQ, ownerQQ, isHome, inWorld, cfcController, sync } = deps;
  const sessionTurns = new Map<string, TurnClassification>();
  const lastUserTargetQq = new Map<string, boolean>();
  const ownedTokens = new Map<string, 'working' | 'thinking' | 'autonomous'>();
  let disposed = false;
  let seq = 0;

  const begin = (kind: 'working' | 'thinking' | 'autonomous', token: string) => {
    if (disposed || ownedTokens.has(token)) return;
    ownedTokens.set(token, kind);
    sync.beginActivity(kind, token);
  };
  const end = (token: string) => {
    const kind = ownedTokens.get(token);
    if (!kind) return;
    ownedTokens.delete(token);
    sync.endActivity(kind, token);
  };
  const endTurnAuto = (sessionId: string) => {
    const cur = sessionTurns.get(sessionId);
    if (cur?.autoToken) {
      end(cur.autoToken);
      cur.autoToken = undefined;
    }
  };

  // 1. Sync already-running VA-CfC autonomous activities & subscribe to new ones.
  for (const item of cfcController?.currentActivities() ?? []) {
    begin('autonomous', item.token);
  }
  const unsubCfc = cfcController?.subscribeActivity(event => {
    if (event.phase === 'begin') begin('autonomous', event.token);
    else end(event.token);
  });

  // 2. Track per-session turn provenance (target QQ private vs autonomous vs other).
  const offSession = ctx.on('session/event', (session, event) => {
    if (disposed || !inWorld(session)) return;
    if (event.type === 'turn/start') {
      endTurnAuto(session.id);
      sessionTurns.set(session.id, { kind: 'other' });
      return;
    }
    if (event.type === 'user/message') {
      const source = event.data.source as { kind?: string };
      const kind = source?.kind ?? '';
      if (kind === 'user') {
        endTurnAuto(session.id);
        const isTarget = isTargetQqPrivateSource(source, botQQ, ownerQQ);
        lastUserTargetQq.set(session.id, isTarget);
        sessionTurns.set(session.id, { kind: isTarget ? 'target-qq' : 'other' });
      } else if (kind === 'dsh-world-reply-nudge') {
        if (lastUserTargetQq.get(session.id) === true) {
          endTurnAuto(session.id);
          sessionTurns.set(session.id, { kind: 'target-qq' });
        }
      } else if (kind === 'dsh-world-cfc-trigger') {
        if (isHome(session.id)) {
          endTurnAuto(session.id);
          // cfc-proactive:<triggerId> is already tracked by VA-CfC onActivity.
          sessionTurns.set(session.id, { kind: 'autonomous' });
        }
      } else if (kind === 'dsh-world-life' || kind === 'schedule') {
        if (isHome(session.id)) {
          const cur = sessionTurns.get(session.id);
          if (cur?.kind === 'target-qq') return;
          if (!cur?.autoToken) {
            const autoToken = `home-auto:${session.id}:${++seq}`;
            sessionTurns.set(session.id, { kind: 'autonomous', autoToken });
            begin('autonomous', autoToken);
          }
        }
      }
      return;
    }
    if (event.type === 'turn/end') {
      endTurnAuto(session.id);
      sessionTurns.delete(session.id);
    }
  });

  const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
    endTurnAuto(agent.id);
    sessionTurns.delete(agent.id);
    lastUserTargetQq.delete(agent.id);
  });

  // 3. Track target-QQ LLM requests (must prepend to wrap core runtime's previewInput/withContext).
  const offLlm = ctx.on('llm/stream', async function* (request, next) {
    const sessionId = isAgentLoopRequest(request) ? request.sessionId : undefined;
    const turn = sessionId ? sessionTurns.get(sessionId) : undefined;
    if (disposed || !turn || turn.kind !== 'target-qq') {
      yield* next();
      return;
    }
    const token = `llm:${++seq}`;
    begin('thinking', token);
    try {
      yield* next();
    } finally {
      end(token);
    }
  }, { prepend: true });

  // 4. Track actual tool executions for target-QQ and autonomous turns.
  const offTool = ctx.on('tools/execute', async (exec, next) => {
    const agentId = exec.agent?.id;
    const turn = agentId ? sessionTurns.get(agentId) : undefined;
    if (disposed || !turn || (turn.kind !== 'target-qq' && turn.kind !== 'autonomous')) {
      return next();
    }
    const token = `tool:${++seq}`;
    begin('working', token);
    try {
      return await next();
    } finally {
      end(token);
    }
  });

  return () => {
    if (disposed) return;
    disposed = true;
    unsubCfc?.();
    offSession();
    offDisposed();
    offLlm();
    offTool();
    for (const token of [...ownedTokens.keys()]) {
      const kind = ownedTokens.get(token)!;
      ownedTokens.delete(token);
      sync.endActivity(kind, token);
    }
    sessionTurns.clear();
    lastUserTargetQq.clear();
  };
}
