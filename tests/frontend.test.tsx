// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { strToU8, zipSync } from 'fflate';
import App from '../src/App';
import { streamChatCompletion } from '../src/lib/chatClient';
import { buildContextMessages } from '../src/lib/contextWindow';
import { extractDroppedEntries, shouldIgnoreRelativePath } from '../src/lib/ragClient';
import { SpeechSentenceSplitter, stripMarkdownForSpeech } from '../src/lib/voiceEngine';
import { DEFAULT_MODEL_SETTINGS, type ChatMessage } from '../src/types/chat';

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('Context window management', () => {
  const sampleMessages: ChatMessage[] = Array.from({ length: 6 }, (_, i) => ({
    id: `m-${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `Message number ${i}`,
    createdAt: 1000 + i,
  }));

  it('applies sliding window limit while preserving system prompt and newest messages', () => {
    const result = buildContextMessages(sampleMessages, {
      ...DEFAULT_MODEL_SETTINGS,
      systemPrompt: 'System instruction',
      contextStrategy: 'sliding_window',
      contextWindowMessages: 3,
    });

    expect(result.includedHistoryCount).toBe(3);
    expect(result.truncatedCount).toBe(3);
    expect(result.payloadMessages[0]).toEqual({ role: 'system', content: 'System instruction' });
    expect(result.payloadMessages.slice(1).map((m) => m.content)).toEqual([
      'Message number 3',
      'Message number 4',
      'Message number 5',
    ]);
  });

  it('strips assistant reasoning and legacy <think> blocks from conversation history and defaults maxTokens to 4096', () => {
    expect(DEFAULT_MODEL_SETTINGS.maxTokens).toBe(4096);

    const historyWithThoughts: ChatMessage[] = [
      { id: 'u1', role: 'user', content: 'Hello', createdAt: 1000 },
      {
        id: 'a1',
        role: 'assistant',
        content: '<think>Old hidden thought</think>\n\nClean reply',
        reasoning: 'Separate internal chain-of-thought',
        createdAt: 1001,
      },
      { id: 'u2', role: 'user', content: 'Follow up', createdAt: 1002 },
    ];

    const result = buildContextMessages(historyWithThoughts, DEFAULT_MODEL_SETTINGS);
    expect(result.payloadMessages).toEqual([
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Clean reply' },
      { role: 'user', content: 'Follow up' },
    ]);
    expect(JSON.stringify(result.payloadMessages)).not.toContain('Separate internal chain-of-thought');
    expect(JSON.stringify(result.payloadMessages)).not.toContain('Old hidden thought');
  });
});

describe('Frontend streamed response rendering and error resilience', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders streamed SSE tokens incrementally and completes on [DONE]', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/health') {
        return new Response(
          JSON.stringify({ status: 'ok', configured: true, defaultModel: 'meta/llama-3.1-8b-instruct' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/rag/documents')) {
        return new Response(JSON.stringify({ sessionId: 's', documents: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/chat') {
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Streaming "}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"works **great**"}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    const textarea = screen.getByLabelText('Prompt input');
    fireEvent.change(textarea, { target: { value: 'Test streaming prompt' } });
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    const promptMatches = await screen.findAllByText('Test streaming prompt');
    expect(promptMatches.length).toBeGreaterThanOrEqual(1);
    expect(await screen.findByText(/Streaming works/)).toBeInTheDocument();
    expect(screen.getByText('great')).toBeInTheDocument();

    // Verify no API key is ever written to localStorage
    const allStorage = JSON.stringify(window.localStorage);
    expect(allStorage).not.toContain('nvapi-');
  });

  it('displays error without destroying existing conversation messages', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/health') {
        return new Response(
          JSON.stringify({ status: 'ok', configured: true, defaultModel: 'meta/llama-3.1-8b-instruct' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/rag/documents')) {
        return new Response(JSON.stringify({ sessionId: 's', documents: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/chat') {
        return new Response(
          JSON.stringify({
            error: {
              code: 'UPSTREAM_UNAVAILABLE',
              message: 'NVIDIA NIM inference service is temporarily unavailable.',
            },
          }),
          { status: 503, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    const textarea = screen.getByLabelText('Prompt input');
    fireEvent.change(textarea, { target: { value: 'Preserve this message' } });
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    await waitFor(() => {
      expect(
        screen.getByText('NVIDIA NIM inference service is temporarily unavailable.')
      ).toBeInTheDocument();
    });
    const preserved = screen.getAllByText('Preserve this message');
    expect(preserved.length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
  });

  it('renders streamed reasoning_content tokens alongside assistant content', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/health') {
        return new Response(
          JSON.stringify({ status: 'ok', configured: true, defaultModel: 'meta/llama-3.1-8b-instruct' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/rag/documents')) {
        return new Response(JSON.stringify({ sessionId: 's', documents: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/chat') {
        return makeSseResponse([
          'data: {"choices":[{"delta":{"reasoning_content":"Analyzing problem..."}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"Answer ready."}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    const textarea = screen.getByLabelText('Prompt input');
    fireEvent.change(textarea, { target: { value: 'Reasoning prompt' } });
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(await screen.findByText('Answer ready.')).toBeInTheDocument();
    const thinkingToggle = await screen.findByRole('button', { name: /thinking/i });
    expect(thinkingToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Analyzing problem...')).not.toBeInTheDocument();

    fireEvent.click(thinkingToggle);
    expect(thinkingToggle).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByText('Analyzing problem...')).toBeInTheDocument();
  });

  it('parses inline <think>...</think> SSE tokens into the live Thinking accordion and keeps final answer clean with max_tokens=4096', async () => {
    let capturedMaxTokens: number | undefined;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    const encoder = new TextEncoder();
    const controlledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/health') {
        return new Response(
          JSON.stringify({ status: 'ok', configured: true, defaultModel: 'qwen/qwen4-35b-a3b' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/rag/documents')) {
        return new Response(JSON.stringify({ sessionId: 's', documents: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/chat') {
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as { max_tokens?: number };
        capturedMaxTokens = parsedBody.max_tokens;
        return new Response(controlledStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    // Verify 4096 max_tokens slider/input default in Model settings
    fireEvent.click(screen.getByRole('button', { name: /model settings/i }));
    expect((screen.getByLabelText('Maximum output tokens slider') as HTMLInputElement).value).toBe('4096');
    expect((screen.getByLabelText('Maximum output tokens') as HTMLInputElement).value).toBe('4096');
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));

    const textarea = screen.getByLabelText('Prompt input');
    fireEvent.change(textarea, { target: { value: 'Solve puzzle' } });
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    await waitFor(() => {
      expect(streamController).not.toBeNull();
    });
    expect(capturedMaxTokens).toBe(4096);

    // Stream <think> tokens first
    streamController!.enqueue(
      encoder.encode('data: {"choices":[{"delta":{"content":"<think>Drafting solution..."}}]}\n\n')
    );

    expect(await screen.findByText('Thinking...')).toBeInTheDocument();
    expect(await screen.findByText('Drafting solution...')).toBeInTheDocument();

    // Now close </think> and stream final content; accordion should auto-collapse
    streamController!.enqueue(
      encoder.encode('data: {"choices":[{"delta":{"content":"</think>\\n\\nFinal answer: 42"}}]}\n\n')
    );
    streamController!.enqueue(encoder.encode('data: [DONE]\n\n'));
    streamController!.close();

    expect(await screen.findByText('Final answer: 42')).toBeInTheDocument();
    await waitFor(() => {
      const toggle = screen.getByRole('button', { name: 'Thinking' });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
    });
    expect(screen.queryByText(/<think>/)).not.toBeInTheDocument();
    expect(screen.queryByText('Drafting solution...')).not.toBeInTheDocument();

    // Verify reasoning is stored separately on the conversation message in localStorage
    const saved = JSON.parse(window.localStorage.getItem('nvidia_nim_studio_conversations_v1') || '[]') as Array<{
      messages: ChatMessage[];
    }>;
    const assistantMsg = saved[0]?.messages.find((m) => m.role === 'assistant');
    expect(assistantMsg?.reasoning).toBe('Drafting solution...');
    expect(assistantMsg?.content).toBe('Final answer: 42');
  });

  it('shows an actionable error instead of a blank assistant bubble when SSE ends with zero tokens', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/health') {
        return new Response(
          JSON.stringify({ status: 'ok', configured: true, defaultModel: 'z-ai/glm-5.3-flash' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/rag/documents')) {
        return new Response(JSON.stringify({ sessionId: 's', documents: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/chat') {
        return makeSseResponse([
          'data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    const textarea = screen.getByLabelText('Prompt input');
    fireEvent.change(textarea, { target: { value: 'Hi' } });
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /returned no output tokens/i
    );
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
  });

  it('defaults new sessions to qwen/qwen4-35b-a3b and marks z-ai/glm-5.3-flash as slow/deprecated in settings', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/health') {
        return new Response(
          JSON.stringify({ status: 'ok', configured: true, defaultModel: 'qwen/qwen4-35b-a3b' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/rag/documents')) {
        return new Response(JSON.stringify({ sessionId: 's', documents: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    expect(await screen.findAllByText('qwen/qwen4-35b-a3b')).not.toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: /model settings/i }));
    const presetSelect = screen.getByLabelText('Model preset') as HTMLSelectElement;
    expect(presetSelect.value).toBe('qwen/qwen4-35b-a3b');
    expect(presetSelect.textContent).toContain('z-ai/glm-5.3-flash (Deprecated / slow');

    fireEvent.change(presetSelect, {
      target: { value: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
    });
    expect((screen.getByLabelText('Model ID') as HTMLInputElement).value).toBe(
      'nvidia/nemotron-3.5-lightning-30b-a3b'
    );
  });

  it('indexes attached files, shows Ready/Unsupported chips, clears files, and renders collapsible Sources used citations', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/health') {
        return new Response(
          JSON.stringify({ status: 'ok', configured: true, defaultModel: 'qwen/qwen4-35b-a3b' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/rag/documents')) {
        if (init?.method === 'DELETE') {
          return new Response(JSON.stringify({ sessionId: 's', documents: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ sessionId: 's', documents: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/rag/index') {
        return new Response(
          JSON.stringify({
            sessionId: 's',
            indexed: [
              {
                docId: 'doc-1',
                fileName: 'architecture.md',
                relativePath: 'docs/architecture.md',
                sizeBytes: 512,
                ext: '.md',
                chunkCount: 2,
                createdAt: Date.now(),
                embeddingStatus: 'embeddings',
              },
            ],
            skipped: [],
            totalSessionDocuments: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === '/api/chat') {
        return makeSseResponse([
          'event: sources\ndata: {"sources":[{"docId":"doc-1","fileName":"architecture.md","relativePath":"docs/architecture.md","chunkIndex":0,"excerpt":"Gateway routes inference through port 3000.","score":0.91,"method":"embeddings"}]}\n\n',
          'data: {"choices":[{"delta":{"content":"Based on `docs/architecture.md`, inference runs on port 3000."}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    const fileInput = screen.getByLabelText('Upload files') as HTMLInputElement;
    const mdFile = new File(['# Architecture\nGateway routes inference through port 3000.'], 'architecture.md', {
      type: 'text/markdown',
    });
    const pngFile = new File(['binary-png'], 'diagram.png', { type: 'image/png' });

    fireEvent.change(fileInput, { target: { files: [mdFile, pngFile] } });

    const attachedList = await screen.findByRole('list', { name: /attached documents/i });
    expect(within(attachedList).getByText('docs/architecture.md')).toBeInTheDocument();
    expect(within(attachedList).getByText('Ready')).toBeInTheDocument();
    expect(within(attachedList).getByText('diagram.png')).toBeInTheDocument();
    expect(within(attachedList).getByText('Unsupported')).toBeInTheDocument();

    const textarea = screen.getByLabelText('Prompt input');
    fireEvent.change(textarea, { target: { value: 'Which port does the gateway use?' } });
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(await screen.findByText(/inference runs on port 3000/i)).toBeInTheDocument();
    const sourcesToggle = await screen.findByRole('button', { name: /sources used/i });
    expect(sourcesToggle).toBeInTheDocument();

    fireEvent.click(sourcesToggle);
    expect(await screen.findByText('Gateway routes inference through port 3000.')).toBeInTheDocument();
    expect(screen.getByText('Embeddings')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /clear files/i }));
    await waitFor(() => {
      expect(screen.queryByRole('list', { name: /attached documents/i })).not.toBeInTheDocument();
    });
  });

  it('resolves attachment chip to Error instead of staying stuck on Indexing... if /api/rag/index aborts or times out', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/health') {
        return new Response(
          JSON.stringify({ status: 'ok', configured: true, defaultModel: 'qwen/qwen4-35b-a3b' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/rag/documents')) {
        return new Response(JSON.stringify({ sessionId: 's', documents: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/rag/index') {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    const fileInput = screen.getByLabelText('Upload files') as HTMLInputElement;
    const htmlFile = new File(['<html><body><h1>Sprite Quest</h1></body></html>'], 'sprites.html', {
      type: 'text/html',
    });

    fireEvent.change(fileInput, { target: { files: [htmlFile] } });

    const attachedList = await screen.findByRole('list', { name: /attached documents/i });
    expect(await within(attachedList).findByText('Error')).toBeInTheDocument();
    expect(within(attachedList).queryByText('Indexing...')).not.toBeInTheDocument();
    expect(within(attachedList).getByTitle(/timed out after 20s/i)).toBeInTheDocument();
  });

  it('supports dedicated Folder button, filters noisy directories, preserves webkitRelativePath, and groups folder summary chip', async () => {
    let capturedRelativePaths: string[] = [];
    const deletedDocIds: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/health') {
        return new Response(
          JSON.stringify({ status: 'ok', configured: true, defaultModel: 'qwen/qwen4-35b-a3b' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/rag/documents/')) {
        const docId = url.split('/api/rag/documents/')[1]?.split('?')[0];
        if (docId) deletedDocIds.push(docId);
        return new Response(JSON.stringify({ sessionId: 's', removed: true, documents: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.startsWith('/api/rag/documents')) {
        return new Response(JSON.stringify({ sessionId: 's', documents: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/rag/index') {
        const body = init?.body as FormData;
        capturedRelativePaths = JSON.parse(String(body.get('relativePaths') ?? '[]')) as string[];
        return new Response(
          JSON.stringify({
            sessionId: 's',
            indexed: capturedRelativePaths.map((relPath, idx) => ({
              docId: `folder-doc-${idx}`,
              fileName: relPath.split('/').pop() ?? relPath,
              relativePath: relPath,
              sizeBytes: 256,
              ext: relPath.endsWith('.ts') ? '.ts' : '.md',
              chunkCount: 1,
              createdAt: Date.now(),
              embeddingStatus: 'bm25_fallback',
            })),
            skipped: [],
            totalSessionDocuments: capturedRelativePaths.length,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    // Both Attach and Folder buttons sit beside each other and hidden folder input has directory attributes
    expect(screen.getByRole('button', { name: 'Attach files' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Attach folder' })).toBeInTheDocument();
    const folderInput = screen.getByLabelText('Upload folder') as HTMLInputElement;
    expect(folderInput).toHaveAttribute('webkitdirectory');
    expect(folderInput).toHaveAttribute('directory');
    expect(folderInput).toHaveAttribute('multiple');

    const makeFolderFile = (relPath: string, content: string, type = 'text/plain') => {
      const name = relPath.split('/').pop() ?? 'file.txt';
      const file = new File([content], name, { type });
      Object.defineProperty(file, 'webkitRelativePath', { value: relPath });
      return file;
    };

    const files = [
      makeFolderFile('my-folder/src/app.ts', 'export const port = 3000;', 'text/typescript'),
      makeFolderFile('my-folder/README.md', '# My Folder', 'text/markdown'),
      makeFolderFile('my-folder/node_modules/pkg/index.js', 'module.exports = {};'),
      makeFolderFile('my-folder/.git/config', '[core]'),
      makeFolderFile('my-folder/dist/bundle.js', 'console.log(1)'),
      makeFolderFile('my-folder/build/out.js', 'console.log(2)'),
      makeFolderFile('my-folder/.next/trace.json', '{}'),
      makeFolderFile('my-folder/.vite/deps.json', '{}'),
      makeFolderFile('my-folder/__pycache__/mod.py', 'x = 1'),
      makeFolderFile('my-folder/.DS_Store', 'binary'),
    ];

    fireEvent.change(folderInput, { target: { files } });

    const attachedList = await screen.findByRole('list', { name: /attached documents/i });
    expect(await within(attachedList).findByText('my-folder (2 files)')).toBeInTheDocument();
    expect(within(attachedList).getByText('Ready')).toBeInTheDocument();
    expect(capturedRelativePaths).toEqual(['my-folder/src/app.ts', 'my-folder/README.md']);

    // Remove entire folder summary chip
    fireEvent.click(within(attachedList).getByRole('button', { name: 'Remove folder my-folder' }));
    await waitFor(() => {
      expect(screen.queryByRole('list', { name: /attached documents/i })).not.toBeInTheDocument();
    });
    expect(deletedDocIds).toEqual(['folder-doc-0', 'folder-doc-1']);
  });

  it('traverses dropped folders via webkitGetAsEntry and ignores build/system folders', async () => {
    expect(shouldIgnoreRelativePath('repo/node_modules/zod/index.ts')).toBe(true);
    expect(shouldIgnoreRelativePath('repo/.git/HEAD')).toBe(true);
    expect(shouldIgnoreRelativePath('repo/.DS_Store')).toBe(true);
    expect(shouldIgnoreRelativePath('repo/src/rag.ts')).toBe(false);

    const makeFileEntry = (name: string, content: string) => ({
      isFile: true,
      isDirectory: false,
      name,
      file: (cb: (f: File) => void) => cb(new File([content], name, { type: 'text/plain' })),
    });

    const makeDirEntry = (name: string, children: unknown[]) => {
      let readOnce = false;
      return {
        isFile: false,
        isDirectory: true,
        name,
        createReader: () => ({
          readEntries: (cb: (entries: unknown[]) => void) => {
            if (!readOnce) {
              readOnce = true;
              cb(children);
            } else {
              cb([]);
            }
          },
        }),
      };
    };

    const rootDir = makeDirEntry('workspace', [
      makeDirEntry('src', [makeFileEntry('server.ts', 'const ok = true;')]),
      makeDirEntry('node_modules', [makeFileEntry('lib.js', 'ignored')]),
      makeDirEntry('.git', [makeFileEntry('config', 'ignored')]),
      makeFileEntry('.DS_Store', 'ignored'),
    ]);

    const fakeDataTransfer = {
      items: [
        {
          webkitGetAsEntry: () => rootDir,
        },
      ],
      files: [],
    } as unknown as DataTransfer;

    const entries = await extractDroppedEntries(fakeDataTransfer);
    expect(entries).toHaveLength(1);
    expect(entries[0].relativePath).toBe('workspace/src/server.ts');
    expect(entries[0].folderName).toBe('workspace');
  });

  it('aborts streamChatCompletion cleanly on AbortError while preserving partial streamed tokens and avoiding error state', async () => {
    const encoder = new TextEncoder();
    const controller = new AbortController();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        streamController = ctrl;
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        init?.signal?.addEventListener('abort', () => {
          const abortErr = new Error('The user aborted a request.');
          abortErr.name = 'AbortError';
          try {
            streamController?.error(abortErr);
          } catch {
            // Stream may already be cancelled
          }
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      })
    );

    const tokens: string[] = [];
    const reasonings: string[] = [];
    let aborted = false;
    let errored: string | null = null;
    let completed = false;

    const pending = streamChatCompletion(
      {
        messages: [{ role: 'user', content: 'Stream and abort' }],
        model: 'qwen/qwen4-35b-a3b',
        temperature: 0.5,
        top_p: 1,
        max_tokens: 4096,
        stream: true,
      },
      {
        onToken: (t) => tokens.push(t),
        onReasoning: (r) => reasonings.push(r),
        onAbort: () => {
          aborted = true;
        },
        onError: (msg) => {
          errored = msg;
        },
        onDone: () => {
          completed = true;
        },
      },
      controller.signal
    );

    await waitFor(() => {
      expect(streamController).not.toBeNull();
    });

    streamController!.enqueue(
      encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"Thinking first..."}}]}\n\n')
    );
    streamController!.enqueue(
      encoder.encode('data: {"choices":[{"delta":{"content":"Partial output token"}}]}\n\n')
    );

    await waitFor(() => {
      expect(tokens.join('')).toBe('Partial output token');
      expect(reasonings.join('')).toBe('Thinking first...');
    });

    controller.abort();
    await pending;

    expect(aborted).toBe(true);
    expect(errored).toBeNull();
    expect(completed).toBe(false);
    expect(tokens.join('')).toBe('Partial output token');
    expect(reasonings.join('')).toBe('Thinking first...');
  });

  it('supports Stop generating button and Escape shortcut to abort active stream without red error banner', async () => {
    const encoder = new TextEncoder();
    const abortSignals: AbortSignal[] = [];
    const streamControllers: ReadableStreamDefaultController<Uint8Array>[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/health') {
        return new Response(
          JSON.stringify({ status: 'ok', configured: true, defaultModel: 'qwen/qwen4-35b-a3b' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/rag/documents')) {
        return new Response(JSON.stringify({ sessionId: 's', documents: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/chat') {
        if (init?.signal) {
          abortSignals.push(init.signal);
        }
        const controlledStream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamControllers.push(controller);
          },
        });
        return new Response(controlledStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    // 1. Click "Stop generating" button during active stream
    const textarea = screen.getByLabelText('Prompt input');
    fireEvent.change(textarea, { target: { value: 'First long prompt' } });
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    await waitFor(() => {
      expect(streamControllers.length).toBe(1);
    });

    const stopBtn = await screen.findByRole('button', { name: 'Stop generating' });
    expect(stopBtn).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /send/i })).not.toBeInTheDocument();

    streamControllers[0].enqueue(
      encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"Partial thought"}}]}\n\n')
    );
    streamControllers[0].enqueue(
      encoder.encode('data: {"choices":[{"delta":{"content":"Partial answer text"}}]}\n\n')
    );

    expect(await screen.findByText('Partial answer text')).toBeInTheDocument();

    fireEvent.click(stopBtn);

    await waitFor(() => {
      expect(abortSignals[0]?.aborted).toBe(true);
      expect(screen.getByRole('button', { name: /send/i })).toBeInTheDocument();
    });

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Stopped')).toBeInTheDocument();
    expect(screen.getByText('Partial answer text')).toBeInTheDocument();

    // Verify composer is immediately re-enabled and message isStreaming is false
    expect(textarea).not.toBeDisabled();
    const saved = JSON.parse(
      window.localStorage.getItem('nvidia_nim_studio_conversations_v1') || '[]'
    ) as Array<{ messages: ChatMessage[] }>;
    const firstAssistant = saved[0]?.messages.find((m) => m.role === 'assistant');
    expect(firstAssistant?.isStreaming).toBe(false);
    expect(firstAssistant?.interrupted).toBe(true);
    expect(firstAssistant?.reasoning).toBe('Partial thought');
    expect(firstAssistant?.content).toBe('Partial answer text');

    // 2. Press Escape while focused in the composer during a second streaming response
    fireEvent.change(textarea, { target: { value: 'Second prompt' } });
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    await waitFor(() => {
      expect(streamControllers.length).toBe(2);
    });

    streamControllers[1].enqueue(
      encoder.encode('data: {"choices":[{"delta":{"content":"Before escape"}}]}\n\n')
    );
    expect(await screen.findByText('Before escape')).toBeInTheDocument();

    fireEvent.keyDown(textarea, { key: 'Escape', code: 'Escape' });

    await waitFor(() => {
      expect(abortSignals[1]?.aborted).toBe(true);
      expect(screen.getByRole('button', { name: /send/i })).toBeInTheDocument();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Before escape')).toBeInTheDocument();
  });
});

describe('Archive RAG, BYOK, Sidebar KB, Edit/Clear/Export, Voice Mode & Console Hygiene', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('extracts .zip archives on the client, ignores noisy/binary files, displays archive summary, and removes it cleanly', async () => {
    let capturedRelativePaths: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/health') {
        return new Response(
          JSON.stringify({ status: 'ok', configured: true, defaultModel: 'qwen/qwen4-35b-a3b' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/rag/documents/')) {
        return new Response(JSON.stringify({ sessionId: 's', removed: true, documents: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.startsWith('/api/rag/documents')) {
        return new Response(JSON.stringify({ sessionId: 's', documents: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/rag/index') {
        const body = init?.body as FormData;
        capturedRelativePaths = JSON.parse(String(body.get('relativePaths') ?? '[]')) as string[];
        return new Response(
          JSON.stringify({
            sessionId: 's',
            indexed: capturedRelativePaths.map((relPath, idx) => ({
              docId: `zip-doc-${idx}`,
              fileName: relPath.split('/').pop() ?? relPath,
              relativePath: relPath,
              sizeBytes: 128,
              ext: '.ts',
              chunkCount: 1,
              createdAt: Date.now(),
              embeddingStatus: 'bm25_fallback',
            })),
            skipped: [],
            totalSessionDocuments: capturedRelativePaths.length,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    const zipped = zipSync({
      'src/app.ts': strToU8('export const ok = true;'),
      'README.md': strToU8('# Project'),
      'node_modules/pkg/index.js': strToU8('ignored'),
      '.git/config': strToU8('ignored'),
      'bin/tool.exe': new Uint8Array([0x4d, 0x5a]),
      'assets/logo.png': new Uint8Array([0x89, 0x50]),
    });
    const zipBytes = new Uint8Array(zipped);
    const zipFile = new File([zipBytes], 'project.zip', { type: 'application/zip' });

    const fileInput = screen.getByLabelText('Upload files') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [zipFile] } });

    const attachedList = await screen.findByRole('list', { name: /attached documents/i });
    expect(
      await within(attachedList).findByText('project.zip (2 files · 1 skipped)')
    ).toBeInTheDocument();
    expect(capturedRelativePaths).toEqual(['project.zip/src/app.ts', 'project.zip/README.md']);

    fireEvent.click(within(attachedList).getByRole('button', { name: 'Remove folder project.zip' }));
    await waitFor(() => {
      expect(screen.queryByRole('list', { name: /attached documents/i })).not.toBeInTheDocument();
    });
  });

  it('supports BYOK onboarding banner, saves key to sessionStorage, forwards X-Nvidia-Api-Key, and edits/clears/searches conversations without console errors', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const seenChatHeaders: Array<Record<string, string>> = [];
    let callCount = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers as Record<string, string>) ?? {};
      if (url === '/api/health') {
        const hasKey = Boolean(headers['X-Nvidia-Api-Key']);
        return new Response(
          JSON.stringify({
            status: 'ok',
            configured: hasKey,
            serverConfigured: false,
            defaultModel: 'qwen/qwen4-35b-a3b',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/rag/documents')) {
        return new Response(JSON.stringify({ sessionId: 's', documents: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/chat') {
        seenChatHeaders.push(headers);
        callCount += 1;
        return makeSseResponse([
          `data: {"choices":[{"delta":{"content":"Reply #${callCount}"}}]}\n\n`,
          'data: [DONE]\n\n',
        ]);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    // Onboarding banner appears when no key configured
    const addKeyBtn = await screen.findByRole('button', { name: 'Add API Key' });
    fireEvent.click(addKeyBtn);

    const keyInput = await screen.findByLabelText('NVIDIA API key');
    fireEvent.change(keyInput, { target: { value: 'nvapi-session-secret-abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));

    expect(window.sessionStorage.getItem('nvidia_nim_user_api_key_v1')).toBe('nvapi-session-secret-abc');
    expect(window.localStorage.getItem('nvidia_nim_user_api_key_v1')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));

    // Send prompt -> header forwards X-Nvidia-Api-Key
    const textarea = screen.getByLabelText('Prompt input');
    fireEvent.change(textarea, { target: { value: 'Original prompt' } });
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(await screen.findByText('Reply #1')).toBeInTheDocument();
    expect(seenChatHeaders[0]['X-Nvidia-Api-Key']).toBe('nvapi-session-secret-abc');

    // Edit user message and resend
    fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));
    const editBox = screen.getByLabelText('Edit prompt');
    fireEvent.change(editBox, { target: { value: 'Edited prompt text' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save & Send' }));

    expect(await screen.findByText('Reply #2')).toBeInTheDocument();
    expect(screen.queryByText('Reply #1')).not.toBeInTheDocument();

    // Sidebar message-content search
    const searchInput = screen.getByLabelText('Search conversations');
    fireEvent.change(searchInput, { target: { value: 'Reply #2' } });
    expect(screen.queryByText('No matching conversations')).not.toBeInTheDocument();
    fireEvent.change(searchInput, { target: { value: 'nonexistent-query-xyz' } });
    expect(screen.getByText('No matching conversations')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));

    // Clear chat
    fireEvent.click(screen.getByRole('button', { name: 'Clear chat' }));
    expect(await screen.findByText('NVIDIA NIM Inference Workspace')).toBeInTheDocument();

    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('strips markdown/think blocks for TTS, splits sentences cleanly, and toggles Voice Mode UI states', async () => {
    expect(
      stripMarkdownForSpeech('<think>Secret</think>\n## Heading\nHello **world**! ```ts\nconst x = 1;\n```')
    ).toBe('Heading Hello world! Code snippet omitted.');

    const splitter = new SpeechSentenceSplitter();
    expect(splitter.feed('Hello there. How are ')).toEqual(['Hello there.']);
    expect(splitter.feed('you doing? Good!')).toEqual(['How are you doing?', 'Good!']);
    expect(splitter.flush()).toEqual([]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/health') {
          return new Response(
            JSON.stringify({ status: 'ok', configured: true, defaultModel: 'qwen/qwen4-35b-a3b' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.startsWith('/api/rag/documents')) {
          return new Response(JSON.stringify({ sessionId: 's', documents: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      })
    );

    render(<App />);

    const voiceToggle = screen.getByRole('button', { name: 'Toggle voice mode' });
    fireEvent.click(voiceToggle);

    const voiceBar = await screen.findByRole('region', { name: 'Voice conversation mode' });
    expect(voiceBar).toBeInTheDocument();
    expect(within(voiceBar).getByTestId('voice-waveform')).toBeInTheDocument();
    expect(within(voiceBar).getByText('Listening')).toBeInTheDocument();

    fireEvent.click(within(voiceBar).getByRole('button', { name: 'Mute microphone' }));
    expect(within(voiceBar).getByText('Muted')).toBeInTheDocument();

    fireEvent.click(within(voiceBar).getByRole('button', { name: 'Exit voice mode' }));
    expect(screen.queryByRole('region', { name: 'Voice conversation mode' })).not.toBeInTheDocument();
  });
});

