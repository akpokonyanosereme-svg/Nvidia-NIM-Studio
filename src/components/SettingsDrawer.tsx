import { useEffect, useMemo, useRef, useState } from 'react';
import { Eye, EyeOff, KeyRound, RotateCcw, Volume2, X } from 'lucide-react';
import {
  DEFAULT_MODEL,
  DEFAULT_MODEL_SETTINGS,
  DEFAULT_VOICE_SETTINGS,
  MODEL_PRESETS,
  type ContextStrategy,
  type ModelSettings,
  type VoiceSettings,
} from '../types/chat';
import type { ApiKeyStorageMode } from '../lib/apiKeyStore';

const NIM_VOICE_PRESETS = [
  'English-US.Female-1',
  'English-US.Male-1',
  'English-UK.Female-1',
  'English-UK.Male-1',
];

interface SettingsDrawerProps {
  isOpen: boolean;
  settings: ModelSettings;
  onChange: (next: ModelSettings) => void;
  onClose: () => void;
  serverConfigured?: boolean;
  userApiKey?: string;
  apiKeyStorageMode?: ApiKeyStorageMode;
  onSaveApiKey?: (key: string, mode: ApiKeyStorageMode) => void;
  onClearApiKey?: () => void;
  initialFocusSection?: 'apiKey' | 'voice' | null;
}

export function SettingsDrawer({
  isOpen,
  settings,
  onChange,
  onClose,
  serverConfigured = false,
  userApiKey = '',
  apiKeyStorageMode = 'session',
  onSaveApiKey,
  onClearApiKey,
  initialFocusSection = null,
}: SettingsDrawerProps) {
  const [draftApiKey, setDraftApiKey] = useState(userApiKey);
  const [draftStorageMode, setDraftStorageMode] = useState<ApiKeyStorageMode>(apiKeyStorageMode);
  const [showApiKey, setShowApiKey] = useState(false);
  const [keyStatusMsg, setKeyStatusMsg] = useState<string | null>(null);
  const [browserVoices, setBrowserVoices] = useState<string[]>([]);
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDraftApiKey(userApiKey);
  }, [userApiKey, isOpen]);

  useEffect(() => {
    setDraftStorageMode(apiKeyStorageMode);
  }, [apiKeyStorageMode, isOpen]);

  useEffect(() => {
    if (!isOpen) {
      setKeyStatusMsg(null);
      return;
    }
    if (initialFocusSection === 'apiKey') {
      setTimeout(() => apiKeyInputRef.current?.focus(), 0);
    }
  }, [isOpen, initialFocusSection]);

  useEffect(() => {
    if (!isOpen || typeof window === 'undefined' || !('speechSynthesis' in window)) {
      return;
    }
    const readVoices = () => {
      try {
        const list = window.speechSynthesis.getVoices();
        if (Array.isArray(list) && list.length > 0) {
          setBrowserVoices(
            Array.from(new Set(list.map((v) => v.name).filter(Boolean))).slice(0, 20)
          );
        }
      } catch {
        // Ignore restricted browser voice enumeration errors
      }
    };
    readVoices();
    window.speechSynthesis.onvoiceschanged = readVoices;
    return () => {
      if (window.speechSynthesis.onvoiceschanged === readVoices) {
        window.speechSynthesis.onvoiceschanged = null;
      }
    };
  }, [isOpen]);

  const voiceSettings: VoiceSettings = useMemo(
    () => ({
      ...DEFAULT_VOICE_SETTINGS,
      ...(settings.voice ?? {}),
    }),
    [settings.voice]
  );

  const voiceOptions = useMemo(() => {
    const merged = new Set([...NIM_VOICE_PRESETS, ...browserVoices, voiceSettings.voiceName]);
    return Array.from(merged).filter(Boolean);
  }, [browserVoices, voiceSettings.voiceName]);

  if (!isOpen) return null;

  const updateField = <K extends keyof ModelSettings>(key: K, value: ModelSettings[K]) => {
    onChange({ ...settings, [key]: value });
  };

  const updateVoiceField = <K extends keyof VoiceSettings>(key: K, value: VoiceSettings[K]) => {
    onChange({
      ...settings,
      voice: {
        ...voiceSettings,
        [key]: value,
      },
    });
  };

  const trimmedModel = settings.model.trim();
  const isKnownPreset = MODEL_PRESETS.some((preset) => preset.id === trimmedModel);
  const isSlowPreset = trimmedModel === 'z-ai/glm-5.3-flash';

  const keySourceLabel = userApiKey.trim()
    ? `Using browser key (${apiKeyStorageMode === 'local' ? 'remembered locally' : 'this tab session'})`
    : serverConfigured
      ? 'Using server environment key'
      : 'Not configured';

  const handleSaveKey = () => {
    if (!onSaveApiKey) return;
    const trimmed = draftApiKey.trim();
    if (!trimmed) {
      onClearApiKey?.();
      setKeyStatusMsg('Browser API key cleared.');
      return;
    }
    onSaveApiKey(trimmed, draftStorageMode);
    setKeyStatusMsg(
      draftStorageMode === 'local'
        ? 'API key saved in browser localStorage.'
        : 'API key saved for this tab session only.'
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-label="Model settings"
    >
      <div className="fixed inset-0 bg-black/70" onClick={onClose} aria-hidden="true" />

      <div className="relative z-10 flex h-full w-full max-w-md flex-col border-l border-[#23272F] bg-[#101216]">
        <div className="flex h-14 items-center justify-between border-b border-[#23272F] px-5">
          <h2 className="font-[family-name:var(--font-display)] text-base font-semibold text-[#F4F4F6]">
            Model settings
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-[#A1A1AA] hover:bg-[#1A1D24] hover:text-[#F4F4F6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="flex-1 space-y-6 overflow-y-auto p-5">
          {/* BYOK API Key management */}
          <section className="space-y-3 rounded-xl border border-[#23272F] bg-[#14171D] p-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-[#A3E635]" aria-hidden="true" />
                <h3 className="text-xs font-semibold text-[#F4F4F6]">NVIDIA API Key (BYOK)</h3>
              </div>
              <span
                className={`text-[11px] font-medium ${
                  userApiKey.trim() || serverConfigured ? 'text-[#A3E635]' : 'text-[#FBBF24]'
                }`}
              >
                {keySourceLabel}
              </span>
            </div>

            <div className="relative">
              <input
                ref={apiKeyInputRef}
                type={showApiKey ? 'text' : 'password'}
                value={draftApiKey}
                onChange={(e) => {
                  setDraftApiKey(e.target.value);
                  setKeyStatusMsg(null);
                }}
                placeholder="nvapi-..."
                aria-label="NVIDIA API key"
                autoComplete="off"
                className="w-full rounded-lg border border-[#23272F] bg-[#0E1014] py-2 pr-9 pl-3 font-mono text-xs text-[#F4F4F6] placeholder-[#71717A] focus:border-[#84CC16] focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShowApiKey((prev) => !prev)}
                aria-label={showApiKey ? 'Hide API key' : 'Show API key'}
                className="absolute top-1/2 right-2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded text-[#71717A] hover:text-[#F4F4F6]"
              >
                {showApiKey ? (
                  <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </button>
            </div>

            <div className="grid grid-cols-2 gap-1 rounded-lg bg-[#0E1014] p-1">
              {(
                [
                  { id: 'session', label: 'This tab session' },
                  { id: 'local', label: 'Remember in browser' },
                ] as Array<{ id: ApiKeyStorageMode; label: string }>
              ).map((modeOption) => (
                <button
                  key={modeOption.id}
                  type="button"
                  onClick={() => setDraftStorageMode(modeOption.id)}
                  className={`rounded-md px-2.5 py-1.5 text-[11px] font-medium transition-colors whitespace-nowrap ${
                    draftStorageMode === modeOption.id
                      ? 'bg-[#23272F] text-[#F4F4F6]'
                      : 'text-[#A1A1AA] hover:text-[#F4F4F6]'
                  }`}
                >
                  {modeOption.label}
                </button>
              ))}
            </div>

            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] leading-snug text-[#71717A]">
                Sent via request header only. Never logged or saved on disk by the server.
              </p>
              <div className="flex items-center gap-1.5 shrink-0">
                {userApiKey.trim() && onClearApiKey && (
                  <button
                    type="button"
                    onClick={() => {
                      onClearApiKey();
                      setDraftApiKey('');
                      setKeyStatusMsg('Browser API key cleared.');
                    }}
                    className="rounded-md border border-[#23272F] bg-[#161920] px-2.5 py-1.5 text-xs font-medium text-[#A1A1AA] hover:text-[#F87171]"
                  >
                    Clear key
                  </button>
                )}
                {onSaveApiKey && (
                  <button
                    type="button"
                    onClick={handleSaveKey}
                    className="rounded-md bg-[#84CC16] px-3 py-1.5 text-xs font-semibold text-[#090B08] hover:bg-[#A3E635]"
                  >
                    Save key
                  </button>
                )}
              </div>
            </div>

            {keyStatusMsg && <p className="text-[11px] text-[#A3E635]">{keyStatusMsg}</p>}
          </section>

          <div>
            <label htmlFor="model-preset-select" className="block text-xs font-medium text-[#E4E4E7]">
              Model preset
            </label>
            <select
              id="model-preset-select"
              value={isKnownPreset ? trimmedModel : '__custom__'}
              onChange={(e) => {
                if (e.target.value !== '__custom__') {
                  updateField('model', e.target.value);
                }
              }}
              className="mt-1.5 w-full rounded-lg border border-[#23272F] bg-[#161920] px-3 py-2 font-mono text-xs text-[#F4F4F6] focus:border-[#84CC16] focus:outline-none"
            >
              {MODEL_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
              {!isKnownPreset && (
                <option value="__custom__">Custom ({trimmedModel || 'unlisted'})</option>
              )}
            </select>

            <label htmlFor="model-name-input" className="mt-3 block text-xs font-medium text-[#E4E4E7]">
              Model ID
            </label>
            <input
              id="model-name-input"
              type="text"
              value={settings.model}
              onChange={(e) => updateField('model', e.target.value)}
              placeholder={DEFAULT_MODEL}
              className="mt-1.5 w-full rounded-lg border border-[#23272F] bg-[#161920] px-3 py-2 font-mono text-sm text-[#F4F4F6] placeholder-[#71717A] focus:border-[#84CC16] focus:outline-none"
            />
            {isSlowPreset ? (
              <p className="mt-1.5 text-xs text-[#FBBF24]">
                <span className="font-mono">z-ai/glm-5.3-flash</span> is marked slow/deprecated and may hit the 15s TTFB timeout. Switch to{' '}
                <span className="font-mono">{DEFAULT_MODEL}</span> for fast responses.
              </p>
            ) : (
              <p className="mt-1.5 text-xs text-[#71717A]">
                Default model is <span className="font-mono text-[#A1A1AA]">{DEFAULT_MODEL}</span>. You can pick another verified model above or enter a custom catalog ID.
              </p>
            )}
          </div>

          <div>
            <label htmlFor="system-prompt-input" className="block text-xs font-medium text-[#E4E4E7]">
              System prompt
            </label>
            <textarea
              id="system-prompt-input"
              rows={3}
              value={settings.systemPrompt}
              onChange={(e) => updateField('systemPrompt', e.target.value)}
              placeholder="Optional instructions prepended to every request..."
              className="mt-1.5 w-full rounded-lg border border-[#23272F] bg-[#161920] px-3 py-2 text-sm text-[#F4F4F6] placeholder-[#71717A] focus:border-[#84CC16] focus:outline-none"
            />
          </div>

          <div className="space-y-4 border-t border-[#23272F] pt-5">
            <div>
              <div className="flex items-center justify-between">
                <label htmlFor="temperature-range" className="text-xs font-medium text-[#E4E4E7]">
                  Temperature
                </label>
                <span className="font-mono text-xs text-[#A3E635] tabular-nums">
                  {settings.temperature.toFixed(2)}
                </span>
              </div>
              <input
                id="temperature-range"
                type="range"
                min={0}
                max={2}
                step={0.05}
                value={settings.temperature}
                onChange={(e) => updateField('temperature', Number(e.target.value))}
                className="mt-2 w-full accent-[#84CC16]"
              />
            </div>

            <div>
              <div className="flex items-center justify-between">
                <label htmlFor="top-p-range" className="text-xs font-medium text-[#E4E4E7]">
                  Top-p
                </label>
                <span className="font-mono text-xs text-[#A3E635] tabular-nums">
                  {settings.topP.toFixed(2)}
                </span>
              </div>
              <input
                id="top-p-range"
                type="range"
                min={0.05}
                max={1}
                step={0.05}
                value={settings.topP}
                onChange={(e) => updateField('topP', Number(e.target.value))}
                className="mt-2 w-full accent-[#84CC16]"
              />
            </div>

            <div>
              <div className="flex items-center justify-between">
                <label htmlFor="max-tokens-input" className="text-xs font-medium text-[#E4E4E7]">
                  Maximum output tokens
                </label>
                <span className="font-mono text-xs text-[#A3E635] tabular-nums">
                  {settings.maxTokens} / 8192
                </span>
              </div>
              <input
                id="max-tokens-range"
                type="range"
                aria-label="Maximum output tokens slider"
                min={256}
                max={8192}
                step={256}
                value={settings.maxTokens}
                onChange={(e) => updateField('maxTokens', Number(e.target.value))}
                className="mt-2 w-full accent-[#84CC16]"
              />
              <input
                id="max-tokens-input"
                type="number"
                min={1}
                max={8192}
                step={64}
                value={settings.maxTokens}
                onChange={(e) => {
                  const parsed = Math.max(1, Math.min(8192, Math.round(Number(e.target.value) || 4096)));
                  updateField('maxTokens', parsed);
                }}
                className="mt-1.5 w-full rounded-lg border border-[#23272F] bg-[#161920] px-3 py-2 font-mono text-sm text-[#F4F4F6] tabular-nums focus:border-[#84CC16] focus:outline-none"
              />
            </div>

            <div className="flex items-center justify-between rounded-lg border border-[#23272F] bg-[#14171D] px-3.5 py-3">
              <div>
                <div className="text-xs font-medium text-[#F4F4F6]">Streaming (SSE)</div>
                <div className="text-xs text-[#71717A]">Render tokens incrementally as they arrive</div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={settings.stream}
                aria-label="Toggle SSE streaming"
                onClick={() => updateField('stream', !settings.stream)}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] ${
                  settings.stream
                    ? 'border-[#84CC16] bg-[#84CC16]'
                    : 'border-[#343A46] bg-[#1E222A]'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full transition-transform ${
                    settings.stream
                      ? 'translate-x-6 bg-[#090B08]'
                      : 'translate-x-1 bg-[#A1A1AA]'
                  }`}
                />
              </button>
            </div>
          </div>

          {/* Voice & Speech Settings */}
          <section className="space-y-3.5 border-t border-[#23272F] pt-5">
            <div className="flex items-center gap-2">
              <Volume2 className="h-4 w-4 text-[#A3E635]" aria-hidden="true" />
              <h3 className="text-xs font-semibold text-[#F4F4F6]">Voice &amp; Speech</h3>
            </div>

            <div>
              <label htmlFor="voice-provider-select" className="block text-xs font-medium text-[#E4E4E7]">
                Speech provider
              </label>
              <select
                id="voice-provider-select"
                value={voiceSettings.voiceProvider}
                onChange={(e) =>
                  updateVoiceField('voiceProvider', e.target.value === 'browser' ? 'browser' : 'auto')
                }
                className="mt-1.5 w-full rounded-lg border border-[#23272F] bg-[#161920] px-3 py-2 text-xs text-[#F4F4F6] focus:border-[#84CC16] focus:outline-none"
              >
                <option value="auto">Auto (NVIDIA NIM + Browser fallback)</option>
                <option value="browser">Browser Speech API only</option>
              </select>
            </div>

            <div>
              <label htmlFor="voice-name-select" className="block text-xs font-medium text-[#E4E4E7]">
                Voice
              </label>
              <select
                id="voice-name-select"
                value={voiceSettings.voiceName}
                onChange={(e) => updateVoiceField('voiceName', e.target.value)}
                className="mt-1.5 w-full rounded-lg border border-[#23272F] bg-[#161920] px-3 py-2 font-mono text-xs text-[#F4F4F6] focus:border-[#84CC16] focus:outline-none"
              >
                {voiceOptions.map((voiceName) => (
                  <option key={voiceName} value={voiceName}>
                    {voiceName}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <div className="flex items-center justify-between">
                <label htmlFor="voice-speed-range" className="text-xs font-medium text-[#E4E4E7]">
                  Speech speed
                </label>
                <span className="font-mono text-xs text-[#A3E635] tabular-nums">
                  {voiceSettings.ttsSpeed.toFixed(2)}x
                </span>
              </div>
              <input
                id="voice-speed-range"
                type="range"
                min={0.75}
                max={1.5}
                step={0.05}
                value={voiceSettings.ttsSpeed}
                onChange={(e) => updateVoiceField('ttsSpeed', Number(e.target.value))}
                className="mt-2 w-full accent-[#84CC16]"
              />
            </div>

            <div className="flex items-center justify-between rounded-lg border border-[#23272F] bg-[#14171D] px-3.5 py-3">
              <div>
                <div className="text-xs font-medium text-[#F4F4F6]">Auto-speak replies</div>
                <div className="text-xs text-[#71717A]">Read assistant replies aloud in Voice mode</div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={voiceSettings.autoSpeak}
                aria-label="Toggle auto-speak replies"
                onClick={() => updateVoiceField('autoSpeak', !voiceSettings.autoSpeak)}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] ${
                  voiceSettings.autoSpeak
                    ? 'border-[#84CC16] bg-[#84CC16]'
                    : 'border-[#343A46] bg-[#1E222A]'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full transition-transform ${
                    voiceSettings.autoSpeak
                      ? 'translate-x-6 bg-[#090B08]'
                      : 'translate-x-1 bg-[#A1A1AA]'
                  }`}
                />
              </button>
            </div>
          </section>

          <div className="space-y-3 border-t border-[#23272F] pt-5">
            <div className="text-xs font-medium text-[#E4E4E7]">Context window strategy</div>
            <div className="grid grid-cols-2 gap-1 rounded-lg bg-[#161920] p-1">
              {(
                [
                  { id: 'sliding_window', label: 'Last N messages' },
                  { id: 'char_budget', label: 'Character budget' },
                ] as Array<{ id: ContextStrategy; label: string }>
              ).map((option) => (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => updateField('contextStrategy', option.id)}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                    settings.contextStrategy === option.id
                      ? 'bg-[#23272F] text-[#F4F4F6]'
                      : 'text-[#A1A1AA] hover:text-[#F4F4F6]'
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </div>

            {settings.contextStrategy === 'sliding_window' ? (
              <div>
                <label htmlFor="context-messages-limit" className="block text-xs text-[#A1A1AA]">
                  Messages retained per request (1 – 100)
                </label>
                <input
                  id="context-messages-limit"
                  type="number"
                  min={1}
                  max={100}
                  value={settings.contextWindowMessages}
                  onChange={(e) => {
                    const val = Math.max(1, Math.min(100, Math.round(Number(e.target.value) || 20)));
                    updateField('contextWindowMessages', val);
                  }}
                  className="mt-1.5 w-full rounded-lg border border-[#23272F] bg-[#161920] px-3 py-2 font-mono text-sm text-[#F4F4F6] tabular-nums focus:border-[#84CC16] focus:outline-none"
                />
              </div>
            ) : (
              <div>
                <label htmlFor="context-char-budget" className="block text-xs text-[#A1A1AA]">
                  Maximum history characters (1000 – 100000)
                </label>
                <input
                  id="context-char-budget"
                  type="number"
                  min={1000}
                  max={100000}
                  step={1000}
                  value={settings.contextBudgetChars}
                  onChange={(e) => {
                    const val = Math.max(
                      1000,
                      Math.min(100000, Math.round(Number(e.target.value) || 24000))
                    );
                    updateField('contextBudgetChars', val);
                  }}
                  className="mt-1.5 w-full rounded-lg border border-[#23272F] bg-[#161920] px-3 py-2 font-mono text-sm text-[#F4F4F6] tabular-nums focus:border-[#84CC16] focus:outline-none"
                />
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between border-t border-[#23272F] px-5 py-3.5">
          <button
            type="button"
            onClick={() =>
              onChange({
                ...DEFAULT_MODEL_SETTINGS,
                voice: { ...DEFAULT_VOICE_SETTINGS },
              })
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#23272F] bg-[#161920] px-3 py-2 text-xs font-medium text-[#A1A1AA] hover:text-[#F4F4F6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] whitespace-nowrap shrink-0"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Reset defaults</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            className="inline-flex items-center rounded-lg bg-[#84CC16] px-4 py-2 text-xs font-semibold text-[#090B08] hover:bg-[#A3E635] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A3E635] whitespace-nowrap shrink-0"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
