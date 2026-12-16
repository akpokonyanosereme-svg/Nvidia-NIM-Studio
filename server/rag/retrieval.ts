import type { FetchFn } from '../nvidia.ts';
import type { StoredRagChunk } from './store.ts';

export type RetrievalMethod = 'embeddings' | 'bm25';

export interface RetrievedChunk {
  docId: string;
  fileName: string;
  relativePath: string;
  chunkIndex: number;
  content: string;
  excerpt: string;
  score: number;
  method: RetrievalMethod;
}

export interface RetrievalResult {
  chunks: RetrievedChunk[];
  method: RetrievalMethod;
}

export const DEFAULT_EMBED_TIMEOUT_MS = 10_000;
export const EMBED_BATCH_SIZE = 32;
export const MAX_EMBED_CHUNKS_PER_FILE = 200;

export function tokenizeForBm25(text: string): string[] {
  // Split CamelCase and snake_case / paths so code identifiers match naturally
  const expanded = text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_./\\:-]+/g, ' ')
    .toLowerCase();

  return expanded
    .split(/[^a-z0-9]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

export function rankChunksBm25(
  query: string,
  chunks: StoredRagChunk[],
  topK = 5
): RetrievedChunk[] {
  if (chunks.length === 0) {
    return [];
  }

  const queryTerms = Array.from(new Set(tokenizeForBm25(query)));
  const docTokensList = chunks.map((chunk) =>
    tokenizeForBm25(`${chunk.relativePath} ${chunk.content}`)
  );

  const avgDocLen =
    docTokensList.reduce((sum, tokens) => sum + tokens.length, 0) / Math.max(1, chunks.length);
  const k1 = 1.5;
  const b = 0.75;

  const docFreq = new Map<string, number>();
  for (const tokens of docTokensList) {
    const unique = new Set(tokens);
    for (const term of unique) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
  }

  const normalizedQueryLower = query.toLowerCase();

  const scored = chunks.map((chunk, idx) => {
    const tokens = docTokensList[idx];
    const docLen = Math.max(1, tokens.length);
    const tfMap = new Map<string, number>();
    for (const token of tokens) {
      tfMap.set(token, (tfMap.get(token) ?? 0) + 1);
    }

    let score = 0;
    for (const term of queryTerms) {
      const tf = tfMap.get(term) ?? 0;
      if (tf === 0) continue;
      const df = docFreq.get(term) ?? 0;
      const idf = Math.log(1 + (chunks.length - df + 0.5) / (df + 0.5));
      const numerator = tf * (k1 + 1);
      const denominator = tf + k1 * (1 - b + (b * docLen) / Math.max(1, avgDocLen));
      score += idf * (numerator / denominator);
    }

    // Small bonus when user explicitly names the file or path
    if (
      normalizedQueryLower.includes(chunk.fileName.toLowerCase()) ||
      normalizedQueryLower.includes(chunk.relativePath.toLowerCase())
    ) {
      score += 1.5;
    }

    return {
      chunk,
      score,
    };
  });

  scored.sort((a, bItem) => {
    if (bItem.score !== a.score) {
      return bItem.score - a.score;
    }
    return a.chunk.chunkIndex - bItem.chunk.chunkIndex;
  });

  // Always return up to topK chunks when documents are attached so the model has context
  // even on broad queries ("summarize the attached files")
  const selected = scored.slice(0, Math.min(topK, scored.length));
  return selected.map(({ chunk, score }) => ({
    docId: chunk.docId,
    fileName: chunk.fileName,
    relativePath: chunk.relativePath,
    chunkIndex: chunk.chunkIndex,
    content: chunk.content,
    excerpt: formatExcerpt(chunk.content),
    score: Number(score.toFixed(4)),
    method: 'bm25',
  }));
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

function formatExcerpt(content: string, maxLen = 220): string {
  const singleLine = content.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 3).trimEnd()}...`;
}

async function fetchWithTimeout(
  fetchImpl: FetchFn,
  endpoint: string,
  init: Omit<RequestInit, 'signal'>,
  timeoutMs: number
): Promise<ReturnType<FetchFn>> {
  const signal = AbortSignal.timeout(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Embedding request timed out after ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      reject(err);
    }, timeoutMs + 50);
  });

  try {
    return await Promise.race([
      fetchImpl(endpoint, { ...init, signal }),
      timeoutPromise,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function embedTextsWithNim(
  texts: string[],
  inputType: 'passage' | 'query',
  options: {
    baseUrl: string;
    apiKey: string;
    embedModel: string;
    fetchImpl: FetchFn;
    timeoutMs?: number;
  }
): Promise<number[][] | null> {
  const embedModel = options.embedModel.trim();
  if (texts.length === 0 || !options.apiKey || !embedModel) {
    return null;
  }

  const endpoint = `${options.baseUrl}/embeddings`;
  const results: number[][] = [];
  const timeoutMs = options.timeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS;

  for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
    const batch = texts.slice(i, i + EMBED_BATCH_SIZE);

    try {
      const requestBody: Record<string, unknown> = {
        model: embedModel,
        input: batch,
        encoding_format: 'float',
        truncate: 'END',
      };

      // NVIDIA asymmetric embedqa models require input_type ('passage' | 'query')
      if (embedModel.includes('embedqa') || embedModel.includes('nemoretriever')) {
        requestBody.input_type = inputType;
      }

      let response = await fetchWithTimeout(
        options.fetchImpl,
        endpoint,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${options.apiKey}`,
          },
          body: JSON.stringify(requestBody),
        },
        timeoutMs
      );

      // Retry once without input_type if the target model does not accept it
      if (!response.ok && response.status === 400 && 'input_type' in requestBody) {
        delete requestBody.input_type;
        response = await fetchWithTimeout(
          options.fetchImpl,
          endpoint,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${options.apiKey}`,
            },
            body: JSON.stringify(requestBody),
          },
          timeoutMs
        );
      }

      if (!response.ok) {
        return null;
      }

      const data = (await response.json()) as {
        data?: Array<{ embedding?: number[]; index?: number }>;
      };
      if (!Array.isArray(data.data) || data.data.length !== batch.length) {
        return null;
      }

      const sorted = [...data.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      for (const item of sorted) {
        if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
          return null;
        }
        results.push(item.embedding);
      }
    } catch {
      return null;
    }
  }

  return results;
}

export async function indexChunkEmbeddings(
  chunks: StoredRagChunk[],
  options: {
    baseUrl: string;
    apiKey: string;
    embedModel: string;
    fetchImpl: FetchFn;
    timeoutMs?: number;
  }
): Promise<'embeddings' | 'bm25_fallback'> {
  if (!options.embedModel.trim() || !options.apiKey) {
    for (const chunk of chunks) {
      chunk.embeddingAttempted = true;
    }
    return 'bm25_fallback';
  }

  const missing = chunks.filter((c) => !c.embedding || c.embedding.length === 0);
  if (missing.length === 0) {
    return chunks.length > 0 ? 'embeddings' : 'bm25_fallback';
  }

  for (const chunk of missing) {
    chunk.embeddingAttempted = true;
  }

  const capped = missing.slice(0, MAX_EMBED_CHUNKS_PER_FILE);
  const vectors = await embedTextsWithNim(
    capped.map((c) => `${c.relativePath}\n\n${c.content}`),
    'passage',
    options
  );

  if (!vectors || vectors.length !== capped.length) {
    return 'bm25_fallback';
  }

  for (let i = 0; i < capped.length; i += 1) {
    capped[i].embedding = vectors[i];
  }
  return 'embeddings';
}

export async function retrieveTopChunks(
  query: string,
  chunks: StoredRagChunk[],
  options: {
    baseUrl: string;
    apiKey: string;
    embedModel: string;
    fetchImpl: FetchFn;
    topK?: number;
    timeoutMs?: number;
  }
): Promise<RetrievalResult> {
  const topK = options.topK ?? 5;
  if (chunks.length === 0) {
    return { chunks: [], method: 'bm25' };
  }

  if (!options.embedModel.trim() || !options.apiKey) {
    return {
      method: 'bm25',
      chunks: rankChunksBm25(query, chunks, topK),
    };
  }

  // Only attempt to embed chunks that have never been attempted yet
  const unattempted = chunks.filter((c) => !c.embeddingAttempted && (!c.embedding || c.embedding.length === 0));
  if (unattempted.length > 0) {
    await indexChunkEmbeddings(unattempted, options);
  }

  const embeddedChunks = chunks.filter(
    (c) => Array.isArray(c.embedding) && c.embedding.length > 0
  );

  if (embeddedChunks.length > 0) {
    const queryVectors = await embedTextsWithNim([query], 'query', options);
    const queryVec = queryVectors?.[0];

    if (queryVec && queryVec.length > 0) {
      const bm25Scores = new Map<string, number>();
      for (const bm25Item of rankChunksBm25(query, chunks, chunks.length)) {
        bm25Scores.set(`${bm25Item.docId}:${bm25Item.chunkIndex}`, bm25Item.score);
      }

      const ranked = embeddedChunks
        .filter((c) => c.embedding!.length === queryVec.length)
        .map((chunk) => {
          const sim = cosineSimilarity(queryVec, chunk.embedding!);
          const lexical = bm25Scores.get(`${chunk.docId}:${chunk.chunkIndex}`) ?? 0;
          const combined = sim + Math.min(0.15, lexical * 0.02);
          return { chunk, score: combined };
        });

      if (ranked.length > 0) {
        ranked.sort((a, b) => b.score - a.score);
        return {
          method: 'embeddings',
          chunks: ranked.slice(0, Math.min(topK, ranked.length)).map(({ chunk, score }) => ({
            docId: chunk.docId,
            fileName: chunk.fileName,
            relativePath: chunk.relativePath,
            chunkIndex: chunk.chunkIndex,
            content: chunk.content,
            excerpt: formatExcerpt(chunk.content),
            score: Number(score.toFixed(4)),
            method: 'embeddings',
          })),
        };
      }
    }
  }

  return {
    method: 'bm25',
    chunks: rankChunksBm25(query, chunks, topK),
  };
}

export function buildRagSystemPrompt(
  baseSystemPrompt: string | undefined,
  retrievedChunks: RetrievedChunk[]
): string {
  if (retrievedChunks.length === 0) {
    return baseSystemPrompt ?? '';
  }

  const contextBlocks = retrievedChunks
    .map(
      (chunk) =>
        `<source path="${chunk.relativePath}" chunk="${chunk.chunkIndex}">\n${chunk.content}\n</source>`
    )
    .join('\n\n');

  const ragInstructions = [
    'Use the following uploaded document excerpts to ground your answer whenever relevant.',
    'Always cite the exact file paths (for example, `src/example.ts` or `notes.md`) when referencing information from uploaded documents.',
    'If the uploaded documents do not contain enough information to answer part of the question, state that clearly instead of guessing.',
    '',
    'Uploaded Document Context:',
    contextBlocks,
  ].join('\n');

  if (baseSystemPrompt && baseSystemPrompt.trim().length > 0) {
    return `${baseSystemPrompt.trim()}\n\n${ragInstructions}`;
  }
  return ragInstructions;
}
