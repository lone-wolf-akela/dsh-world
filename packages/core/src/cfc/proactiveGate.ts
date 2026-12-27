import type { RequestMessage } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { CFC_PRIVATE_SESSION_ID, privateJson, projectPrivateRoleMessages, resolvePrivateCallControls } from './privateOutput.ts';
import type { ReflectionRoom } from './reflection.ts';

export interface ProactiveGateDecision {
  speak: boolean;
  reason: string;
}

const PROACTIVE_GATE_TIMEOUT_MS = 45_000;

/**
 * Deterministic, text-only projection of home-session history for the sidecar gate:
 * strips tool protocol blocks, provider metadata (e.g. replayState), and non-text media blocks
 * so text-only sidecars accept the full history while keeping the message prefix byte-stable for KV cache hits.
 */
export function projectHomeMessagesForGate(messages: readonly RequestMessage[]): RequestMessage[] {
  const projected = projectPrivateRoleMessages(messages);
  const clean: RequestMessage[] = [];
  for (const msg of projected) {
    if (msg.role === 'user') {
      const content = msg.content.map(block => (
        block.type === 'text'
          ? { type: 'text' as const, text: block.text }
          : { type: 'text' as const, text: block.type === 'image' ? '[图片]' : `[${block.type}]` }
      ));
      if (content.length) clean.push({ role: 'user', content });
      continue;
    }
    if (msg.role === 'assistant') {
      const content = msg.content
        .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
        .map(block => ({ type: 'text' as const, text: block.text }));
      if (content.length) clean.push({ ...msg, content });
    }
  }
  return clean;
}

export function buildProactiveGateContract(selfName?: string) {
  const self = selfName?.trim() || '我';
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['speak', 'reason'],
    properties: {
      speak: { type: 'boolean' },
      reason: { type: 'string', minLength: 1, maxLength: 64 },
    },
  } as const;
  const instruction = [
    `${self}此刻触发了一次主动唤醒。请结合上面的完整对话记录与刚刚附上的生活背景、念头和唤醒参考，在决定是否真的开口找伴侣说话之前冷静掂量一下，只返回合法 JSON。`,
    '如果此刻有具体、值得现在告诉伴侣的事、想分享的明确内容或真诚的牵挂，把 speak 设为 true。',
    `如果只是淡淡的念头、没有具体内容可聊、刚聊过不久、怕频繁打扰伴侣、或此刻更适合${self}自己安静过日子，把 speak 设为 false（保持沉默）。`,
    `reason 是${self}做出这个决定的一句简短理由（最多 64 字），不写推理过程或工具指令。`,
  ].join('\n');
  return { schema, instruction };
}

export async function runProactiveGate(
  room: ReflectionRoom,
  prompt: string,
  signal: AbortSignal,
  valid: () => boolean,
  selfName?: string,
): Promise<ProactiveGateDecision> {
  const call = AbortSignal.any([signal, AbortSignal.timeout(PROACTIVE_GATE_TIMEOUT_MS)]);
  const provider = room.sidecar?.provider || room.provider;
  const model = room.sidecar?.model || room.model;
  const controls = await resolvePrivateCallControls(room.host, provider, model, {
    preset: room.reasoningPreset?.observe ?? 'low',
    requestedMaxTokens: room.maxTokens?.observe,
    fallbackMaxTokens: 512,
    signal: call,
  });
  if (!valid() || call.aborted) throw new Error('Proactive gate expired');
  const lifeContext = room.lifeContext?.();
  const userText = [
    lifeContext ? `【今日生活背景】\n${lifeContext}` : undefined,
    prompt,
  ].filter(Boolean).join('\n\n');
  const history = projectHomeMessagesForGate(room.homeMessages?.() ?? []);
  const messages: RequestMessage[] = [
    ...history,
    { role: 'user', content: [{ type: 'text', text: userText }] },
  ];
  const contract = buildProactiveGateContract(selfName);
  const raw = await privateJson(room.host, {
    provider, model, sessionId: SessionId(room.sessionId ?? CFC_PRIVATE_SESSION_ID), signal: call,
    ...controls,
    system: room.identity(),
    messages,
  }, contract.instruction, contract.schema, () => valid() && !call.aborted, room.spent);
  const rec = raw as Record<string, unknown>;
  if (typeof rec.speak !== 'boolean') throw new TypeError('Invalid proactive gate speak flag');
  const reason = typeof rec.reason === 'string' ? rec.reason.replace(/\s+/gu, ' ').trim() : '';
  if (!reason) throw new TypeError('Invalid proactive gate reason');
  return { speak: rec.speak, reason: [...reason].slice(0, 64).join('') };
}
