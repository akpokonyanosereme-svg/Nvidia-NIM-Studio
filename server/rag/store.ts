import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface StoredRagChunk {
  docId: string;
  fileName: string;
  relativePath: string;
  chunkIndex: number;
  content: string;
  embedding?: number[];
  embeddingAttempted?: boolean;
}

export interface StoredRagDocument {
  docId: string;
  fileName: string;
  relativePath: string;
  sizeBytes: number;
  ext: string;
  chunkCount: number;
  chunks: StoredRagChunk[];
  createdAt: number;
  embeddingStatus: 'embeddings' | 'bm25_fallback';
}

export interface RagDocumentSummary {
  docId: string;
  fileName: string;
  relativePath: string;
  sizeBytes: number;
  ext: string;
  chunkCount: number;
  createdAt: number;
  embeddingStatus: 'embeddings' | 'bm25_fallback';
}

export const MAX_DOCS_PER_SESSION = 250;
export const MAX_CHUNKS_PER_SESSION = 3000;
export const MAX_RAG_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILES_PER_UPLOAD = 100;

export function isValidSessionId(sessionId: string): boolean {
  return /^[a-zA-Z0-9_-]{1,80}$/.test(sessionId);
}

export function getDefaultRagStorePath(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  return path.join(os.tmpdir(), `nvidia-nim-studio-data-${uid}`, 'rag-store.json');
}

export interface RagStoreOptions {
  persistFilePath?: string | null;
}

export class RagStore {
  private readonly sessions = new Map<string, Map<string, StoredRagDocument>>();
  private readonly persistFilePath: string | null;

  constructor(options: RagStoreOptions = {}) {
    this.persistFilePath = options.persistFilePath ?? null;
    if (this.persistFilePath) {
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    if (!this.persistFilePath) return;
    try {
      if (!fs.existsSync(this.persistFilePath)) return;
      const raw = fs.readFileSync(this.persistFilePath, 'utf8');
      if (!raw.trim()) return;
      const parsed = JSON.parse(raw) as {
        sessions?: Record<string, StoredRagDocument[]>;
      };
      if (!parsed || typeof parsed !== 'object' || !parsed.sessions) return;

      for (const [sessionId, docs] of Object.entries(parsed.sessions)) {
        if (!isValidSessionId(sessionId) || !Array.isArray(docs)) continue;
        const map = new Map<string, StoredRagDocument>();
        for (const doc of docs) {
          if (doc && typeof doc.docId === 'string' && Array.isArray(doc.chunks)) {
            map.set(doc.docId, doc);
          }
        }
        if (map.size > 0) {
          this.sessions.set(sessionId, map);
        }
      }
    } catch {
      // Ignore corrupt or missing store files gracefully
    }
  }

  private persistToDisk(): void {
    if (!this.persistFilePath) return;
    try {
      const dir = path.dirname(this.persistFilePath);
      fs.mkdirSync(dir, { recursive: true });
      const serializable: Record<string, StoredRagDocument[]> = {};
      for (const [sessionId, docs] of this.sessions.entries()) {
        serializable[sessionId] = Array.from(docs.values());
      }
      const tempPath = `${this.persistFilePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(tempPath, JSON.stringify({ sessions: serializable }), 'utf8');
      fs.renameSync(tempPath, this.persistFilePath);
    } catch {
      // Ignore transient disk write failures safely
    }
  }

  upsertDocuments(sessionId: string, docs: StoredRagDocument[]): RagDocumentSummary[] {
    let sessionDocs = this.sessions.get(sessionId);
    if (!sessionDocs) {
      sessionDocs = new Map<string, StoredRagDocument>();
      this.sessions.set(sessionId, sessionDocs);
    }

    for (const doc of docs) {
      for (const [existingId, existingDoc] of sessionDocs.entries()) {
        if (existingDoc.relativePath === doc.relativePath) {
          sessionDocs.delete(existingId);
          break;
        }
      }

      if (sessionDocs.size >= MAX_DOCS_PER_SESSION) {
        const oldestKey = sessionDocs.keys().next().value;
        if (oldestKey) {
          sessionDocs.delete(oldestKey);
        }
      }

      sessionDocs.set(doc.docId, doc);
    }

    let totalChunks = 0;
    for (const doc of sessionDocs.values()) {
      totalChunks += doc.chunks.length;
    }
    while (totalChunks > MAX_CHUNKS_PER_SESSION && sessionDocs.size > 1) {
      const oldestKey = sessionDocs.keys().next().value;
      if (!oldestKey) break;
      const removed = sessionDocs.get(oldestKey);
      sessionDocs.delete(oldestKey);
      totalChunks -= removed?.chunks.length ?? 0;
    }

    this.persistToDisk();
    return docs.map(toDocumentSummary);
  }

  listDocuments(sessionId: string): RagDocumentSummary[] {
    const sessionDocs = this.sessions.get(sessionId);
    if (!sessionDocs) return [];
    return Array.from(sessionDocs.values()).map(toDocumentSummary);
  }

  getChunks(sessionId: string): StoredRagChunk[] {
    const sessionDocs = this.sessions.get(sessionId);
    if (!sessionDocs) return [];
    const chunks: StoredRagChunk[] = [];
    for (const doc of sessionDocs.values()) {
      chunks.push(...doc.chunks);
    }
    return chunks;
  }

  removeDocument(sessionId: string, docId: string): boolean {
    const sessionDocs = this.sessions.get(sessionId);
    if (!sessionDocs) return false;
    const deleted = sessionDocs.delete(docId);
    if (sessionDocs.size === 0) {
      this.sessions.delete(sessionId);
    }
    if (deleted) {
      this.persistToDisk();
    }
    return deleted;
  }

  clearSession(sessionId: string): void {
    if (this.sessions.delete(sessionId)) {
      this.persistToDisk();
    }
  }
}

export function createDocumentId(): string {
  return crypto.randomUUID();
}

export function toDocumentSummary(doc: StoredRagDocument): RagDocumentSummary {
  return {
    docId: doc.docId,
    fileName: doc.fileName,
    relativePath: doc.relativePath,
    sizeBytes: doc.sizeBytes,
    ext: doc.ext,
    chunkCount: doc.chunkCount,
    createdAt: doc.createdAt,
    embeddingStatus: doc.embeddingStatus,
  };
}
