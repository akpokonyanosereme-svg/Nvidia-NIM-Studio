import type { Response } from 'express';
import type { ValidatedChatRequest } from './validation.ts';
import { splitThinkBlocks, ThinkTagStreamParser } from '../shared/thinkParser.ts';

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<ResponseLike>;

export interface ResponseLike {
  ok: boolean;
  status: number;
  body: ReadableStream<Uint8Array> | null;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export interface UpstreamErrorMapping {
  httpStatus: number;
  code: string;
  message: string;
}

export function sanitizeSecretStrings(text: string, apiKey?: string): string {
  let sanitized = text;
  if (apiKey && apiKey.length > 4) {
    sanitized = sanitized.split(apiKey).join('[REDACTED]');
  }
  sanitized = sanitized.replace(/nvapi-[A-Za-z0-9_-]{8,}/g, '[REDACTED]');
  sanitized = sanitized.replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer [REDACTED]');
  return sanitized;
}

export function mapUpstreamError(status: number, rawDetail?: string, apiKey?: string): UpstreamErrorMapping {
  const safeDetail = rawDetail ? sanitizeSecretStrings(rawDetail, apiKey).slice(0, 220) : '';

  if (status === 401) {
    return {
      httpStatus: 401,
      code: 'INVALID_API_KEY',
      message: 'Authentication failed with NVIDIA NIM. Verify the server NVIDIA_API_KEY configuration.',
    };
  }
  if (status === 403) {
    return {
      httpStatus: 403,
      code: 'UPSTREAM_FORBIDDEN',
      message: 'Access denied by NVIDIA NIM for the requested model or API key.',
    };
  }
  if (status === 429) {
    return {
      httpStatus: 429,
      code: 'UPSTREAM_RATE_LIMITED',
      message: 'NVIDIA NIM rate limit reached. Please wait a moment and try again.',
    };
  }
  if (status === 404 || status === 410) {
    return {
      httpStatus: 502,
      code: 'UPSTREAM_MODEL_UNAVAILABLE',
      message: safeDetail
        ? `Requested NVIDIA NIM model is unavailable: ${safeDetail}`
        : 'The requested NVIDIA NIM model is unavailable or retired.',
    };
  }
  if (status >= 400 && status < 500) {
    return {
      httpStatus: 502,
      code: 'UPSTREAM_REJECTED_REQUEST',
      message: safeDetail
        ? `NVIDIA NIM rejected the request: ${safeDetail}`
        : 'NVIDIA NIM rejected the request parameters or model name.',
    };
  }
  if (status >= 500) {
    return {
      httpStatus: 503,
      code: 'UPSTREAM_UNAVAILABLE',
      message: 'NVIDIA NIM inference service is temporarily unavailable. Please try again.',
    };
  }
  return {
    httpStatus: 502,
    code: 'UPSTREAM_ERROR',
    message: 'Unexpected error communicating with NVIDIA NIM.',
  };
}

function writeSseErrorAndClose(res: Response, code: string, message: string): void {
  if (!res.writableEnded) {
    const payload = JSON.stringify({ code, message });
    res.write(`event: error\ndata: ${payload}\n\n`);
    res.end();
  }
}

export interface RagSourceCitationPayload {
  docId: string;
  fileName: string;
  relativePath: string;
  chunkIndex: number;
  excerpt: string;
  score: number;
  method: 'embeddings' | 'bm25';
}

export interface StreamUpstreamOptions {
  baseUrl: string;
  apiKey: string;
  payload: ValidatedChatRequest;
  timeoutMs: number;
  ttfbTimeoutMs?: number;
  clientSignal: AbortSignal;
  fetchImpl: FetchFn;
  res: Response;
  ragSources?: RagSourceCitationPayload[];
}

export async function forwardNvidiaChatRequest(options: StreamUpstreamOptions): Promise<void> {
  const {
    baseUrl,
    apiKey,
    payload,
    timeoutMs,
    ttfbTimeoutMs,
    clientSignal,
    fetchImpl,
    res,
    ragSources,
  } = options;
  const endpoint = `${baseUrl}/chat/completions`;
  const effectiveTtfbMs = Math.min(ttfbTimeoutMs ?? 15_000, timeoutMs);

  const upstreamController = new AbortController();
  let timedOut = false;
  let ttfbTimedOut = false;
  let clientAborted = false;

  const onClientAbort = () => {
    clientAborted = true;
    upstreamController.abort();
  };

  if (clientSignal.aborted) {
    if (!res.writableEnded) {
      res.end();
    }
    return;
  }
  clientSignal.addEventListener('abort', onClientAbort, { once: true });

  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    upstreamController.abort();
  }, timeoutMs);

  let ttfbCleared = false;
  const ttfbHandle = setTimeout(() => {
    ttfbTimedOut = true;
    timedOut = true;
    upstreamController.abort();
  }, effectiveTtfbMs);

  const clearTtfbTimer = () => {
    if (!ttfbCleared) {
      ttfbCleared = true;
      clearTimeout(ttfbHandle);
    }
  };

  try {
    const upstreamResponse = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        Accept: payload.stream ? 'text/event-stream' : 'application/json',
      },
      body: JSON.stringify({
        model: payload.model,
        messages: payload.messages,
        temperature: payload.temperature,
        top_p: payload.top_p,
        max_tokens: payload.max_tokens,
        stream: payload.stream,
      }),
      signal: upstreamController.signal,
    });

    if (!upstreamResponse.ok) {
      let detail = '';
      try {
        const text = await upstreamResponse.text();
        clearTtfbTimer();
        if (text) {
          try {
            const parsed = JSON.parse(text) as { error?: { message?: string }; detail?: string; message?: string };
            detail = parsed.error?.message || parsed.detail || parsed.message || '';
          } catch {
            detail = '';
          }
        }
      } catch {
        clearTtfbTimer();
        detail = '';
      }

      const mapped = mapUpstreamError(upstreamResponse.status, detail, apiKey);
      res.status(mapped.httpStatus).json({
        error: {
          code: mapped.code,
          message: mapped.message,
        },
      });
      return;
    }

    const extractTextValue = (raw: unknown): string => {
      if (typeof raw === 'string') {
        return raw;
      }
      if (Array.isArray(raw)) {
        return raw
          .map((part) => {
            if (typeof part === 'string') return part;
            if (part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string') {
              return (part as { text: string }).text;
            }
            return '';
          })
          .join('');
      }
      return '';
    };

    if (!payload.stream) {
      const jsonBody = (await upstreamResponse.json()) as {
        choices?: Array<{
          text?: string | null;
          message?: {
            content?: unknown;
            reasoning_content?: unknown;
            reasoning?: unknown;
            thinking?: unknown;
            role?: string;
          };
        }>;
      };
      clearTtfbTimer();
      const firstChoice = jsonBody.choices?.[0];
      const firstMessage = firstChoice?.message;
      const rawContentText = extractTextValue(firstMessage?.content) || extractTextValue(firstChoice?.text);
      const explicitReasoningText =
        extractTextValue(firstMessage?.reasoning_content) ||
        extractTextValue(firstMessage?.reasoning) ||
        extractTextValue(firstMessage?.thinking);

      const split = splitThinkBlocks(rawContentText);
      const contentText = split.content;
      const reasoningText = [explicitReasoningText, split.reasoning].filter(Boolean).join('\n');

      if (contentText.trim().length === 0 && reasoningText.trim().length === 0) {
        res.status(502).json({
          error: {
            code: 'EMPTY_MODEL_OUTPUT',
            message: `Model "${payload.model}" returned no output. Verify the model ID in NVIDIA NIM or switch models in Model settings.`,
          },
        });
        return;
      }

      if (firstMessage) {
        firstMessage.content = contentText;
        if (reasoningText) {
          firstMessage.reasoning_content = reasoningText;
        }
      }

      const responsePayload =
        ragSources && ragSources.length > 0 ? { ...jsonBody, ragSources } : jsonBody;
      res.status(200).json(responsePayload);
      return;
    }

    if (!upstreamResponse.body) {
      clearTtfbTimer();
      res.status(502).json({
        error: {
          code: 'EMPTY_UPSTREAM_STREAM',
          message: 'NVIDIA NIM returned an empty response stream.',
        },
      });
      return;
    }

    const reader = upstreamResponse.body.getReader();
    const decoder = new TextDecoder();
    const thinkParser = new ThinkTagStreamParser();
    let buffer = '';
    let sentDone = false;
    let sentError = false;
    let hasSubstantiveOutput = false;
    let lastModel: string | undefined;

    const emptyOutputMessage = `Model "${payload.model}" returned no output tokens. Try switching to another verified model in Model settings or adjusting max_tokens.`;

    const flushPendingThinkBuffer = () => {
      const tail = thinkParser.flush();
      if (tail.content.trim().length > 0 || tail.reasoning.trim().length > 0) {
        hasSubstantiveOutput = true;
      }
      if ((tail.content.length > 0 || tail.reasoning.length > 0) && !res.writableEnded) {
        const tailEvent = {
          model: lastModel,
          choices: [
            {
              delta: {
                content: tail.content,
                ...(tail.reasoning.length > 0 ? { reasoning_content: tail.reasoning } : {}),
              },
              finish_reason: null,
            },
          ],
        };
        res.write(`data: ${JSON.stringify(tailEvent)}\n\n`);
      }
    };

    const processLine = (rawLine: string) => {
      const line = rawLine.replace(/\r$/, '');
      if (line === '') {
        return;
      }
      if (line.startsWith(':')) {
        return;
      }
      if (!line.startsWith('data:')) {
        return;
      }

      const dataStr = line.slice(5).trim();
      if (!dataStr) {
        return;
      }

      if (dataStr === '[DONE]') {
        if (!sentDone && !sentError && !res.writableEnded) {
          flushPendingThinkBuffer();
          if (!hasSubstantiveOutput) {
            writeSseErrorAndClose(res, 'EMPTY_MODEL_OUTPUT', emptyOutputMessage);
            sentError = true;
          } else {
            res.write('data: [DONE]\n\n');
          }
          sentDone = true;
        }
        return;
      }

      try {
        const parsed = JSON.parse(dataStr) as {
          error?: { message?: string; code?: string };
          detail?: string;
          message?: string;
          choices?: Array<{
            text?: string | null;
            delta?: {
              content?: unknown;
              reasoning_content?: unknown;
              reasoning?: unknown;
              thinking?: unknown;
              role?: string;
            };
            message?: {
              content?: unknown;
              reasoning_content?: unknown;
              reasoning?: unknown;
              thinking?: unknown;
              role?: string;
            };
            finish_reason?: string | null;
          }>;
          model?: string;
        };

        if (parsed.model) {
          lastModel = parsed.model;
        }

        if (parsed.error || (!parsed.choices && (parsed.detail || parsed.message))) {
          const msg = sanitizeSecretStrings(
            parsed.error?.message || parsed.detail || parsed.message || 'Upstream streaming error occurred.',
            apiKey
          );
          writeSseErrorAndClose(res, 'UPSTREAM_STREAM_ERROR', msg);
          sentDone = true;
          sentError = true;
          return;
        }

        const firstChoice = parsed.choices?.[0];
        const rawDeltaContent =
          extractTextValue(firstChoice?.delta?.content) ||
          extractTextValue(firstChoice?.message?.content) ||
          extractTextValue(firstChoice?.text);
        const explicitReasoning =
          extractTextValue(firstChoice?.delta?.reasoning_content) ||
          extractTextValue(firstChoice?.delta?.reasoning) ||
          extractTextValue(firstChoice?.delta?.thinking) ||
          extractTextValue(firstChoice?.message?.reasoning_content) ||
          extractTextValue(firstChoice?.message?.reasoning) ||
          extractTextValue(firstChoice?.message?.thinking);

        const splitChunk = thinkParser.feed(rawDeltaContent);
        let deltaContent = splitChunk.content;
        let deltaReasoning = explicitReasoning + splitChunk.reasoning;

        if (firstChoice?.finish_reason) {
          const tail = thinkParser.flush();
          deltaContent += tail.content;
          deltaReasoning += tail.reasoning;
        }

        if (deltaContent.trim().length > 0 || deltaReasoning.trim().length > 0) {
          hasSubstantiveOutput = true;
        }

        const safeEvent = {
          model: parsed.model,
          choices: firstChoice
            ? [
                {
                  delta: {
                    content: deltaContent,
                    ...(deltaReasoning.length > 0 ? { reasoning_content: deltaReasoning } : {}),
                    role: firstChoice.delta?.role ?? firstChoice.message?.role,
                  },
                  finish_reason: firstChoice.finish_reason ?? null,
                },
              ]
            : [],
        };

        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify(safeEvent)}\n\n`);
        }
      } catch {
        // Ignore malformed partial SSE JSON lines cleanly without crashing stream
      }
    };

    const feedChunk = (value: Uint8Array) => {
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        processLine(line);
        newlineIdx = buffer.indexOf('\n');
      }
    };

    const cancelReaderOnAbort = () => {
      reader.cancel().catch(() => {});
    };
    upstreamController.signal.addEventListener('abort', cancelReaderOnAbort, { once: true });

    try {
      // Wait for first chunk within the TTFB timeout before opening the SSE response
      const firstRead = await reader.read();
      clearTtfbTimer();

      if (clientAborted) {
        return;
      }

      if (firstRead.done) {
        res.status(502).json({
          error: {
            code: 'EMPTY_MODEL_OUTPUT',
            message: emptyOutputMessage,
          },
        });
        return;
      }

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      if (typeof res.flushHeaders === 'function') {
        res.flushHeaders();
      }

      if (ragSources && ragSources.length > 0 && !res.writableEnded) {
        res.write(`event: sources\ndata: ${JSON.stringify({ sources: ragSources })}\n\n`);
      }

      feedChunk(firstRead.value);

      while (true) {
        if (clientAborted || res.writableEnded) {
          break;
        }
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (clientAborted || res.writableEnded) {
          break;
        }
        feedChunk(value);
      }

      const remaining = buffer + decoder.decode();
      if (remaining.trim().length > 0 && !clientAborted && !res.writableEnded) {
        for (const tailLine of remaining.split('\n')) {
          processLine(tailLine);
        }
      }

      if (!sentDone && !sentError && !clientAborted && !res.writableEnded) {
        flushPendingThinkBuffer();
        if (!hasSubstantiveOutput) {
          writeSseErrorAndClose(res, 'EMPTY_MODEL_OUTPUT', emptyOutputMessage);
          sentError = true;
        } else {
          res.write('data: [DONE]\n\n');
        }
        sentDone = true;
      }
      if (!res.writableEnded) {
        res.end();
      }
    } finally {
      upstreamController.signal.removeEventListener('abort', cancelReaderOnAbort);
      if (clientAborted || res.writableEnded) {
        await reader.cancel().catch(() => {});
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore lock release errors
      }
    }
  } catch (err: unknown) {
    clearTtfbTimer();
    if (clientAborted) {
      if (!res.writableEnded) {
        res.end();
      }
      return;
    }

    const isAbortOrTimeout =
      timedOut || ttfbTimedOut || (err instanceof Error && err.name === 'AbortError');
    const code = isAbortOrTimeout ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_NETWORK_ERROR';
    const ttfbSeconds = Math.max(1, Math.round(effectiveTtfbMs / 1000));
    const message = ttfbTimedOut
      ? `Model "${payload.model}" did not respond within ${ttfbSeconds}s (TTFB timeout). Switch to a faster model such as qwen/qwen4-35b-a3b in Model settings and try again.`
      : isAbortOrTimeout
        ? 'The request to NVIDIA NIM timed out. Please try again or switch models in Model settings.'
        : 'Unable to reach NVIDIA NIM inference service.';

    if (res.headersSent) {
      writeSseErrorAndClose(res, code, message);
    } else {
      res.status(isAbortOrTimeout ? 504 : 503).json({
        error: { code, message },
      });
    }
  } finally {
    clearTtfbTimer();
    clearTimeout(timeoutHandle);
    clientSignal.removeEventListener('abort', onClientAbort);
  }
}
