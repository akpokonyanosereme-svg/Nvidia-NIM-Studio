import type { RagAttachment } from '../types/chat';
import { getApiAuthHeaders } from './apiKeyStore';
import { extractArchiveBuffer } from '../../shared/archiveExtractor';
import {
  IGNORED_FOLDER_NAMES,
  isArchiveFileName,
  isSupportedRagDocumentExtension,
  isSupportedUploadFileName,
  shouldIgnoreRelativePath,
  SUPPORTED_RAG_DOCUMENT_EXTENSIONS,
  SUPPORTED_UPLOAD_ACCEPT,
} from '../../shared/ragFormats';

export const SUPPORTED_RAG_EXTENSIONS = SUPPORTED_RAG_DOCUMENT_EXTENSIONS;
export const SUPPORTED_RAG_ACCEPT = SUPPORTED_UPLOAD_ACCEPT;
export { IGNORED_FOLDER_NAMES, isArchiveFileName, shouldIgnoreRelativePath };

export interface UploadEntry {
  file: File;
  relativePath: string;
  folderName?: string;
  isArchive?: boolean;
}

export interface SkippedUploadEntry {
  fileName: string;
  relativePath: string;
  folderName?: string;
  isArchive?: boolean;
  sizeBytes: number;
  status: 'unsupported' | 'error';
  reason: string;
}

export interface PreparedUploadBatch {
  entries: UploadEntry[];
  skipped: SkippedUploadEntry[];
}

export function extractTopFolderName(relativePath: string): string | undefined {
  const normalized = relativePath.replace(/\\/g, '/').trim();
  const segments = normalized.split('/').filter((s) => s.length > 0 && s !== '.' && s !== '..');
  return segments.length > 1 ? segments[0] : undefined;
}

export interface ServerRagDocument {
  docId: string;
  fileName: string;
  relativePath: string;
  sizeBytes: number;
  ext: string;
  chunkCount: number;
  createdAt: number;
  embeddingStatus: 'embeddings' | 'bm25_fallback';
}

export interface RagIndexResponse {
  sessionId: string;
  indexed: ServerRagDocument[];
  skipped: Array<{
    fileName: string;
    relativePath: string;
    sizeBytes: number;
    status: 'unsupported' | 'error';
    reason: string;
  }>;
  totalSessionDocuments: number;
}

export function isSupportedFileName(fileName: string): boolean {
  return isSupportedUploadFileName(fileName);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

export function fileListToUploadEntries(
  fileList: FileList | File[],
  options: { fromFolder?: boolean } = {}
): UploadEntry[] {
  const arr = Array.from(fileList);
  const entries: UploadEntry[] = [];

  for (const file of arr) {
    const withRel = file as File & { webkitRelativePath?: string };
    const relativePath =
      withRel.webkitRelativePath && withRel.webkitRelativePath.trim()
        ? withRel.webkitRelativePath.trim().replace(/\\/g, '/')
        : file.name;

    if (shouldIgnoreRelativePath(relativePath)) {
      continue;
    }

    const archiveFile = isArchiveFileName(file.name);
    const folderName = archiveFile
      ? file.name
      : options.fromFolder
        ? extractTopFolderName(relativePath) ?? 'Folder'
        : undefined;

    entries.push({ file, relativePath, folderName, isArchive: archiveFile });
  }

  return entries;
}

export async function expandUploadEntries(rawEntries: UploadEntry[]): Promise<PreparedUploadBatch> {
  const entries: UploadEntry[] = [];
  const skipped: SkippedUploadEntry[] = [];

  for (const entry of rawEntries) {
    if (!isArchiveFileName(entry.file.name)) {
      if (!isSupportedRagDocumentExtension(entry.file.name)) {
        skipped.push({
          fileName: entry.file.name,
          relativePath: entry.relativePath,
          folderName: entry.folderName,
          isArchive: entry.isArchive,
          sizeBytes: entry.file.size,
          status: 'unsupported',
          reason: 'Unsupported file extension',
        });
      } else {
        entries.push(entry);
      }
      continue;
    }

    try {
      const ab = await entry.file.arrayBuffer();
      const result = extractArchiveBuffer(new Uint8Array(ab), entry.file.name);

      for (const item of result.extracted) {
        const extractedFile = new File([new Uint8Array(item.bytes)], item.fileName, {
          type: 'application/octet-stream',
        });
        entries.push({
          file: extractedFile,
          relativePath: item.relativePath,
          folderName: result.archiveName,
          isArchive: true,
        });
      }

      for (const item of result.skipped) {
        skipped.push({
          fileName: item.fileName,
          relativePath: item.relativePath,
          folderName: result.archiveName,
          isArchive: true,
          sizeBytes: item.sizeBytes,
          status: item.status,
          reason: item.reason,
        });
      }

      if (result.extracted.length === 0 && result.skipped.length === 0) {
        skipped.push({
          fileName: entry.file.name,
          relativePath: entry.relativePath,
          folderName: result.archiveName,
          isArchive: true,
          sizeBytes: entry.file.size,
          status: 'error',
          reason: 'Archive contained no supported documents.',
        });
      }
    } catch (err: unknown) {
      skipped.push({
        fileName: entry.file.name,
        relativePath: entry.relativePath,
        folderName: entry.file.name,
        isArchive: true,
        sizeBytes: entry.file.size,
        status: 'error',
        reason: err instanceof Error ? err.message : 'Failed to extract archive.',
      });
    }
  }

  return { entries, skipped };
}

interface FileSystemEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath?: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: FileSystemEntryLike[]) => void,
      error?: (err: unknown) => void
    ) => void;
  };
}

async function readAllDirectoryEntries(entry: FileSystemEntryLike): Promise<FileSystemEntryLike[]> {
  if (!entry.createReader) return [];
  const reader = entry.createReader();
  const all: FileSystemEntryLike[] = [];
  while (true) {
    const batch = await new Promise<FileSystemEntryLike[]>((resolve) => {
      reader.readEntries(
        (entries) => resolve(entries),
        () => resolve([])
      );
    });
    if (batch.length === 0) break;
    all.push(...batch);
  }
  return all;
}

async function collectEntryFiles(
  entry: FileSystemEntryLike,
  prefix = '',
  rootFolderName?: string
): Promise<UploadEntry[]> {
  if (IGNORED_FOLDER_NAMES.has(entry.name.trim().toLowerCase())) {
    return [];
  }

  if (entry.isFile && entry.file) {
    const file = await new Promise<File | null>((resolve) => {
      entry.file!(
        (f) => resolve(f),
        () => resolve(null)
      );
    });
    if (!file) return [];
    const relativePath = prefix ? `${prefix}/${file.name}` : file.name;
    if (shouldIgnoreRelativePath(relativePath)) {
      return [];
    }
    const isArc = isArchiveFileName(file.name);
    return [
      {
        file,
        relativePath,
        folderName: isArc ? file.name : rootFolderName,
        isArchive: isArc,
      },
    ];
  }

  if (entry.isDirectory) {
    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    const folderRoot = rootFolderName ?? entry.name;
    const children = await readAllDirectoryEntries(entry);
    const nested = await Promise.all(
      children.map((child) => collectEntryFiles(child, nextPrefix, folderRoot))
    );
    return nested.flat();
  }

  return [];
}

export async function extractDroppedEntries(dataTransfer: DataTransfer): Promise<UploadEntry[]> {
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const entries: FileSystemEntryLike[] = items
    .map((item): FileSystemEntryLike | null => {
      const withEntry = item as unknown as {
        webkitGetAsEntry?: () => FileSystemEntryLike | null;
      };
      return typeof withEntry.webkitGetAsEntry === 'function'
        ? withEntry.webkitGetAsEntry()
        : null;
    })
    .filter((entry): entry is FileSystemEntryLike => entry !== null);

  if (entries.length > 0) {
    const collected = await Promise.all(entries.map((entry) => collectEntryFiles(entry)));
    const flat = collected.flat();
    if (flat.length > 0) {
      return flat;
    }
  }

  return fileListToUploadEntries(dataTransfer.files);
}

const INDEX_TIMEOUT_MS = 20_000;
const UPLOAD_BATCH_SIZE = 45;

async function indexSingleBatch(
  sessionId: string,
  entries: UploadEntry[]
): Promise<RagIndexResponse> {
  const formData = new FormData();
  formData.append('sessionId', sessionId);
  formData.append(
    'relativePaths',
    JSON.stringify(entries.map((entry) => entry.relativePath))
  );
  for (const entry of entries) {
    formData.append('files', entry.file, entry.file.name);
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), INDEX_TIMEOUT_MS);

  try {
    const response = await fetch('/api/rag/index', {
      method: 'POST',
      headers: {
        ...getApiAuthHeaders(),
      },
      body: formData,
      signal: controller.signal,
    });

    if (!response.ok) {
      let message = `Document indexing failed (${response.status}).`;
      try {
        const errData = (await response.json()) as { error?: { message?: string } };
        if (errData.error?.message) {
          message = errData.error.message;
        }
      } catch {
        // Keep fallback message
      }
      throw new Error(message);
    }

    return (await response.json()) as RagIndexResponse;
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Document indexing timed out after 20s. Try smaller or fewer files.');
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function indexRagEntries(
  sessionId: string,
  entries: UploadEntry[]
): Promise<RagIndexResponse> {
  const indexed: ServerRagDocument[] = [];
  const skipped: RagIndexResponse['skipped'] = [];
  let totalSessionDocuments = 0;

  for (let i = 0; i < entries.length; i += UPLOAD_BATCH_SIZE) {
    const batch = entries.slice(i, i + UPLOAD_BATCH_SIZE);
    const res = await indexSingleBatch(sessionId, batch);
    indexed.push(...res.indexed);
    skipped.push(...res.skipped);
    totalSessionDocuments = res.totalSessionDocuments;
  }

  return {
    sessionId,
    indexed,
    skipped,
    totalSessionDocuments,
  };
}

export async function fetchRagDocuments(
  sessionId: string,
  signal?: AbortSignal
): Promise<RagAttachment[]> {
  try {
    const res = await fetch(
      `/api/rag/documents?sessionId=${encodeURIComponent(sessionId)}`,
      { signal }
    );
    if (!res.ok) return [];
    const data = (await res.json()) as { documents?: ServerRagDocument[] };
    const docs = Array.isArray(data.documents) ? data.documents : [];
    return docs.map((doc) => {
      const topFolder = extractTopFolderName(doc.relativePath);
      return {
        id: doc.docId,
        docId: doc.docId,
        fileName: doc.fileName,
        relativePath: doc.relativePath,
        folderName: topFolder,
        isArchive: topFolder ? isArchiveFileName(topFolder) : false,
        sizeBytes: doc.sizeBytes,
        chunkCount: doc.chunkCount,
        status: 'ready',
      };
    });
  } catch {
    return [];
  }
}

export async function deleteRagDocument(sessionId: string, docId: string): Promise<void> {
  try {
    await fetch(
      `/api/rag/documents/${encodeURIComponent(docId)}?sessionId=${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' }
    );
  } catch {
    // Ignore network cleanup failure
  }
}

export async function clearRagDocuments(sessionId: string): Promise<void> {
  try {
    await fetch(`/api/rag/documents?sessionId=${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    });
  } catch {
    // Ignore network cleanup failure
  }
}
