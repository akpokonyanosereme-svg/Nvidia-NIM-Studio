import type { ChatMessage, ChatRole, ModelSettings } from '../types/chat';
import { stripThinkBlocks } from '../../shared/thinkParser';

export interface ApiChatMessage {
  role: ChatRole;
  content: string;
}

export interface ContextWindowResult {
  payloadMessages: ApiChatMessage[];
  includedHistoryCount: number;
  totalHistoryCount: number;
  estimatedChars: number;
  truncatedCount: number;
}

export function buildContextMessages(
  messages: ChatMessage[],
  settings: ModelSettings
): ContextWindowResult {
  const validHistory = messages
    .map((msg) =>
      msg.role === 'assistant'
        ? { ...msg, content: stripThinkBlocks(msg.content) }
        : msg
    )
    .filter((msg) => msg.content.trim().length > 0);
  const totalHistoryCount = validHistory.length;

  let selected: ChatMessage[] = [];

  if (settings.contextStrategy === 'sliding_window') {
    const limit = Math.max(1, Math.min(100, Math.floor(settings.contextWindowMessages || 20)));
    selected = validHistory.slice(-limit);
  } else {
    const budget = Math.max(1000, Math.min(100_000, Math.floor(settings.contextBudgetChars || 24000)));
    const systemReserve = settings.systemPrompt.trim().length;
    let remaining = Math.max(500, budget - systemReserve);

    const reversed: ChatMessage[] = [];
    for (let i = validHistory.length - 1; i >= 0; i--) {
      const msg = validHistory[i];
      const len = msg.content.length;
      if (reversed.length === 0 || len <= remaining) {
        reversed.push(msg);
        remaining -= len;
      } else {
        break;
      }
    }
    selected = reversed.reverse();
  }

  const payloadMessages: ApiChatMessage[] = [];
  const trimmedSystem = settings.systemPrompt.trim();
  if (trimmedSystem.length > 0) {
    payloadMessages.push({
      role: 'system',
      content: trimmedSystem,
    });
  }

  for (const msg of selected) {
    payloadMessages.push({
      role: msg.role,
      content: msg.content,
    });
  }

  const estimatedChars = payloadMessages.reduce((sum, m) => sum + m.content.length, 0);

  return {
    payloadMessages,
    includedHistoryCount: selected.length,
    totalHistoryCount,
    estimatedChars,
    truncatedCount: Math.max(0, totalHistoryCount - selected.length),
  };
}
