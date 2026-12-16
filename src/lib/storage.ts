import {
  DEFAULT_MODEL_SETTINGS,
  DEFAULT_VOICE_SETTINGS,
  type ChatMessage,
  type Conversation,
  type ModelSettings,
  type VoiceSettings,
} from '../types/chat';

const CONVERSATIONS_KEY = 'nvidia_nim_studio_conversations_v1';
const ACTIVE_CONVERSATION_KEY = 'nvidia_nim_studio_active_id_v1';
const SETTINGS_KEY = 'nvidia_nim_studio_settings_v1';
const WORKSPACE_ID_KEY = 'nvidia_nim_studio_workspace_id_v1';

/**
 * Persistence adapter interface so localStorage can be swapped or synced with remote storage.
 */
export interface PersistenceAdapter {
  loadConversations(): Conversation[];
  saveConversations(conversations: Conversation[]): void;
  loadActiveConversationId(): string | null;
  saveActiveConversationId(id: string | null): void;
  hasSavedSettings(): boolean;
  loadSettings(): ModelSettings;
  saveSettings(settings: ModelSettings): void;
}

export function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function getOrCreateWorkspaceId(): string {
  try {
    const existing = window.localStorage.getItem(WORKSPACE_ID_KEY);
    if (existing && /^[a-zA-Z0-9_-]{1,80}$/.test(existing)) {
      return existing;
    }
    const created = `ws_${generateId().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)}`;
    window.localStorage.setItem(WORKSPACE_ID_KEY, created);
    return created;
  } catch {
    return 'ws_default_local';
  }
}

export function createConversation(title = 'New conversation'): Conversation {
  const now = Date.now();
  return {
    id: generateId(),
    title,
    messages: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function deriveConversationTitle(firstPrompt: string): string {
  const cleaned = firstPrompt.replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'New conversation';
  return cleaned.length > 48 ? `${cleaned.slice(0, 45).trimEnd()}...` : cleaned;
}

export function formatTimestamp(ts: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(ts));
  } catch {
    return '';
  }
}

export function formatRelativeDate(ts: number): string {
  const diffMs = Date.now() - ts;
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
    }).format(new Date(ts));
  } catch {
    return '';
  }
}

export function sanitizeMessage(raw: unknown): ChatMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (m.role !== 'user' && m.role !== 'assistant') return null;
  if (typeof m.content !== 'string') return null;
  const sources = Array.isArray(m.sources)
    ? m.sources
        .filter(
          (s): s is NonNullable<ChatMessage['sources']>[number] =>
            Boolean(s) &&
            typeof s === 'object' &&
            typeof (s as Record<string, unknown>).relativePath === 'string' &&
            typeof (s as Record<string, unknown>).excerpt === 'string'
        )
        .map((s) => ({
          docId: typeof s.docId === 'string' ? s.docId : '',
          fileName: typeof s.fileName === 'string' ? s.fileName : s.relativePath,
          relativePath: s.relativePath,
          chunkIndex: typeof s.chunkIndex === 'number' ? s.chunkIndex : 0,
          excerpt: s.excerpt,
          score: typeof s.score === 'number' ? s.score : 0,
          method: (s.method === 'embeddings' ? 'embeddings' : 'bm25') as 'embeddings' | 'bm25',
        }))
    : undefined;

  return {
    id: typeof m.id === 'string' && m.id ? m.id : generateId(),
    role: m.role,
    content: m.content,
    reasoning: typeof m.reasoning === 'string' ? m.reasoning : undefined,
    sources: sources && sources.length > 0 ? sources : undefined,
    createdAt:
      typeof m.createdAt === 'number' && Number.isFinite(m.createdAt)
        ? m.createdAt
        : Date.now(),
    model: typeof m.model === 'string' ? m.model : undefined,
    error: typeof m.error === 'string' ? m.error : undefined,
    interrupted: typeof m.interrupted === 'boolean' ? m.interrupted : undefined,
    isStreaming: false,
  };
}

export function sanitizeConversation(raw: unknown): Conversation | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.id !== 'string' || !c.id) return null;
  const rawMessages = Array.isArray(c.messages) ? c.messages : [];
  const messages = rawMessages
    .map(sanitizeMessage)
    .filter((item): item is ChatMessage => item !== null);
  return {
    id: c.id,
    title: typeof c.title === 'string' && c.title.trim() ? c.title : 'New conversation',
    messages,
    createdAt:
      typeof c.createdAt === 'number' && Number.isFinite(c.createdAt)
        ? c.createdAt
        : Date.now(),
    updatedAt:
      typeof c.updatedAt === 'number' && Number.isFinite(c.updatedAt)
        ? c.updatedAt
        : Date.now(),
  };
}

function sanitizeVoiceSettings(raw: unknown): VoiceSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_VOICE_SETTINGS };
  }
  const v = raw as Partial<VoiceSettings>;
  return {
    voiceProvider: v.voiceProvider === 'browser' ? 'browser' : 'auto',
    voiceName:
      typeof v.voiceName === 'string' && v.voiceName.trim()
        ? v.voiceName.trim().slice(0, 80)
        : DEFAULT_VOICE_SETTINGS.voiceName,
    autoSpeak:
      typeof v.autoSpeak === 'boolean' ? v.autoSpeak : DEFAULT_VOICE_SETTINGS.autoSpeak,
    ttsSpeed:
      typeof v.ttsSpeed === 'number' &&
      Number.isFinite(v.ttsSpeed) &&
      v.ttsSpeed >= 0.5 &&
      v.ttsSpeed <= 2.0
        ? v.ttsSpeed
        : DEFAULT_VOICE_SETTINGS.ttsSpeed,
    asrModel:
      typeof v.asrModel === 'string' && v.asrModel.trim()
        ? v.asrModel.trim().slice(0, 120)
        : DEFAULT_VOICE_SETTINGS.asrModel,
    ttsModel:
      typeof v.ttsModel === 'string' && v.ttsModel.trim()
        ? v.ttsModel.trim().slice(0, 120)
        : DEFAULT_VOICE_SETTINGS.ttsModel,
  };
}

export function sanitizeModelSettings(raw: unknown): ModelSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_MODEL_SETTINGS, voice: { ...DEFAULT_VOICE_SETTINGS } };
  }
  const parsed = raw as Partial<ModelSettings>;
  const rawModel = typeof parsed.model === 'string' ? parsed.model.trim() : '';
  const isLegacyDefault =
    rawModel === 'meta/llama-3.1-8b-instruct' || rawModel === 'z-ai/glm-5.3-flash';
  const safeModel =
    rawModel && !isLegacyDefault ? rawModel : DEFAULT_MODEL_SETTINGS.model;
  return {
    model: safeModel,
    temperature:
      typeof parsed.temperature === 'number' &&
      Number.isFinite(parsed.temperature) &&
      parsed.temperature >= 0 &&
      parsed.temperature <= 2
        ? parsed.temperature
        : DEFAULT_MODEL_SETTINGS.temperature,
    maxTokens:
      typeof parsed.maxTokens === 'number' &&
      Number.isInteger(parsed.maxTokens) &&
      parsed.maxTokens >= 1 &&
      parsed.maxTokens <= 8192
        ? parsed.maxTokens
        : DEFAULT_MODEL_SETTINGS.maxTokens,
    topP:
      typeof parsed.topP === 'number' &&
      Number.isFinite(parsed.topP) &&
      parsed.topP > 0 &&
      parsed.topP <= 1
        ? parsed.topP
        : DEFAULT_MODEL_SETTINGS.topP,
    stream:
      typeof parsed.stream === 'boolean' ? parsed.stream : DEFAULT_MODEL_SETTINGS.stream,
    systemPrompt:
      typeof parsed.systemPrompt === 'string'
        ? parsed.systemPrompt
        : DEFAULT_MODEL_SETTINGS.systemPrompt,
    contextStrategy:
      parsed.contextStrategy === 'sliding_window' || parsed.contextStrategy === 'char_budget'
        ? parsed.contextStrategy
        : DEFAULT_MODEL_SETTINGS.contextStrategy,
    contextWindowMessages:
      typeof parsed.contextWindowMessages === 'number' &&
      Number.isInteger(parsed.contextWindowMessages) &&
      parsed.contextWindowMessages >= 1 &&
      parsed.contextWindowMessages <= 100
        ? parsed.contextWindowMessages
        : DEFAULT_MODEL_SETTINGS.contextWindowMessages,
    contextBudgetChars:
      typeof parsed.contextBudgetChars === 'number' &&
      Number.isInteger(parsed.contextBudgetChars) &&
      parsed.contextBudgetChars >= 1000 &&
      parsed.contextBudgetChars <= 100_000
        ? parsed.contextBudgetChars
        : DEFAULT_MODEL_SETTINGS.contextBudgetChars,
    voice: sanitizeVoiceSettings(parsed.voice),
  };
}

export class LocalStoragePersistence implements PersistenceAdapter {
  loadConversations(): Conversation[] {
    try {
      const raw = window.localStorage.getItem(CONVERSATIONS_KEY);
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .map(sanitizeConversation)
        .filter((item): item is Conversation => item !== null)
        .sort((a, b) => b.updatedAt - a.updatedAt);
    } catch {
      return [];
    }
  }

  saveConversations(conversations: Conversation[]): void {
    try {
      window.localStorage.setItem(CONVERSATIONS_KEY, JSON.stringify(conversations));
    } catch {
      // Ignore quota errors cleanly
    }
  }

  loadActiveConversationId(): string | null {
    try {
      return window.localStorage.getItem(ACTIVE_CONVERSATION_KEY);
    } catch {
      return null;
    }
  }

  saveActiveConversationId(id: string | null): void {
    try {
      if (id) {
        window.localStorage.setItem(ACTIVE_CONVERSATION_KEY, id);
      } else {
        window.localStorage.removeItem(ACTIVE_CONVERSATION_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }

  hasSavedSettings(): boolean {
    try {
      return Boolean(window.localStorage.getItem(SETTINGS_KEY));
    } catch {
      return false;
    }
  }

  loadSettings(): ModelSettings {
    try {
      const raw = window.localStorage.getItem(SETTINGS_KEY);
      if (!raw) {
        return { ...DEFAULT_MODEL_SETTINGS, voice: { ...DEFAULT_VOICE_SETTINGS } };
      }
      return sanitizeModelSettings(JSON.parse(raw));
    } catch {
      return { ...DEFAULT_MODEL_SETTINGS, voice: { ...DEFAULT_VOICE_SETTINGS } };
    }
  }

  saveSettings(settings: ModelSettings): void {
    try {
      // Never persist API keys or sensitive credentials inside settings
      const safeSettings: ModelSettings = {
        model: settings.model,
        temperature: settings.temperature,
        maxTokens: settings.maxTokens,
        topP: settings.topP,
        stream: settings.stream,
        systemPrompt: settings.systemPrompt,
        contextStrategy: settings.contextStrategy,
        contextWindowMessages: settings.contextWindowMessages,
        contextBudgetChars: settings.contextBudgetChars,
        voice: sanitizeVoiceSettings(settings.voice),
      };
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(safeSettings));
    } catch {
      // Ignore storage errors
    }
  }
}

export const persistence: PersistenceAdapter = new LocalStoragePersistence();

export interface RemoteWorkspaceSnapshot {
  conversations: Conversation[];
  activeConversationId: string | null;
  settings: ModelSettings | null;
  updatedAt: number;
}

export async function fetchRemoteWorkspace(
  workspaceId: string,
  signal?: AbortSignal
): Promise<RemoteWorkspaceSnapshot | null> {
  try {
    const res = await fetch(
      `/api/workspace?workspaceId=${encodeURIComponent(workspaceId)}`,
      { signal }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      workspace?: {
        conversations?: unknown[];
        activeConversationId?: string | null;
        settings?: unknown;
        updatedAt?: number;
      } | null;
    };
    if (!data.workspace || !Array.isArray(data.workspace.conversations)) {
      return null;
    }
    const conversations = data.workspace.conversations
      .map(sanitizeConversation)
      .filter((c): c is Conversation => c !== null)
      .sort((a, b) => b.updatedAt - a.updatedAt);

    return {
      conversations,
      activeConversationId:
        typeof data.workspace.activeConversationId === 'string'
          ? data.workspace.activeConversationId
          : null,
      settings: data.workspace.settings
        ? sanitizeModelSettings(data.workspace.settings)
        : null,
      updatedAt:
        typeof data.workspace.updatedAt === 'number' ? data.workspace.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export async function syncRemoteWorkspace(
  workspaceId: string,
  payload: {
    conversations: Conversation[];
    activeConversationId: string | null;
    settings: ModelSettings;
  },
  signal?: AbortSignal
): Promise<void> {
  try {
    await fetch('/api/workspace', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId,
        conversations: payload.conversations,
        activeConversationId: payload.activeConversationId,
        settings: payload.settings,
      }),
      signal,
    });
  } catch {
    // Fail quietly when offline or aborted
  }
}

export function exportConversationAsMarkdown(conversation: Conversation): string {
  const lines: string[] = [
    `# ${conversation.title}`,
    '',
    `Exported: ${new Date().toISOString()}`,
    '',
  ];

  for (const msg of conversation.messages) {
    const roleLabel = msg.role === 'user' ? '## User' : `## Assistant${msg.model ? ` (${msg.model})` : ''}`;
    lines.push(roleLabel, '');
    if (msg.reasoning && msg.reasoning.trim()) {
      lines.push('<details>', '<summary>Thinking</summary>', '', msg.reasoning.trim(), '', '</details>', '');
    }
    if (msg.content.trim()) {
      lines.push(msg.content.trim(), '');
    }
    if (msg.sources && msg.sources.length > 0) {
      lines.push('**Sources used:**', '');
      for (const src of msg.sources) {
        lines.push(`- \`${src.relativePath}\` (Chunk ${src.chunkIndex + 1})`);
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

export function exportConversationAsJson(conversation: Conversation): string {
  return JSON.stringify(
    {
      id: conversation.id,
      title: conversation.title,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
      messages: conversation.messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        reasoning: m.reasoning,
        sources: m.sources,
        model: m.model,
        createdAt: m.createdAt,
        interrupted: m.interrupted,
      })),
    },
    null,
    2
  );
}

export function triggerFileDownload(filename: string, content: string, mimeType: string): void {
  try {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch {
    // Ignore download errors in restricted environments
  }
}
