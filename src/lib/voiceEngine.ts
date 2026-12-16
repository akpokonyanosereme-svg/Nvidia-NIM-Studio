import { stripThinkBlocks } from '../../shared/thinkParser';
import type { VoiceSettings } from '../types/chat';
import { getApiAuthHeaders } from './apiKeyStore';

export function stripMarkdownForSpeech(rawText: string): string {
  if (!rawText) return '';
  let text = stripThinkBlocks(rawText);
  // Strip [Thinking] blocks if present
  text = text.replace(/\[Thinking\][\s\S]*?\[\/Thinking\]/gi, ' ');
  // Remove fenced code blocks so TTS does not read raw syntax aloud
  text = text.replace(/```[\s\S]*?```/g, ' Code snippet omitted. ');
  // Inline code backticks
  text = text.replace(/`([^`]+)`/g, '$1');
  // Markdown images ![alt](url) -> alt
  text = text.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1');
  // Markdown links [label](url) -> label
  text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  // Headings, blockquotes, list markers
  text = text.replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, '');
  // Bold / italic / strikethrough markers
  text = text.replace(/(\*\*|__|\*|_|~~)/g, '');
  // Collapse whitespace cleanly
  return text.replace(/\s+/g, ' ').trim();
}

export class SpeechSentenceSplitter {
  private buffer = '';

  feed(chunk: string): string[] {
    if (!chunk) return [];
    this.buffer += chunk;
    const sentences: string[] = [];

    // Look for sentence endings or paragraph breaks outside unfinished markdown fences
    while (true) {
      const match = /([.!?](?:\s+|$)|\n{2,})/.exec(this.buffer);
      if (!match || match.index === undefined) break;

      const endIdx = match.index + match[0].length;
      const candidate = this.buffer.slice(0, endIdx).trim();
      this.buffer = this.buffer.slice(endIdx);

      const cleaned = stripMarkdownForSpeech(candidate);
      if (cleaned.length > 0) {
        sentences.push(cleaned);
      }
    }

    return sentences;
  }

  flush(): string[] {
    const tail = stripMarkdownForSpeech(this.buffer);
    this.buffer = '';
    return tail ? [tail] : [];
  }

  reset(): void {
    this.buffer = '';
  }
}

export async function transcribeAudioWithBackend(
  audioBlob: Blob,
  asrModel: string,
  signal?: AbortSignal
): Promise<string | null> {
  try {
    const form = new FormData();
    form.append('audio', audioBlob, 'utterance.webm');
    form.append('model', asrModel);

    const res = await fetch('/api/voice/transcribe', {
      method: 'POST',
      headers: {
        ...getApiAuthHeaders(),
      },
      body: form,
      signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { text?: string };
    return typeof data.text === 'string' && data.text.trim() ? data.text.trim() : null;
  } catch {
    return null;
  }
}

export async function synthesizeSpeechWithBackend(
  text: string,
  voiceSettings: VoiceSettings,
  signal?: AbortSignal
): Promise<Blob | null> {
  if (voiceSettings.voiceProvider === 'browser') {
    return null;
  }
  try {
    const res = await fetch('/api/voice/speak', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getApiAuthHeaders(),
      },
      body: JSON.stringify({
        text,
        model: voiceSettings.ttsModel,
        voice: voiceSettings.voiceName,
        speed: voiceSettings.ttsSpeed,
      }),
      signal,
    });
    if (!res.ok) return null;
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('audio') && !contentType.includes('octet-stream')) {
      return null;
    }
    return await res.blob();
  } catch {
    return null;
  }
}

export type VoiceModeState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'muted';

export interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

export interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0?: SpeechRecognitionAlternativeLike;
}

export interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}

export interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

export function createBrowserSpeechRecognition(): SpeechRecognitionLike | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  const Ctor = win.SpeechRecognition || win.webkitSpeechRecognition;
  if (!Ctor) return null;
  try {
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = 'en-US';
    return rec;
  } catch {
    return null;
  }
}
