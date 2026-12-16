import { DEFAULT_MODEL, type RagSourceCitation, type ServerHealth } from '../types/chat';
import { getApiAuthHeaders } from './apiKeyStore';
import type { ApiChatMessage } from './contextWindow';
import { splitThinkBlocks, ThinkTagStreamParser } from '../../shared/thinkParser';

export interface ChatCompletionRequest {
  messages: ApiChatMessage[];
  model: string;
  temperature: number;
  top_p: number;
  max_tokens: number;
  stream: boolean;
  sessionId?: string;
  ragEnabled?: boolean;
}

export interface StreamCallbacks {
  onToken: (token: string) => void;
  onReasoning?: (reasoning: string) => void;
  onSources?: (sources: RagSourceCitation[]) => void;
  onDone: () => void;
  onError: (message: string) => void;
  onAbort?: () => void;
}

function extractTextValue(raw: unknown): string {
  if (typeof raw === 'string') {
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw
      .map((part) => {
        if (typeof part === 'string') return part;
        if (
          part &&
          typeof part === 'object' &&
          'text' in part &&
          typeof (part as { text?: unknown }).text === 'string'
        ) {
          return (part as { text: string }).text;
        }
        return '';
      })
      .join('');
  }
  return '';
}

export async function fetchServerHealth(signal?: AbortSignal): Promise<ServerHealth | null> {
  try {
    const res = await fetch('/api/health', {
      signal,
      headers: {
        ...getApiAuthHeaders(),
      },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<ServerHealth>;
    if (data.status === 'ok' && typeof data.configured === 'boolean') {
      return {
        status: 'ok',
        configured: data.configured,
        serverConfigured:
          typeof data.serverConfigured === 'boolean' ? data.serverConfigured : data.configured,
        defaultModel:
          typeof data.defaultModel === 'string' && data.defaultModel.trim()
            ? data.defaultModel.trim()
            : DEFAULT_MODEL,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function parseErrorMessage(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (!text) {
      return `Request failed with status ${response.status}.`;
    }
    const parsed = JSON.parse(text) as { error?: { message?: string }; message?: string };
    return parsed.error?.message || parsed.message || `Request failed with status ${response.status}.`;
  } catch {
    return `Request failed with status ${response.status}.`;
  }
}

function isAbortSignalOrError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return true;
  }
  if (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  ) {
    return true;
  }
  return false;
}

export async function streamChatCompletion(
  payload: ChatCompletionRequest,
  callbacks: StreamCallbacks,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) {
    callbacks.onAbort?.();
    return;
  }

  let response: Response;
  try {
    response = await fetch('/api/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getApiAuthHeaders(),
      },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (err: unknown) {
    if (isAbortSignalOrError(err, signal)) {
      callbacks.onAbort?.();
      return;
    }
    callbacks.onError('Network error while contacting the backend inference API.');
    return;
  }

  if (!response.ok) {
    if (signal?.aborted) {
      callbacks.onAbort?.();
      return;
    }
    const errMsg = await parseErrorMessage(response);
    if (signal?.aborted) {
      callbacks.onAbort?.();
      return;
    }
    callbacks.onError(errMsg);
    return;
  }

  // Non-streaming JSON mode
  const contentType = response.headers.get('content-type') || '';
  if (!payload.stream || contentType.includes('application/json')) {
    try {
      const data = (await response.json()) as {
        choices?: Array<{
          text?: string | null;
          message?: {
            content?: unknown;
            reasoning_content?: unknown;
            reasoning?: unknown;
            thinking?: unknown;
          };
        }>;
        ragSources?: RagSourceCitation[];
        error?: { message?: string };
      };
      if (signal?.aborted) {
        callbacks.onAbort?.();
        return;
      }
      if (data.error?.message) {
        callbacks.onError(data.error.message);
        return;
      }
      if (Array.isArray(data.ragSources) && data.ragSources.length > 0) {
        callbacks.onSources?.(data.ragSources);
      }
      const firstChoice = data.choices?.[0];
      const message = firstChoice?.message;
      const explicitReasoning =
        extractTextValue(message?.reasoning_content) ||
        extractTextValue(message?.reasoning) ||
        extractTextValue(message?.thinking);
      const rawContent =
        extractTextValue(message?.content) || extractTextValue(firstChoice?.text);
      const split = splitThinkBlocks(rawContent);
      const reasoning = [explicitReasoning, split.reasoning].filter(Boolean).join('\n');
      const content = split.content;

      if (reasoning.trim().length > 0) {
        callbacks.onReasoning?.(reasoning);
      }
      if (content.trim().length > 0) {
        callbacks.onToken(content);
      }
      if (content.trim().length === 0 && reasoning.trim().length === 0) {
        callbacks.onError(
          `Model "${payload.model}" returned no output. Verify the model ID in NVIDIA NIM or adjust max_tokens.`
        );
        return;
      }
      callbacks.onDone();
    } catch (err: unknown) {
      if (isAbortSignalOrError(err, signal)) {
        callbacks.onAbort?.();
        return;
      }
      callbacks.onError('Failed to parse model response JSON.');
    }
    return;
  }

  // Real incremental SSE streaming mode
  if (!response.body) {
    callbacks.onError('Streaming response body is unavailable.');
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const thinkParser = new ThinkTagStreamParser();
  let buffer = '';
  let currentEvent = 'message';
  let dataLines: string[] = [];
  let finished = false;
  let receivedSubstantiveOutput = false;

  const onSignalAbort = () => {
    reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      onSignalAbort();
    } else {
      signal.addEventListener('abort', onSignalAbort, { once: true });
    }
  }

  const emptyStreamMessage = `Model "${payload.model}" returned no output tokens. Try another verified model in Model settings or check NVIDIA NIM availability.`;

  const flushPendingThink = () => {
    const tail = thinkParser.flush();
    if (tail.reasoning.length > 0) {
      if (tail.reasoning.trim().length > 0) {
        receivedSubstantiveOutput = true;
      }
      callbacks.onReasoning?.(tail.reasoning);
    }
    if (tail.content.length > 0) {
      if (tail.content.trim().length > 0) {
        receivedSubstantiveOutput = true;
      }
      callbacks.onToken(tail.content);
    }
  };

  const dispatchEvent = () => {
    if (dataLines.length === 0) {
      currentEvent = 'message';
      return;
    }

    const rawData = dataLines.join('\n').trim();
    const eventType = currentEvent;
    currentEvent = 'message';
    dataLines = [];

    if (!rawData) return;

    if (rawData === '[DONE]') {
      if (!finished) {
        flushPendingThink();
        finished = true;
        if (signal?.aborted) {
          callbacks.onAbort?.();
        } else if (!receivedSubstantiveOutput) {
          callbacks.onError(emptyStreamMessage);
        } else {
          callbacks.onDone();
        }
      }
      return;
    }

    if (eventType === 'error') {
      if (signal?.aborted) {
        finished = true;
        callbacks.onAbort?.();
        return;
      }
      try {
        const parsedErr = JSON.parse(rawData) as { message?: string };
        finished = true;
        callbacks.onError(parsedErr.message || 'Streaming error occurred.');
      } catch {
        finished = true;
        callbacks.onError('Streaming error occurred.');
      }
      return;
    }

    if (eventType === 'sources') {
      try {
        const parsedSources = JSON.parse(rawData) as { sources?: RagSourceCitation[] };
        if (Array.isArray(parsedSources.sources) && parsedSources.sources.length > 0) {
          callbacks.onSources?.(parsedSources.sources);
        }
      } catch {
        // Ignore malformed sources event cleanly
      }
      return;
    }

    try {
      const parsed = JSON.parse(rawData) as {
        choices?: Array<{
          text?: string | null;
          delta?: {
            content?: unknown;
            reasoning_content?: unknown;
            reasoning?: unknown;
            thinking?: unknown;
          };
          message?: {
            content?: unknown;
            reasoning_content?: unknown;
            reasoning?: unknown;
            thinking?: unknown;
          };
        }>;
        error?: { message?: string };
      };

      if (parsed.error?.message) {
        finished = true;
        callbacks.onError(parsed.error.message);
        return;
      }

      const firstChoice = parsed.choices?.[0];
      const delta = firstChoice?.delta;
      const msgFallback = firstChoice?.message;

      const explicitReasoning =
        extractTextValue(delta?.reasoning_content) ||
        extractTextValue(delta?.reasoning) ||
        extractTextValue(delta?.thinking) ||
        extractTextValue(msgFallback?.reasoning_content) ||
        extractTextValue(msgFallback?.reasoning) ||
        extractTextValue(msgFallback?.thinking);
      const rawContent =
        extractTextValue(delta?.content) ||
        extractTextValue(msgFallback?.content) ||
        extractTextValue(firstChoice?.text);

      const split = thinkParser.feed(rawContent);
      const deltaReasoning = explicitReasoning + split.reasoning;
      const deltaContent = split.content;

      if (deltaReasoning.length > 0) {
        if (deltaReasoning.trim().length > 0) {
          receivedSubstantiveOutput = true;
        }
        callbacks.onReasoning?.(deltaReasoning);
      }

      if (deltaContent.length > 0) {
        if (deltaContent.trim().length > 0) {
          receivedSubstantiveOutput = true;
        }
        callbacks.onToken(deltaContent);
      }
    } catch {
      // Ignore incomplete/malformed JSON chunk safely
    }
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.replace(/\r$/, '');
    if (line === '') {
      dispatchEvent();
      return;
    }
    if (line.startsWith(':')) {
      return;
    }
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim() || 'message';
      return;
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  };

  try {
    while (true) {
      if (signal?.aborted) {
        break;
      }
      const { done, value } = await reader.read();
      if (done || signal?.aborted) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        processLine(line);
        newlineIdx = buffer.indexOf('\n');
      }
    }

    if (!signal?.aborted) {
      buffer += decoder.decode();
      if (buffer.length > 0) {
        for (const tailLine of buffer.split('\n')) {
          processLine(tailLine);
        }
      }
      dispatchEvent();
    }

    if (!finished) {
      flushPendingThink();
      finished = true;
      if (signal?.aborted) {
        callbacks.onAbort?.();
      } else if (!receivedSubstantiveOutput) {
        callbacks.onError(emptyStreamMessage);
      } else {
        callbacks.onDone();
      }
    }
  } catch (err: unknown) {
    if (isAbortSignalOrError(err, signal)) {
      if (!finished) {
        flushPendingThink();
        finished = true;
        callbacks.onAbort?.();
      }
      return;
    }
    if (!finished) {
      callbacks.onError('Connection interrupted while streaming response.');
    }
  } finally {
    signal?.removeEventListener('abort', onSignalAbort);
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release errors
    }
  }
}
