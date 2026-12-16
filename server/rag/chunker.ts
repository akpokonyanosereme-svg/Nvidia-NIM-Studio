import {
  getNormalizedDocExtension,
  isSupportedRagDocumentExtension,
  sanitizeArchiveOrFolderPath,
  SUPPORTED_RAG_DOCUMENT_SET,
} from '../../shared/ragFormats.ts';

export const SUPPORTED_RAG_EXTENSIONS = SUPPORTED_RAG_DOCUMENT_SET;

export const DEFAULT_CHUNK_SIZE = 900;
export const DEFAULT_CHUNK_OVERLAP = 150;
export const MAX_DOCUMENT_CHARS = 500_000;
export const MAX_CHUNKS_PER_FILE = 300;
export const MAX_PDF_PAGES = 150;

export function getNormalizedExtension(fileName: string): string {
  return getNormalizedDocExtension(fileName);
}

export function isSupportedRagExtension(fileName: string): boolean {
  return isSupportedRagDocumentExtension(fileName);
}

/**
 * Normalizes uploaded file/folder relative paths and strips any traversal or control chars.
 */
export function sanitizeRelativePath(rawPath: string, fallbackName = 'document.txt'): string {
  return sanitizeArchiveOrFolderPath(rawPath, fallbackName);
}

/**
 * Strips script/style/svg blocks, HTML comments, base64 data URIs, and markup tags
 * from HTML documents so large web/game files index their readable text cleanly.
 */
export function cleanHtmlForRag(rawHtml: string): string {
  let cleaned = rawHtml
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '\n')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '\n')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '\n')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '\n')
    .replace(/<!--[\s\S]*?-->/g, '\n')
    .replace(/data:[a-zA-Z0-9/+.-]+(?:;[a-zA-Z0-9=.-]+)*;base64,[A-Za-z0-9+/=\s]+/gi, ' ')
    .replace(/data:[^\s"'`>)]{64,}/gi, ' ')
    .replace(
      /<\/?(?:title|p|div|section|article|header|footer|main|aside|nav|h[1-6]|li|ul|ol|tr|td|th|br|hr|blockquote|pre|label|button|option)[^>]*>/gi,
      '\n'
    )
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");

  cleaned = cleaned
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');

  return cleaned.trim();
}

export function chunkText(
  rawText: string,
  chunkSize = DEFAULT_CHUNK_SIZE,
  overlap = DEFAULT_CHUNK_OVERLAP,
  maxChunks = MAX_CHUNKS_PER_FILE
): string[] {
  const normalized = rawText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();

  if (!normalized) {
    return [];
  }

  const clampedChunkSize = Math.max(200, Math.min(2000, chunkSize));
  const clampedOverlap = Math.max(0, Math.min(Math.floor(clampedChunkSize / 2), overlap));
  const clampedMaxChunks = Math.max(1, maxChunks);

  if (normalized.length <= clampedChunkSize) {
    return [normalized];
  }

  const chunks: string[] = [];
  let start = 0;

  while (start < normalized.length && chunks.length < clampedMaxChunks) {
    let end = Math.min(start + clampedChunkSize, normalized.length);

    if (end < normalized.length) {
      const searchStart = Math.max(start + Math.floor(clampedChunkSize * 0.6), start + 1);
      const slice = normalized.slice(searchStart, end);
      const paraBreak = slice.lastIndexOf('\n\n');
      const lineBreak = slice.lastIndexOf('\n');
      const sentenceBreak = Math.max(
        slice.lastIndexOf('. '),
        slice.lastIndexOf('! '),
        slice.lastIndexOf('? ')
      );
      const wordBreak = slice.lastIndexOf(' ');

      if (paraBreak !== -1) {
        end = searchStart + paraBreak;
      } else if (lineBreak !== -1) {
        end = searchStart + lineBreak;
      } else if (sentenceBreak !== -1) {
        end = searchStart + sentenceBreak + 1;
      } else if (wordBreak !== -1) {
        end = searchStart + wordBreak;
      }
    }

    const piece = normalized.slice(start, end).trim();
    if (piece.length > 0) {
      chunks.push(piece);
    }

    if (end >= normalized.length) {
      break;
    }

    const nextStart = Math.max(end - clampedOverlap, start + 1);
    start = nextStart;
  }

  return chunks;
}

export async function extractTextFromBuffer(buffer: Buffer, ext: string): Promise<string> {
  if (ext === '.pdf') {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      verbosity: 0,
      useSystemFonts: true,
      disableFontFace: true,
    });

    try {
      const doc = await loadingTask.promise;
      const pageCount = Math.min(doc.numPages, MAX_PDF_PAGES);
      const pages: string[] = [];
      let totalChars = 0;

      for (let pageNum = 1; pageNum <= pageCount; pageNum += 1) {
        const page = await doc.getPage(pageNum);
        const content = await page.getTextContent();
        const pageText = content.items
          .map((item) => ('str' in item && typeof item.str === 'string' ? item.str : ''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();

        if (pageText) {
          pages.push(pageText);
          totalChars += pageText.length;
        }
        if (totalChars >= MAX_DOCUMENT_CHARS) {
          break;
        }
      }

      await doc.cleanup();
      return pages.join('\n\n').slice(0, MAX_DOCUMENT_CHARS);
    } finally {
      await loadingTask.destroy();
    }
  }

  if (ext === '.docx') {
    const mammothModule = await import('mammoth');
    const mammothApi =
      (mammothModule as unknown as { default?: typeof mammothModule }).default ?? mammothModule;
    const result = await mammothApi.extractRawText({ buffer });
    return (result.value || '').trim().slice(0, MAX_DOCUMENT_CHARS);
  }

  if (ext === '.xlsx' || ext === '.xls') {
    const xlsxModule = await import('xlsx');
    const XLSX = (xlsxModule as unknown as { default?: typeof xlsxModule }).default ?? xlsxModule;
    const workbook = XLSX.read(buffer, {
      type: 'buffer',
      cellFormula: false,
      cellHTML: false,
      cellNF: false,
    });
    const sections: string[] = [];
    for (const sheetName of workbook.SheetNames.slice(0, 30)) {
      const sheet = workbook.Sheets[sheetName];
      if (!sheet) continue;
      const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false }).trim();
      if (csv) {
        sections.push(`## Sheet: ${sheetName}\n${csv}`);
      }
    }
    return sections.join('\n\n').slice(0, MAX_DOCUMENT_CHARS);
  }

  // Reject binary payloads masquerading as text/code extensions
  const sampleLimit = Math.min(buffer.length, 8192);
  for (let i = 0; i < sampleLimit; i += 1) {
    if (buffer[i] === 0) {
      throw new Error('File appears to contain binary data rather than UTF-8 text.');
    }
  }

  const decoded = buffer.toString('utf8');
  if (ext === '.html') {
    const cleanedHtml = cleanHtmlForRag(decoded);
    return cleanedHtml.slice(0, MAX_DOCUMENT_CHARS);
  }

  const cleanedText = decoded.replace(
    /data:[a-zA-Z0-9/+.-]+(?:;[a-zA-Z0-9=.-]+)*;base64,[A-Za-z0-9+/=\s]{64,}/gi,
    '[base64-data-removed]'
  );
  return cleanedText.slice(0, MAX_DOCUMENT_CHARS);
}
