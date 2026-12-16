import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { zipSync, gzipSync, strToU8 } from 'fflate';
import * as XLSX from 'xlsx';
import { createApp } from '../server/app.ts';
import { validateServerConfig, type ServerConfig } from '../server/config.ts';
import { SlidingWindowRateLimiter } from '../server/rateLimit.ts';
import {
  chunkText,
  cleanHtmlForRag,
  extractTextFromBuffer,
  MAX_CHUNKS_PER_FILE,
  sanitizeRelativePath,
} from '../server/rag/chunker.ts';
import { indexChunkEmbeddings } from '../server/rag/retrieval.ts';
import { RagStore, type StoredRagChunk } from '../server/rag/store.ts';
import { WorkspaceStore } from '../server/workspaceStore.ts';
import { extractArchiveBuffer } from '../shared/archiveExtractor.ts';
import type { FetchFn, ResponseLike } from '../server/nvidia.ts';

function makeConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 3000,
    nvidiaApiKey: 'nvapi-test-secret-key-123456',
    nvidiaBaseUrl: 'https://integrate.api.nvidia.com/v1',
    nvidiaModel: 'meta/llama-3.1-8b-instruct',
    nvidiaEmbedModel: 'nvidia/llama-3.2-nv-embedqa-1b-v1',
    isConfigured: true,
    allowedOrigins: new Set(['http://localhost:3000']),
    requestTimeoutMs: 5000,
    ttfbTimeoutMs: 5000,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 20,
    ...overrides,
  };
}

function makeSseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

function makeJsonResponse(status: number, body: unknown): ResponseLike {
  const serialized = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    body: null,
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    text: async () => serialized,
  };
}

describe('Environment and startup validation', () => {
  it('flags missing NVIDIA_API_KEY without exposing secrets and validates defaults', () => {
    const result = validateServerConfig({
      NVIDIA_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    });
    expect(result.errors).toHaveLength(0);
    expect(result.config.isConfigured).toBe(false);
    expect(result.config.nvidiaModel).toBe('qwen/qwen4-35b-a3b');
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it('ignores container PORT=8080 in dev mode, strips quotes, and falls back from slow legacy NVIDIA_MODEL defaults', () => {
    const quoted = validateServerConfig({
      NODE_ENV: 'development',
      PORT: '8080',
      NVIDIA_API_KEY: '"nvapi-quoted-key-123"',
      NVIDIA_MODEL: "'nvidia/nemotron-3.5-lightning-30b-a3b'",
    });
    expect(quoted.errors).toHaveLength(0);
    expect(quoted.config.port).toBe(3000);
    expect(quoted.config.isConfigured).toBe(true);
    expect(quoted.config.nvidiaApiKey).toBe('nvapi-quoted-key-123');
    expect(quoted.config.nvidiaModel).toBe('nvidia/nemotron-3.5-lightning-30b-a3b');
    expect(quoted.config.ttfbTimeoutMs).toBe(15_000);

    const legacy = validateServerConfig({
      NVIDIA_API_KEY: 'nvapi-test-key',
      NVIDIA_MODEL: 'z-ai/glm-5.3-flash',
    });
    expect(legacy.config.nvidiaModel).toBe('qwen/qwen4-35b-a3b');
    expect(legacy.warnings.some((w) => w.includes('z-ai/glm-5.3-flash'))).toBe(true);
  });

  it('rejects non-HTTPS upstream URLs on non-localhost hosts', () => {
    const result = validateServerConfig({
      NVIDIA_API_KEY: 'nvapi-test-key',
      NVIDIA_BASE_URL: 'http://integrate.api.nvidia.com/v1',
    });
    expect(result.errors.some((e) => e.includes('HTTPS'))).toBe(true);
  });
});

describe('POST /api/chat backend behavior and security', () => {
  it('succeeds on valid non-streaming NVIDIA API request and preserves conversation context', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const mockFetch: FetchFn = async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers as Record<string, string>) ?? {};
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return makeJsonResponse(200, {
        id: 'chatcmpl-123',
        choices: [{ message: { role: 'assistant', content: 'Context acknowledged.' } }],
      });
    };

    const app = createApp({ config: makeConfig(), fetchImpl: mockFetch });
    const res = await request(app)
      .post('/api/chat')
      .send({
        stream: false,
        messages: [
          { role: 'system', content: 'Be concise.' },
          { role: 'user', content: 'My project is Orion.' },
          { role: 'assistant', content: 'Got it.' },
          { role: 'user', content: 'What is my project name?' },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe('Context acknowledged.');
    expect(capturedUrl).toBe('https://integrate.api.nvidia.com/v1/chat/completions');
    expect(capturedHeaders.Authorization).toBe('Bearer nvapi-test-secret-key-123456');
    expect(capturedBody.model).toBe('meta/llama-3.1-8b-instruct');
    expect(capturedBody.temperature).toBe(0.5);
    expect(capturedBody.top_p).toBe(1);
    expect(capturedBody.max_tokens).toBe(4096);
    expect(Array.isArray(capturedBody.messages)).toBe(true);
    expect((capturedBody.messages as Array<{ content: string }>).map((m) => m.content)).toEqual([
      'Be concise.',
      'My project is Orion.',
      'Got it.',
      'What is my project name?',
    ]);
  });

  it('streams SSE chunks incrementally including split JSON chunks and [DONE] termination', async () => {
    const mockFetch: FetchFn = async () => ({
      ok: true,
      status: 200,
      body: makeSseStream([
        'data: {"model":"meta/llama-3.1-8b-instruct","choices":[{"delta":{"content":"Hel"}}]}\n\n',
        'data: {"model":"meta/llama-3.1-8b-instruct","choices":[{"delta":{"content":',
        '"lo world"}}]}\n\ndata: [DONE]\n\n',
      ]),
      json: async () => ({}),
      text: async () => '',
    });

    const app = createApp({ config: makeConfig(), fetchImpl: mockFetch });
    const res = await request(app)
      .post('/api/chat')
      .send({
        stream: true,
        messages: [{ role: 'user', content: 'Say hello world' }],
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.text).toContain('"content":"Hel"');
    expect(res.text).toContain('"content":"lo world"');
    expect(res.text).toContain('data: [DONE]');
  });

  it('forwards delta.reasoning_content in streaming mode and message.reasoning_content in non-streaming mode', async () => {
    const streamFetch: FetchFn = async () => ({
      ok: true,
      status: 200,
      body: makeSseStream([
        'data: {"model":"z-ai/glm4.7","choices":[{"delta":{"reasoning_content":"Thinking step 1..."}}]}\n\n',
        'data: {"model":"z-ai/glm4.7","choices":[{"delta":{"content":"Final answer."}}]}\n\n',
        'data: [DONE]\n\n',
      ]),
      json: async () => ({}),
      text: async () => '',
    });

    const streamApp = createApp({ config: makeConfig(), fetchImpl: streamFetch });
    const streamRes = await request(streamApp)
      .post('/api/chat')
      .send({
        stream: true,
        model: 'z-ai/glm4.7',
        messages: [{ role: 'user', content: 'Solve this' }],
      });

    expect(streamRes.status).toBe(200);
    expect(streamRes.text).toContain('"reasoning_content":"Thinking step 1..."');
    expect(streamRes.text).toContain('"content":"Final answer."');
    expect(streamRes.text).toContain('data: [DONE]');

    const jsonFetch: FetchFn = async () =>
      makeJsonResponse(200, {
        choices: [{ message: { role: 'assistant', content: null, reasoning_content: 'Reasoning only output' } }],
      });

    const jsonApp = createApp({ config: makeConfig(), fetchImpl: jsonFetch });
    const jsonRes = await request(jsonApp)
      .post('/api/chat')
      .send({
        stream: false,
        model: 'z-ai/glm4.7',
        messages: [{ role: 'user', content: 'Solve this' }],
      });

    expect(jsonRes.status).toBe(200);
    expect(jsonRes.body.choices[0].message.reasoning_content).toBe('Reasoning only output');
  });

  it('emits an explicit SSE error event when NVIDIA finishes with zero or whitespace-only content tokens', async () => {
    const mockFetch: FetchFn = async () => ({
      ok: true,
      status: 200,
      body: makeSseStream([
        'data: {"model":"z-ai/glm-5.3-flash","choices":[{"delta":{"role":"assistant","content":"   \\n"}}]}\n\n',
        'data: [DONE]\n\n',
      ]),
      json: async () => ({}),
      text: async () => '',
    });

    const app = createApp({ config: makeConfig(), fetchImpl: mockFetch });
    const res = await request(app)
      .post('/api/chat')
      .send({
        stream: true,
        model: 'z-ai/glm-5.3-flash',
        messages: [{ role: 'user', content: 'Hello' }],
      });

    expect(res.status).toBe(200);
    expect(res.text).toContain('event: error');
    expect(res.text).toContain('EMPTY_MODEL_OUTPUT');
    expect(res.text).toContain('Model settings');
    expect(res.text).not.toContain('data: [DONE]');
  });

  it('normalizes delta.reasoning aliases and maps upstream 410 EOL errors cleanly', async () => {
    const aliasFetch: FetchFn = async () => ({
      ok: true,
      status: 200,
      body: makeSseStream([
        'data: {"model":"z-ai/glm-5.3-flash","choices":[{"delta":{"reasoning":"Step A"}}]}\n\n',
        'data: {"model":"z-ai/glm-5.3-flash","choices":[{"delta":{"content":[{"type":"text","text":"Final"}]}}]}\n\n',
        'data: [DONE]\n\n',
      ]),
      json: async () => ({}),
      text: async () => '',
    });

    const aliasApp = createApp({ config: makeConfig(), fetchImpl: aliasFetch });
    const aliasRes = await request(aliasApp)
      .post('/api/chat')
      .send({
        stream: true,
        model: 'z-ai/glm-5.3-flash',
        messages: [{ role: 'user', content: 'Hi' }],
      });
    expect(aliasRes.status).toBe(200);
    expect(aliasRes.text).toContain('"reasoning_content":"Step A"');
    expect(aliasRes.text).toContain('"content":"Final"');

    const eolFetch: FetchFn = async () =>
      makeJsonResponse(410, {
        detail: "The model 'meta/llama-3.1-8b-instruct' has reached its end of life.",
      });
    const eolApp = createApp({ config: makeConfig(), fetchImpl: eolFetch });
    const eolRes = await request(eolApp)
      .post('/api/chat')
      .send({
        stream: false,
        model: 'meta/llama-3.1-8b-instruct',
        messages: [{ role: 'user', content: 'Hi' }],
      });
    expect(eolRes.status).toBe(502);
    expect(eolRes.body.error.code).toBe('UPSTREAM_MODEL_UNAVAILABLE');
    expect(eolRes.body.error.message).toContain('end of life');
  });

  it('returns 503 when NVIDIA_API_KEY is missing', async () => {
    const app = createApp({
      config: makeConfig({ nvidiaApiKey: '', isConfigured: false }),
    });

    const res = await request(app)
      .post('/api/chat')
      .send({ messages: [{ role: 'user', content: 'Hello' }] });

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('API_KEY_MISSING');
  });

  it('maps upstream 401 invalid API key cleanly without leaking credentials', async () => {
    const secret = 'nvapi-super-secret-value-999';
    const mockFetch: FetchFn = async () =>
      makeJsonResponse(401, {
        error: { message: `Invalid token Bearer ${secret}` },
      });

    const app = createApp({
      config: makeConfig({ nvidiaApiKey: secret }),
      fetchImpl: mockFetch,
    });

    const res = await request(app)
      .post('/api/chat')
      .send({ messages: [{ role: 'user', content: 'Hello' }] });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_API_KEY');
    expect(JSON.stringify(res.body)).not.toContain(secret);
  });

  it('enforces backend rate limiting and sets Retry-After header', async () => {
    const mockFetch: FetchFn = async () =>
      makeJsonResponse(200, { choices: [{ message: { content: 'ok' } }] });

    const limiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 2 });
    const app = createApp({
      config: makeConfig(),
      fetchImpl: mockFetch,
      rateLimiter: limiter,
    });

    const first = await request(app)
      .post('/api/chat')
      .send({ stream: false, messages: [{ role: 'user', content: '1' }] });
    const second = await request(app)
      .post('/api/chat')
      .send({ stream: false, messages: [{ role: 'user', content: '2' }] });
    const third = await request(app)
      .post('/api/chat')
      .send({ stream: false, messages: [{ role: 'user', content: '3' }] });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(third.headers['retry-after']).toBeDefined();
  });

  it('returns 504 on upstream TTFB timeout when first byte stalls after headers', async () => {
    const mockFetch: FetchFn = (_input, init) =>
      Promise.resolve({
        ok: true,
        status: 200,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => {
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              controller.error(err);
            });
          },
        }),
        json: async () => ({}),
        text: async () => '',
      });

    const app = createApp({
      config: makeConfig({ requestTimeoutMs: 5000, ttfbTimeoutMs: 35 }),
      fetchImpl: mockFetch,
    });

    const res = await request(app)
      .post('/api/chat')
      .send({ model: 'z-ai/glm-5.3-flash', messages: [{ role: 'user', content: 'Timeout test' }] });

    expect(res.status).toBe(504);
    expect(res.body.error.code).toBe('UPSTREAM_TIMEOUT');
    expect(res.body.error.message).toContain('TTFB timeout');
    expect(res.body.error.message).toContain('Switch to a faster model');
  });

  it('returns 504 on upstream request timeout', async () => {
    const mockFetch: FetchFn = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });

    const app = createApp({
      config: makeConfig({ requestTimeoutMs: 40 }),
      fetchImpl: mockFetch,
    });

    const res = await request(app)
      .post('/api/chat')
      .send({ messages: [{ role: 'user', content: 'Timeout test' }] });

    expect(res.status).toBe(504);
    expect(res.body.error.code).toBe('UPSTREAM_TIMEOUT');
  });

  it('handles NVIDIA service unavailable (503) gracefully', async () => {
    const mockFetch: FetchFn = async () =>
      makeJsonResponse(503, { error: { message: 'Service temporarily down' } });

    const app = createApp({ config: makeConfig(), fetchImpl: mockFetch });
    const res = await request(app)
      .post('/api/chat')
      .send({ messages: [{ role: 'user', content: 'Hello' }] });

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('UPSTREAM_UNAVAILABLE');
  });

  it('rejects invalid message format and out-of-range settings with 400', async () => {
    const app = createApp({ config: makeConfig() });

    const emptyMsgs = await request(app).post('/api/chat').send({ messages: [] });
    expect(emptyMsgs.status).toBe(400);
    expect(emptyMsgs.body.error.code).toBe('VALIDATION_ERROR');

    const badRole = await request(app)
      .post('/api/chat')
      .send({ messages: [{ role: 'admin', content: 'hack' }] });
    expect(badRole.status).toBe(400);

    const noUserMessage = await request(app)
      .post('/api/chat')
      .send({ messages: [{ role: 'assistant', content: 'orphan' }] });
    expect(noUserMessage.status).toBe(400);

    const badTemp = await request(app)
      .post('/api/chat')
      .send({
        messages: [{ role: 'user', content: 'hi' }],
        temperature: 5,
      });
    expect(badTemp.status).toBe(400);
  });

  it('enforces strict CORS origin allowlisting', async () => {
    const app = createApp({ config: makeConfig() });

    const blocked = await request(app)
      .get('/api/health')
      .set('Origin', 'https://untrusted-site.example');
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('CORS_FORBIDDEN');

    const allowed = await request(app)
      .get('/api/health')
      .set('Origin', 'http://localhost:3000');
    expect(allowed.status).toBe(200);
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:3000');
  });

  it('aborts upstream NVIDIA NIM fetch and cancels upstream stream when client disconnects mid-stream', async () => {
    const encoder = new TextEncoder();
    let upstreamAborted = false;
    let upstreamCancelled = false;
    let upstreamStarted!: () => void;
    const upstreamReady = new Promise<void>((resolve) => {
      upstreamStarted = resolve;
    });

    const mockFetch: FetchFn = (_input, init) => {
      init?.signal?.addEventListener('abort', () => {
        upstreamAborted = true;
      });

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"model":"qwen/qwen4-35b-a3b","choices":[{"delta":{"content":"First chunk"}}]}\n\n'
            )
          );
          upstreamStarted();
        },
        cancel() {
          upstreamCancelled = true;
        },
      });

      return Promise.resolve({
        ok: true,
        status: 200,
        body,
        json: async () => ({}),
        text: async () => '',
      });
    };

    const app = createApp({ config: makeConfig(), fetchImpl: mockFetch });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const clientAbort = new AbortController();
      const response = await fetch(`http://127.0.0.1:${port}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stream: true,
          messages: [{ role: 'user', content: 'Stream until client aborts' }],
        }),
        signal: clientAbort.signal,
      });

      expect(response.status).toBe(200);
      await upstreamReady;
      const reader = response.body!.getReader();
      const firstChunk = await reader.read();
      expect(new TextDecoder().decode(firstChunk.value)).toContain('First chunk');

      // Abort the HTTP connection like clicking Stop generating
      clientAbort.abort();
      await reader.cancel().catch(() => {});

      await expect
        .poll(() => upstreamAborted && upstreamCancelled, { timeout: 2000 })
        .toBe(true);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Local RAG ingestion, retrieval, and security', () => {
  it('chunks text with configurable overlap, sanitizes path traversal, and rejects binary NUL payloads', async () => {
    const longText = Array.from(
      { length: 45 },
      (_, i) => `Paragraph ${i + 1}: NVIDIA NIM gateway handles streaming SSE payloads safely.`
    ).join('\n');

    const chunks = chunkText(longText, 900, 150);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(900);
    }
    // Verify overlap between chunk 0 tail and chunk 1 start
    const tailWords = chunks[0].slice(-60);
    expect(chunks[1]).toContain(tailWords.slice(-30));

    expect(sanitizeRelativePath('../../etc/passwd', 'passwd.txt')).toBe('etc/passwd');
    expect(sanitizeRelativePath('..\\..\\secret\\..\\notes.md', 'notes.md')).toBe('secret/notes.md');

    await expect(
      extractTextFromBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]), '.txt')
    ).rejects.toThrow(/binary data/i);
  });

  it('indexes supported files, skips unsupported files, cleans os.tmpdir() temp files, and supports list/delete/clear', async () => {
    const mockFetch: FetchFn = async () =>
      makeJsonResponse(503, { error: { message: 'Embeddings unavailable' } });

    const app = createApp({ config: makeConfig(), fetchImpl: mockFetch });
    const sessionId = 'rag-session-1';

    const indexRes = await request(app)
      .post('/api/rag/index')
      .field('sessionId', sessionId)
      .field('relativePaths', JSON.stringify(['src/gateway.ts', 'assets/logo.png']))
      .attach('files', Buffer.from('export const GATEWAY_PORT = 3000;\nexport const MODEL_TIMEOUT = 15000;'), 'gateway.ts')
      .attach('files', Buffer.from('fake-png-bytes'), 'logo.png');

    expect(indexRes.status).toBe(200);
    expect(indexRes.body.indexed).toHaveLength(1);
    expect(indexRes.body.indexed[0].relativePath).toBe('src/gateway.ts');
    expect(indexRes.body.indexed[0].embeddingStatus).toBe('bm25_fallback');
    expect(indexRes.body.skipped).toHaveLength(1);
    expect(indexRes.body.skipped[0].status).toBe('unsupported');

    const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
    const uploadDir = path.join(os.tmpdir(), `nvidia-nim-rag-uploads-${uid}`);
    if (fs.existsSync(uploadDir)) {
      const remainingTempFiles = fs.readdirSync(uploadDir).filter((f) => f.endsWith('.upload'));
      expect(remainingTempFiles).toHaveLength(0);
    }

    const docId = indexRes.body.indexed[0].docId as string;
    const listRes = await request(app).get('/api/rag/documents').query({ sessionId });
    expect(listRes.status).toBe(200);
    expect(listRes.body.documents).toHaveLength(1);

    const delDocRes = await request(app)
      .delete(`/api/rag/documents/${docId}`)
      .query({ sessionId });
    expect(delDocRes.status).toBe(200);
    expect(delDocRes.body.removed).toBe(true);
    expect(delDocRes.body.documents).toHaveLength(0);

    // Re-index and test session clear
    await request(app)
      .post('/api/rag/index')
      .field('sessionId', sessionId)
      .attach('files', Buffer.from('Retry configuration lives in server/config.ts.'), 'notes.md');

    const clearRes = await request(app).delete('/api/rag/documents').query({ sessionId });
    expect(clearRes.status).toBe(200);
    expect(clearRes.body.documents).toHaveLength(0);
  });

  it('retrieves top chunks via NVIDIA NIM embeddings, injects <source> tags, and emits event: sources in SSE', async () => {
    let capturedChatBody: Record<string, unknown> = {};

    const mockFetch: FetchFn = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/embeddings')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          input: string[];
          input_type?: string;
        };
        const data = body.input.map((text, idx) => {
          // Give the authentication/port chunk a strong vector when queried about auth port
          if (body.input_type === 'query') {
            return { index: idx, embedding: [1, 0, 0] };
          }
          if (text.includes('vault-port-9443')) {
            return { index: idx, embedding: [0.99, 0.01, 0] };
          }
          return { index: idx, embedding: [0, 1, 0] };
        });
        return makeJsonResponse(200, { data });
      }

      capturedChatBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        body: makeSseStream([
          'data: {"choices":[{"delta":{"content":"The vault service listens on `vault-port-9443` per `docs/deploy.md`."}}]}\n\n',
          'data: [DONE]\n\n',
        ]),
        json: async () => ({}),
        text: async () => '',
      };
    };

    const app = createApp({ config: makeConfig(), fetchImpl: mockFetch });
    const sessionId = 'embed-session-1';

    const idxRes = await request(app)
      .post('/api/rag/index')
      .field('sessionId', sessionId)
      .field('relativePaths', JSON.stringify(['docs/changelog.md', 'docs/deploy.md']))
      .attach('files', Buffer.from('Release 1.0 fixed button alignment in CSS.'), 'changelog.md')
      .attach('files', Buffer.from('Production vault binds to vault-port-9443 with TLS 1.3.'), 'deploy.md');

    expect(idxRes.status).toBe(200);
    expect(idxRes.body.indexed[0].embeddingStatus).toBe('embeddings');

    const chatRes = await request(app)
      .post('/api/chat')
      .send({
        stream: true,
        sessionId,
        messages: [
          { role: 'system', content: 'Be accurate.' },
          { role: 'user', content: 'Which port does the production vault use?' },
        ],
      });

    expect(chatRes.status).toBe(200);
    expect(chatRes.text).toContain('event: sources');
    expect(chatRes.text).toContain('docs/deploy.md');
    expect(chatRes.text).toContain('"method":"embeddings"');

    const sentMessages = capturedChatBody.messages as Array<{ role: string; content: string }>;
    expect(sentMessages[0].role).toBe('system');
    expect(sentMessages[0].content).toContain('Be accurate.');
    expect(sentMessages[0].content).toContain('<source path="docs/deploy.md" chunk="0">');
    expect(sentMessages[0].content).toContain('vault-port-9443');
  });

  it('automatically falls back to BM25 retrieval when NIM /v1/embeddings fails or rate-limits', async () => {
    let capturedChatBody: Record<string, unknown> = {};

    const mockFetch: FetchFn = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/embeddings')) {
        return makeJsonResponse(429, { error: { message: 'Embedding rate limit exceeded' } });
      }
      capturedChatBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return makeJsonResponse(200, {
        choices: [{ message: { role: 'assistant', content: 'Use cacheTTLSeconds=420 from config.json.' } }],
      });
    };

    const app = createApp({ config: makeConfig(), fetchImpl: mockFetch });
    const sessionId = 'bm25-fallback-session';

    await request(app)
      .post('/api/rag/index')
      .field('sessionId', sessionId)
      .field('relativePaths', JSON.stringify(['README.md', 'config/settings.json']))
      .attach('files', Buffer.from('Welcome to the workspace UI guide.'), 'README.md')
      .attach('files', Buffer.from('{"cacheTTLSeconds": 420, "retryBudget": 3}'), 'settings.json');

    const chatRes = await request(app)
      .post('/api/chat')
      .send({
        stream: false,
        sessionId,
        messages: [{ role: 'user', content: 'What is cacheTTLSeconds in settings.json?' }],
      });

    expect(chatRes.status).toBe(200);
    expect(Array.isArray(chatRes.body.ragSources)).toBe(true);
    expect(chatRes.body.ragSources[0].relativePath).toBe('config/settings.json');
    expect(chatRes.body.ragSources[0].method).toBe('bm25');

    const sentMessages = capturedChatBody.messages as Array<{ role: string; content: string }>;
    expect(sentMessages[0].role).toBe('system');
    expect(sentMessages[0].content).toContain('<source path="config/settings.json" chunk="0">');
  });

  it('skips NVIDIA /v1/embeddings completely and indexes immediately with BM25 when NVIDIA_EMBED_MODEL is unset', async () => {
    const { config } = validateServerConfig({
      NVIDIA_API_KEY: 'nvapi-test-secret-key-123456',
    });
    expect(config.nvidiaEmbedModel).toBe('');

    let embedCalls = 0;
    const mockFetch: FetchFn = async (input) => {
      const url = String(input);
      if (url.endsWith('/embeddings')) {
        embedCalls += 1;
        return makeJsonResponse(500, { error: 'Should not be called' });
      }
      return makeJsonResponse(200, {
        choices: [{ message: { role: 'assistant', content: 'Sprite atlas uses 32x32 tiles.' } }],
      });
    };

    const app = createApp({ config, fetchImpl: mockFetch });
    const sessionId = 'instant-bm25-session';
    const start = Date.now();

    const idxRes = await request(app)
      .post('/api/rag/index')
      .field('sessionId', sessionId)
      .attach('files', Buffer.from('# Guide\nSprite atlas uses 32x32 isometric tiles.'), 'guide.md');

    const elapsedMs = Date.now() - start;
    expect(idxRes.status).toBe(200);
    expect(idxRes.body.indexed).toHaveLength(1);
    expect(idxRes.body.indexed[0].embeddingStatus).toBe('bm25_fallback');
    expect(embedCalls).toBe(0);
    expect(elapsedMs).toBeLessThan(500);

    const chatRes = await request(app)
      .post('/api/chat')
      .send({
        stream: false,
        sessionId,
        messages: [{ role: 'user', content: 'What tile size does the sprite atlas use?' }],
      });

    expect(chatRes.status).toBe(200);
    expect(embedCalls).toBe(0);
    expect(chatRes.body.ragSources[0].method).toBe('bm25');
  });

  it('cleans multi-MB HTML files (stripping scripts, styles, SVGs, base64 URIs), caps chunks at 300, and answers queries accurately', async () => {
    const hugeBase64 = 'A'.repeat(2_200_000);
    const hugeScript = `const spriteData = "${'B'.repeat(1_600_000)}";`;
    const htmlDoc = [
      '<!doctype html><html><head>',
      '<title>Hyper3D Pixel Quest Sprites</title>',
      '<style>body { background: #111; } .sprite { width: 64px; }</style>',
      '</head><body>',
      `<script>${hugeScript}</script>`,
      `<svg viewBox="0 0 100 100"><path d="M0 0 L100 100"/></svg>`,
      `<img src="data:image/png;base64,${hugeBase64}" alt="Sprite sheet"/>`,
      '<h1>Hyper3D Pixel Quest Controls</h1>',
      '<p>Press Space to jump and Shift to dash across crystal platforms. Hero Knight starts with 120 HP.</p>',
      '</body></html>',
    ].join('\n');

    expect(Buffer.byteLength(htmlDoc, 'utf8')).toBeGreaterThan(3_700_000);

    const cleaned = cleanHtmlForRag(htmlDoc);
    expect(cleaned).not.toContain('AAAA');
    expect(cleaned).not.toContain('BBBB');
    expect(cleaned).not.toContain('<script');
    expect(cleaned).not.toContain('<svg');
    expect(cleaned).toContain('Hyper3D Pixel Quest Controls');
    expect(cleaned).toContain('Hero Knight starts with 120 HP');

    // Verify 300-chunk per-file cap
    const giantText = Array.from(
      { length: 2500 },
      (_, idx) => `Section ${idx}: deterministic dungeon seed and pixel tile layout specification.`
    ).join('\n');
    expect(chunkText(giantText).length).toBeLessThanOrEqual(MAX_CHUNKS_PER_FILE);

    const { config } = validateServerConfig({ NVIDIA_API_KEY: 'nvapi-test-secret-key-123456' });
    let capturedSystemPrompt = '';
    const mockFetch: FetchFn = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ role: string; content: string }>;
      };
      capturedSystemPrompt = body.messages[0]?.content ?? '';
      return makeJsonResponse(200, {
        choices: [{ message: { role: 'assistant', content: 'Hero Knight starts with 120 HP.' } }],
      });
    };

    const app = createApp({ config, fetchImpl: mockFetch });
    const sessionId = 'html-3mb-session';

    const idxRes = await request(app)
      .post('/api/rag/index')
      .field('sessionId', sessionId)
      .attach('files', Buffer.from(htmlDoc, 'utf8'), 'hyper3d_pixel_quest_sprites (3).html');

    expect(idxRes.status).toBe(200);
    expect(idxRes.body.indexed).toHaveLength(1);
    expect(idxRes.body.indexed[0].chunkCount).toBe(1);

    const chatRes = await request(app)
      .post('/api/chat')
      .send({
        stream: false,
        sessionId,
        messages: [{ role: 'user', content: 'How much HP does Hero Knight start with?' }],
      });

    expect(chatRes.status).toBe(200);
    expect(chatRes.body.ragSources[0].relativePath).toBe('hyper3d_pixel_quest_sprites (3).html');
    expect(capturedSystemPrompt).toContain('Hero Knight starts with 120 HP');
  });

  it('batches embeddings in groups of 32 up to 200 chunks and falls back to BM25 cleanly on batch timeout', async () => {
    const batchSizes: number[] = [];
    const okFetch: FetchFn = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] };
      batchSizes.push(body.input.length);
      return makeJsonResponse(200, {
        data: body.input.map((_, idx) => ({ index: idx, embedding: [1, 0, 0] })),
      });
    };

    const manyChunks = Array.from({ length: 240 }, (_, i) => ({
      docId: 'd1',
      fileName: 'big.md',
      relativePath: 'big.md',
      chunkIndex: i,
      content: `Chunk ${i}`,
    }));

    const status = await indexChunkEmbeddings(manyChunks, {
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      apiKey: 'nvapi-test',
      embedModel: 'nvidia/llama-3.2-nv-embedqa-1b-v1',
      fetchImpl: okFetch,
    });
    expect(status).toBe('embeddings');
    // 200 capped chunks in batches of 32 => [32, 32, 32, 32, 32, 32, 8]
    expect(batchSizes).toEqual([32, 32, 32, 32, 32, 32, 8]);

    // Stalled / hanging embeddings must abort cleanly and fall back to BM25
    const hangingFetch: FetchFn = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Timed out');
          err.name = 'TimeoutError';
          reject(err);
        });
      });

    const fallbackChunks: StoredRagChunk[] = [
      {
        docId: 'd2',
        fileName: 'notes.md',
        relativePath: 'notes.md',
        chunkIndex: 0,
        content: 'Fallback content',
      },
    ];
    const fallbackStatus = await indexChunkEmbeddings(fallbackChunks, {
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      apiKey: 'nvapi-test',
      embedModel: 'nvidia/llama-3.2-nv-embedqa-1b-v1',
      fetchImpl: hangingFetch,
      timeoutMs: 30,
    });
    expect(fallbackStatus).toBe('bm25_fallback');
    expect(fallbackChunks[0].embeddingAttempted).toBe(true);
  });

  it('separates inline <think>...</think> tags split across SSE chunks and JSON responses into reasoning_content distinct from content', async () => {
    const streamFetch: FetchFn = async () => ({
      ok: true,
      status: 200,
      body: makeSseStream([
        'data: {"model":"qwen/qwen4-35b-a3b","choices":[{"delta":{"content":"<thi"}}]}\n\n',
        'data: {"model":"qwen/qwen4-35b-a3b","choices":[{"delta":{"content":"nk>Step 1: check config"}}]}\n\n',
        'data: {"model":"qwen/qwen4-35b-a3b","choices":[{"delta":{"content":"</thi"}}]}\n\n',
        'data: {"model":"qwen/qwen4-35b-a3b","choices":[{"delta":{"content":"nk>\\n\\nFinal clean answer."}}]}\n\n',
        'data: [DONE]\n\n',
      ]),
      json: async () => ({}),
      text: async () => '',
    });

    const streamApp = createApp({ config: makeConfig(), fetchImpl: streamFetch });
    const streamRes = await request(streamApp)
      .post('/api/chat')
      .send({
        stream: true,
        model: 'qwen/qwen4-35b-a3b',
        messages: [{ role: 'user', content: 'Explain config' }],
      });

    expect(streamRes.status).toBe(200);
    expect(streamRes.text).toContain('"reasoning_content":"Step 1: check config"');
    expect(streamRes.text).toContain('"content":"Final clean answer."');
    expect(streamRes.text).not.toContain('<think>');
    expect(streamRes.text).not.toContain('</think>');

    const jsonFetch: FetchFn = async () =>
      makeJsonResponse(200, {
        choices: [
          {
            message: {
              role: 'assistant',
              content: '<think>Internal chain of thought</think>\n\nConcise reply.',
            },
          },
        ],
      });

    const jsonApp = createApp({ config: makeConfig(), fetchImpl: jsonFetch });
    const jsonRes = await request(jsonApp)
      .post('/api/chat')
      .send({
        stream: false,
        model: 'qwen/qwen4-35b-a3b',
        messages: [{ role: 'user', content: 'Explain config' }],
      });

    expect(jsonRes.status).toBe(200);
    expect(jsonRes.body.choices[0].message.reasoning_content).toBe('Internal chain of thought');
    expect(jsonRes.body.choices[0].message.content).toBe('Concise reply.');
  });
});

function createUstarTar(entries: Array<{ name: string; content: string }>): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const entry of entries) {
    const data = strToU8(entry.content);
    const header = new Uint8Array(512);
    const nameBytes = strToU8(entry.name.slice(0, 100));
    header.set(nameBytes, 0);
    header.set(strToU8('0000644\0'), 100);
    header.set(strToU8('0000000\0'), 108);
    header.set(strToU8('0000000\0'), 116);
    header.set(strToU8(`${data.length.toString(8).padStart(11, '0')}\0`), 124);
    header.set(strToU8('00000000000\0'), 136);
    header.set(strToU8('        '), 148);
    header[156] = '0'.charCodeAt(0);
    header.set(strToU8('ustar\0'), 257);
    header.set(strToU8('00'), 263);

    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i];
    header.set(strToU8(`${checksum.toString(8).padStart(6, '0')}\0 `), 148);

    blocks.push(header);
    if (data.length > 0) {
      const paddedLen = Math.ceil(data.length / 512) * 512;
      const bodyBlock = new Uint8Array(paddedLen);
      bodyBlock.set(data, 0);
      blocks.push(bodyBlock);
    }
  }
  blocks.push(new Uint8Array(1024));
  const total = blocks.reduce((sum, b) => sum + b.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const b of blocks) {
    out.set(b, offset);
    offset += b.length;
  }
  return out;
}

describe('Archives, expanded formats, workspace persistence, BYOK, and voice endpoints', () => {
  it('extracts .zip and .tar.gz archives while sanitizing traversal paths and filtering noisy/binary entries', () => {
    const zipBytes = zipSync({
      'src/index.ts': strToU8('export const version = "1.2.3";'),
      'docs/guide.yaml': strToU8('service:\n  port: 3000\n'),
      'node_modules/pkg/index.js': strToU8('ignored'),
      '.git/HEAD': strToU8('ref: refs/heads/main'),
      '.DS_Store': strToU8('junk'),
      'bin/app.exe': new Uint8Array([0x4d, 0x5a, 0x90, 0x00]),
      'assets/logo.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      '../../etc/passwd.txt': strToU8('safe text payload'),
    });

    const zipResult = extractArchiveBuffer(zipBytes, 'repo.zip');
    expect(zipResult.extracted.map((e) => e.relativePath)).toEqual([
      'repo.zip/src/index.ts',
      'repo.zip/docs/guide.yaml',
      'repo.zip/etc/passwd.txt',
    ]);
    expect(zipResult.skipped.some((s) => s.relativePath.endsWith('assets/logo.png'))).toBe(true);
    expect(zipResult.ignoredCount).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(zipResult)).not.toContain('node_modules');
    expect(JSON.stringify(zipResult)).not.toContain('.git');
    expect(JSON.stringify(zipResult)).not.toContain('app.exe');

    const tarGzBytes = gzipSync(
      createUstarTar([
        { name: 'pkg/main.py', content: 'def run(): return 42' },
        { name: 'pkg/dist/bundle.js', content: 'ignored' },
      ])
    );
    const tgzResult = extractArchiveBuffer(tarGzBytes, 'bundle.tar.gz');
    expect(tgzResult.extracted.map((e) => e.relativePath)).toEqual(['bundle.tar.gz/pkg/main.py']);
  });

  it('indexes uploaded .zip archives and .xlsx spreadsheets in POST /api/rag/index and retrieves them in chat', async () => {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ['Metric', 'Target'],
      ['LatencyBudget', '250ms'],
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'SLAs');
    const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;

    const zipBytes = zipSync({
      'schema.sql': strToU8('CREATE TABLE sessions (id TEXT PRIMARY KEY);'),
      'node_modules/foo/bar.js': strToU8('ignored'),
    });

    let capturedPrompt = '';
    const mockFetch: FetchFn = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ role: string; content: string }>;
      };
      capturedPrompt = body.messages[0]?.content ?? '';
      return makeJsonResponse(200, {
        choices: [{ message: { role: 'assistant', content: 'LatencyBudget is 250ms.' } }],
      });
    };

    const app = createApp({
      config: makeConfig({ nvidiaEmbedModel: '' }),
      fetchImpl: mockFetch,
    });

    const uploadRes = await request(app)
      .post('/api/rag/index')
      .field('sessionId', 'archive-xlsx-session')
      .attach('files', Buffer.from(zipBytes), 'db.zip')
      .attach('files', xlsxBuf, 'metrics.xlsx');

    expect(uploadRes.status).toBe(200);
    expect(uploadRes.body.indexed.map((d: { relativePath: string }) => d.relativePath)).toEqual([
      'db.zip/schema.sql',
      'metrics.xlsx',
    ]);

    const chatRes = await request(app)
      .post('/api/chat')
      .send({
        stream: false,
        sessionId: 'archive-xlsx-session',
        messages: [{ role: 'user', content: 'What is the LatencyBudget?' }],
      });

    expect(chatRes.status).toBe(200);
    expect(capturedPrompt).toContain('250ms');
  });

  it('persists RagStore and WorkspaceStore across reload instances while stripping secrets', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-persist-test-'));
    try {
      const ragFile = path.join(tmpDir, 'rag.json');
      const wsFile = path.join(tmpDir, 'workspace.json');

      const rag1 = new RagStore({ persistFilePath: ragFile });
      rag1.upsertDocuments('s-persist', [
        {
          docId: 'd-persist',
          fileName: 'notes.md',
          relativePath: 'notes.md',
          sizeBytes: 32,
          ext: '.md',
          chunkCount: 1,
          createdAt: 1000,
          embeddingStatus: 'bm25_fallback',
          chunks: [
            {
              docId: 'd-persist',
              fileName: 'notes.md',
              relativePath: 'notes.md',
              chunkIndex: 0,
              content: 'Persistent knowledge survives restart.',
            },
          ],
        },
      ]);

      const rag2 = new RagStore({ persistFilePath: ragFile });
      const reloadedDocs = rag2.listDocuments('s-persist');
      expect(reloadedDocs).toHaveLength(1);
      expect(rag2.getChunks('s-persist')[0]?.content).toContain('survives restart');

      const ws1 = new WorkspaceStore(wsFile);
      ws1.saveWorkspace('ws_test_1', {
        conversations: [
          {
            id: 'c1',
            title: 'Reloaded Thread',
            messages: [{ id: 'm1', role: 'user', content: 'Hi', createdAt: 100 }],
            createdAt: 100,
            updatedAt: 200,
          },
        ],
        activeConversationId: 'c1',
        settings: { model: 'qwen/qwen4-35b-a3b', apiKey: 'nvapi-MUST-NOT-PERSIST' },
      });

      const ws2 = new WorkspaceStore(wsFile);
      const loaded = ws2.getWorkspace('ws_test_1');
      expect((loaded?.conversations[0] as { title?: string } | undefined)?.title).toBe(
        'Reloaded Thread'
      );
      expect(JSON.stringify(loaded)).not.toContain('nvapi-MUST-NOT-PERSIST');

      const app = createApp({ config: makeConfig(), workspaceStore: ws2 });
      const getRes = await request(app).get('/api/workspace?workspaceId=ws_test_1');
      expect(getRes.status).toBe(200);
      expect(getRes.body.workspace.conversations).toHaveLength(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports BYOK X-Nvidia-Api-Key header when server key is unset and handles voice endpoints', async () => {
    let seenAuth = '';
    let seenVoiceUrl = '';
    const mockFetch: FetchFn = async (input, init) => {
      const url = String(input);
      seenAuth = ((init?.headers as Record<string, string>)?.Authorization ?? '');
      if (url.endsWith('/audio/transcriptions')) {
        seenVoiceUrl = url;
        return makeJsonResponse(200, { text: 'Hello from Parakeet ASR' });
      }
      if (url.endsWith('/audio/speech')) {
        seenVoiceUrl = url;
        return {
          ok: true,
          status: 200,
          body: new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array([1, 2, 3, 4]));
              c.close();
            },
          }),
          json: async () => ({}),
          text: async () => '',
        };
      }
      return makeJsonResponse(200, {
        choices: [{ message: { role: 'assistant', content: 'BYOK key accepted.' } }],
      });
    };

    const app = createApp({
      config: makeConfig({ isConfigured: false, nvidiaApiKey: '' }),
      fetchImpl: mockFetch,
    });

    const unauthHealth = await request(app).get('/api/health');
    expect(unauthHealth.body.configured).toBe(false);
    expect(unauthHealth.body.serverConfigured).toBe(false);

    const byokHealth = await request(app)
      .get('/api/health')
      .set('X-Nvidia-Api-Key', 'nvapi-user-byok-key-999');
    expect(byokHealth.body.configured).toBe(true);
    expect(byokHealth.body.serverConfigured).toBe(false);

    const chatRes = await request(app)
      .post('/api/chat')
      .set('X-Nvidia-Api-Key', 'nvapi-user-byok-key-999')
      .send({ stream: false, messages: [{ role: 'user', content: 'Test BYOK' }] });
    expect(chatRes.status).toBe(200);
    expect(seenAuth).toBe('Bearer nvapi-user-byok-key-999');

    const transcribeRes = await request(app)
      .post('/api/voice/transcribe')
      .set('X-Nvidia-Api-Key', 'nvapi-user-byok-key-999')
      .attach('audio', Buffer.from([1, 2, 3]), 'clip.webm');
    expect(transcribeRes.status).toBe(200);
    expect(transcribeRes.body.text).toBe('Hello from Parakeet ASR');
    expect(seenVoiceUrl).toContain('/audio/transcriptions');

    const speakRes = await request(app)
      .post('/api/voice/speak')
      .set('X-Nvidia-Api-Key', 'nvapi-user-byok-key-999')
      .send({ text: 'Hello user' });
    expect(speakRes.status).toBe(200);
    expect(seenVoiceUrl).toContain('/audio/speech');
  });
});

