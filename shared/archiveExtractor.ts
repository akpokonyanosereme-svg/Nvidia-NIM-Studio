import { gunzipSync, unzipSync } from 'fflate';
import {
  getArchiveExtension,
  isSupportedRagDocumentExtension,
  sanitizeArchiveOrFolderPath,
  shouldIgnoreRelativePath,
} from './ragFormats.ts';

export const MAX_ARCHIVE_ENTRIES = 250;
export const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 25 * 1024 * 1024;
export const MAX_ARCHIVE_FILE_BYTES = 10 * 1024 * 1024;

export interface ExtractedArchiveFile {
  fileName: string;
  relativePath: string;
  archiveName: string;
  bytes: Uint8Array;
}

export interface SkippedArchiveFile {
  fileName: string;
  relativePath: string;
  archiveName: string;
  sizeBytes: number;
  status: 'unsupported' | 'error';
  reason: string;
}

export interface ArchiveExtractionResult {
  archiveName: string;
  extracted: ExtractedArchiveFile[];
  skipped: SkippedArchiveFile[];
  ignoredCount: number;
}

function readAscii(bytes: Uint8Array, start: number, length: number): string {
  let out = '';
  const end = Math.min(bytes.length, start + length);
  for (let i = start; i < end; i += 1) {
    const code = bytes[i];
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out;
}

function parseOctal(bytes: Uint8Array, start: number, length: number): number {
  const raw = readAscii(bytes, start, length).trim().replace(/\0/g, '');
  if (!raw) return 0;
  const parsed = parseInt(raw, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function parseTarBuffer(tarBytes: Uint8Array): Array<{ path: string; bytes: Uint8Array }> {
  const entries: Array<{ path: string; bytes: Uint8Array }> = [];
  let offset = 0;
  let totalUncompressed = 0;
  let paxPathOverride: string | null = null;

  while (offset + 512 <= tarBytes.length) {
    // Check 512-byte zero block (end of archive)
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (tarBytes[offset + i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const name = readAscii(tarBytes, offset, 100);
    const size = parseOctal(tarBytes, offset + 124, 12);
    const typeFlagChar = String.fromCharCode(tarBytes[offset + 156] || 48);
    const prefix = readAscii(tarBytes, offset + 345, 155);

    const dataStart = offset + 512;
    const paddedSize = Math.ceil(size / 512) * 512;
    if (dataStart + size > tarBytes.length) {
      break;
    }

    const content = tarBytes.subarray(dataStart, dataStart + size);

    // Handle GNU longname ('L') or PAX extended header ('x')
    if (typeFlagChar === 'L') {
      paxPathOverride = new TextDecoder().decode(content).replace(/\0+$/, '').trim();
    } else if (typeFlagChar === 'x') {
      const paxText = new TextDecoder().decode(content);
      const match = /\d+ path=([^\n]+)/.exec(paxText);
      if (match?.[1]) {
        paxPathOverride = match[1].trim();
      }
    } else if (typeFlagChar === '0' || typeFlagChar === '\0' || typeFlagChar === '7') {
      const rawPath = paxPathOverride || (prefix ? `${prefix}/${name}` : name);
      paxPathOverride = null;

      if (rawPath && size <= MAX_ARCHIVE_FILE_BYTES) {
        totalUncompressed += size;
        if (totalUncompressed > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
          throw new Error('Archive exceeds 25 MB uncompressed extraction limit.');
        }
        entries.push({ path: rawPath, bytes: new Uint8Array(content) });
        if (entries.length > MAX_ARCHIVE_ENTRIES * 4) {
          break;
        }
      }
    } else {
      paxPathOverride = null;
    }

    offset = dataStart + paddedSize;
  }

  return entries;
}

function getBaseFileName(relPath: string): string {
  const parts = relPath.split('/');
  return parts[parts.length - 1] || relPath;
}

export function extractArchiveBuffer(
  archiveBytes: Uint8Array,
  archiveFileName: string
): ArchiveExtractionResult {
  const ext = getArchiveExtension(archiveFileName);
  const safeArchiveName = sanitizeArchiveOrFolderPath(archiveFileName, 'archive.zip')
    .split('/')
    .pop() || 'archive.zip';

  if (!ext) {
    throw new Error(`Unsupported archive format for "${safeArchiveName}".`);
  }

  const rawEntries: Array<{ path: string; bytes: Uint8Array }> = [];
  let ignoredCount = 0;

  if (ext === '.zip') {
    let totalBytes = 0;
    let count = 0;
    const files = unzipSync(archiveBytes, {
      filter(file) {
        if (file.name.endsWith('/')) return false;
        const clean = sanitizeArchiveOrFolderPath(file.name, '');
        if (!clean || shouldIgnoreRelativePath(clean)) {
          ignoredCount += 1;
          return false;
        }
        if (file.originalSize > MAX_ARCHIVE_FILE_BYTES) {
          return true; // Let post-filter report skipped size error cleanly if needed, or skip huge binary
        }
        totalBytes += file.originalSize;
        count += 1;
        if (count > MAX_ARCHIVE_ENTRIES * 2 || totalBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
          return false;
        }
        return true;
      },
    });

    for (const [entryPath, data] of Object.entries(files)) {
      if (entryPath.endsWith('/')) continue;
      rawEntries.push({ path: entryPath, bytes: data });
    }
  } else if (ext === '.tar') {
    rawEntries.push(...parseTarBuffer(archiveBytes));
  } else {
    // .tgz or .tar.gz
    const tarBytes = gunzipSync(archiveBytes);
    if (tarBytes.byteLength > MAX_ARCHIVE_UNCOMPRESSED_BYTES * 2) {
      throw new Error('Compressed tar archive exceeds safe extraction limit.');
    }
    rawEntries.push(...parseTarBuffer(tarBytes));
  }

  const extracted: ExtractedArchiveFile[] = [];
  const skipped: SkippedArchiveFile[] = [];

  for (const item of rawEntries) {
    const cleanInner = sanitizeArchiveOrFolderPath(item.path, '');
    if (!cleanInner) continue;

    if (shouldIgnoreRelativePath(cleanInner)) {
      ignoredCount += 1;
      continue;
    }

    const fileName = getBaseFileName(cleanInner);
    const fullRelativePath = `${safeArchiveName}/${cleanInner}`;

    if (item.bytes.byteLength > MAX_ARCHIVE_FILE_BYTES) {
      skipped.push({
        fileName,
        relativePath: fullRelativePath,
        archiveName: safeArchiveName,
        sizeBytes: item.bytes.byteLength,
        status: 'error',
        reason: 'File inside archive exceeds 10 MB limit.',
      });
      continue;
    }

    if (!isSupportedRagDocumentExtension(fileName)) {
      skipped.push({
        fileName,
        relativePath: fullRelativePath,
        archiveName: safeArchiveName,
        sizeBytes: item.bytes.byteLength,
        status: 'unsupported',
        reason: 'Unsupported file format inside archive.',
      });
      continue;
    }

    if (extracted.length >= MAX_ARCHIVE_ENTRIES) {
      skipped.push({
        fileName,
        relativePath: fullRelativePath,
        archiveName: safeArchiveName,
        sizeBytes: item.bytes.byteLength,
        status: 'error',
        reason: `Archive file cap (${MAX_ARCHIVE_ENTRIES} files) reached.`,
      });
      continue;
    }

    extracted.push({
      fileName,
      relativePath: fullRelativePath,
      archiveName: safeArchiveName,
      bytes: item.bytes,
    });
  }

  return {
    archiveName: safeArchiveName,
    extracted,
    skipped,
    ignoredCount,
  };
}
