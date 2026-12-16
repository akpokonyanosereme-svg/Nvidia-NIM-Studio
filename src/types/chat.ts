export type ChatRole = 'user' | 'assistant' | 'system';

export interface RagSourceCitation {
  docId: string;
  fileName: string;
  relativePath: string;
  chunkIndex: number;
  excerpt: string;
  score: number;
  method: 'embeddings' | 'bm25';
}

export interface RagAttachment {
  id: string;
  docId?: string;
  fileName: string;
  relativePath: string;
  folderName?: string;
  isArchive?: boolean;
  sizeBytes: number;
  chunkCount?: number;
  status: 'indexing' | 'ready' | 'unsupported' | 'error';
  error?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;
  sources?: RagSourceCitation[];
  createdAt: number;
  model?: string;
  error?: string;
  interrupted?: boolean;
  isStreaming?: boolean;
}

export interface Conversation {
  id: string;
  title: string;
  messages: ChatMessage[];
  createdAt: number;
  updatedAt: number;
}

export type ContextStrategy = 'sliding_window' | 'char_budget';

export interface VoiceSettings {
  voiceProvider: 'auto' | 'browser';
  voiceName: string;
  autoSpeak: boolean;
  ttsSpeed: number;
  asrModel: string;
  ttsModel: string;
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  voiceProvider: 'auto',
  voiceName: 'English-US.Female-1',
  autoSpeak: true,
  ttsSpeed: 1.0,
  asrModel: 'nvidia/parakeet-ctc-1.1b-asr',
  ttsModel: 'nvidia/fastpitch-hifigan-tts',
};

export interface ModelSettings {
  model: string;
  temperature: number;
  maxTokens: number;
  topP: number;
  stream: boolean;
  systemPrompt: string;
  contextStrategy: ContextStrategy;
  contextWindowMessages: number;
  contextBudgetChars: number;
  voice?: VoiceSettings;
}

export const DEFAULT_MODEL = 'qwen/qwen4-35b-a3b';

export const VERIFIED_MODELS = [
  'qwen/qwen4-35b-a3b',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
] as const;

export interface ModelPresetOption {
  id: string;
  label: string;
  slowOrDeprecated?: boolean;
}

export const MODEL_PRESETS: ModelPresetOption[] = [
  { id: 'qwen/qwen4-35b-a3b', label: 'qwen/qwen4-35b-a3b (Recommended · Fast)' },
  {
    id: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    label: 'nvidia/nemotron-3.5-lightning-30b-a3b (Fast reasoning)',
  },
  {
    id: 'z-ai/glm-5.3-flash',
    label: 'z-ai/glm-5.3-flash (Deprecated / slow — times out)',
    slowOrDeprecated: true,
  },
];

export const DEFAULT_MODEL_SETTINGS: ModelSettings = {
  model: DEFAULT_MODEL,
  temperature: 0.5,
  maxTokens: 4096,
  topP: 1,
  stream: true,
  systemPrompt: '',
  contextStrategy: 'sliding_window',
  contextWindowMessages: 20,
  contextBudgetChars: 24000,
  voice: { ...DEFAULT_VOICE_SETTINGS },
};

export interface ServerHealth {
  status: 'ok';
  configured: boolean;
  serverConfigured?: boolean;
  defaultModel: string;
}
