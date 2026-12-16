import { mapUpstreamError, sanitizeSecretStrings, type FetchFn } from './nvidia.ts';

export const DEFAULT_ASR_MODEL = 'nvidia/parakeet-ctc-1.1b-asr';
export const DEFAULT_TTS_MODEL = 'nvidia/fastpitch-hifigan-tts';
export const MAX_VOICE_AUDIO_BYTES = 12 * 1024 * 1024;

export interface TranscribeOptions {
  baseUrl: string;
  apiKey: string;
  audioBuffer: Buffer;
  fileName: string;
  mimeType: string;
  model?: string;
  fetchImpl: FetchFn;
  signal?: AbortSignal;
}

export async function forwardTranscribeRequest(
  options: TranscribeOptions
): Promise<{ status: number; body: Record<string, unknown> }> {
  const {
    baseUrl,
    apiKey,
    audioBuffer,
    fileName,
    mimeType,
    model = DEFAULT_ASR_MODEL,
    fetchImpl,
    signal,
  } = options;

  const form = new FormData();
  const blob = new Blob([new Uint8Array(audioBuffer)], {
    type: mimeType || 'audio/webm',
  });
  form.append('file', blob, fileName || 'recording.webm');
  form.append('model', model);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await fetchImpl(`${baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      body: form as unknown as BodyInit,
      signal: controller.signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const mapped = mapUpstreamError(res.status, text, apiKey);
      return {
        status: mapped.httpStatus,
        body: {
          error: {
            code: mapped.code,
            message: mapped.message,
          },
        },
      };
    }

    const parsed = (await res.json()) as { text?: string; transcript?: string };
    const transcript = (parsed.text ?? parsed.transcript ?? '').trim();
    return {
      status: 200,
      body: {
        text: transcript,
        provider: 'nvidia_nim',
      },
    };
  } catch (err: unknown) {
    const isTimeout = err instanceof Error && err.name === 'AbortError';
    return {
      status: isTimeout ? 504 : 502,
      body: {
        error: {
          code: isTimeout ? 'ASR_TIMEOUT' : 'ASR_UNAVAILABLE',
          message: sanitizeSecretStrings(
            isTimeout
              ? 'NVIDIA NIM transcription timed out.'
              : 'NVIDIA NIM transcription service is unavailable.',
            apiKey
          ),
        },
      },
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
  }
}

export interface SpeakOptions {
  baseUrl: string;
  apiKey: string;
  text: string;
  model?: string;
  voice?: string;
  speed?: number;
  fetchImpl: FetchFn;
  signal?: AbortSignal;
}

export interface SpeakResult {
  status: number;
  contentType?: string;
  audioBuffer?: Buffer;
  errorBody?: Record<string, unknown>;
}

export async function forwardSpeakRequest(options: SpeakOptions): Promise<SpeakResult> {
  const {
    baseUrl,
    apiKey,
    text,
    model = DEFAULT_TTS_MODEL,
    voice = 'English-US.Female-1',
    speed = 1.0,
    fetchImpl,
    signal,
  } = options;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await fetchImpl(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        input: text,
        voice,
        speed,
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      const mapped = mapUpstreamError(res.status, detail, apiKey);
      return {
        status: mapped.httpStatus,
        errorBody: {
          error: {
            code: mapped.code,
            message: mapped.message,
          },
        },
      };
    }

    const rawResponse = res as unknown as {
      arrayBuffer?: () => Promise<ArrayBuffer>;
      headers?: { get?: (name: string) => string | null };
    };
    const contentType = rawResponse.headers?.get?.('content-type') || 'audio/wav';
    if (typeof rawResponse.arrayBuffer === 'function') {
      const ab = await rawResponse.arrayBuffer();
      return {
        status: 200,
        contentType,
        audioBuffer: Buffer.from(ab),
      };
    }
    const textFallback = await res.text();
    return {
      status: 200,
      contentType,
      audioBuffer: Buffer.from(textFallback, 'binary'),
    };
  } catch (err: unknown) {
    const isTimeout = err instanceof Error && err.name === 'AbortError';
    return {
      status: isTimeout ? 504 : 502,
      errorBody: {
        error: {
          code: isTimeout ? 'TTS_TIMEOUT' : 'TTS_UNAVAILABLE',
          message: sanitizeSecretStrings(
            isTimeout
              ? 'NVIDIA NIM speech synthesis timed out.'
              : 'NVIDIA NIM speech synthesis service is unavailable.',
            apiKey
          ),
        },
      },
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
  }
}
