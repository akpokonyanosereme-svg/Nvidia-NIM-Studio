export const SUPPORTED_RAG_DOCUMENT_EXTENSIONS = [
  '.pdf',
  '.docx',
  '.xlsx',
  '.xls',
  '.csv',
  '.txt',
  '.md',
  '.json',
  '.yaml',
  '.yml',
  '.xml',
  '.html',
  '.sql',
  '.sh',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.c',
  '.cpp',
  '.cs',
  '.rb',
  '.php',
  '.swift',
  '.kt',
] as const;

export const SUPPORTED_ARCHIVE_EXTENSIONS = ['.zip', '.tar', '.tgz', '.tar.gz'] as const;

export const SUPPORTED_UPLOAD_ACCEPT = [
  ...SUPPORTED_RAG_DOCUMENT_EXTENSIONS,
  ...SUPPORTED_ARCHIVE_EXTENSIONS,
].join(',');

export const SUPPORTED_RAG_DOCUMENT_SET = new Set<string>(SUPPORTED_RAG_DOCUMENT_EXTENSIONS);

export const IGNORED_FOLDER_NAMES = new Set<string>([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.vite',
  '__pycache__',
  '.ds_store',
  '__macosx',
]);

export const IGNORED_BINARY_EXECUTABLE_EXTENSIONS = new Set<string>([
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.wasm',
  '.o',
  '.a',
  '.obj',
  '.lib',
  '.class',
  '.pyc',
  '.pyo',
  '.jar',
  '.war',
  '.msi',
  '.deb',
  '.rpm',
  '.dmg',
  '.iso',
  '.com',
  '.sys',
]);

export function getNormalizedDocExtension(fileName: string): string {
  const lower = fileName.trim().toLowerCase();
  const dotIdx = lower.lastIndexOf('.');
  if (dotIdx <= 0) return '';
  return lower.slice(dotIdx);
}

export function getArchiveExtension(fileName: string): '.zip' | '.tar' | '.tgz' | '.tar.gz' | null {
  const lower = fileName.trim().toLowerCase();
  if (lower.endsWith('.tar.gz')) return '.tar.gz';
  if (lower.endsWith('.tgz')) return '.tgz';
  if (lower.endsWith('.tar')) return '.tar';
  if (lower.endsWith('.zip')) return '.zip';
  return null;
}

export function isArchiveFileName(fileName: string): boolean {
  return getArchiveExtension(fileName) !== null;
}

export function isSupportedRagDocumentExtension(fileName: string): boolean {
  return SUPPORTED_RAG_DOCUMENT_SET.has(getNormalizedDocExtension(fileName));
}

export function isSupportedUploadFileName(fileName: string): boolean {
  return isSupportedRagDocumentExtension(fileName) || isArchiveFileName(fileName);
}

export function sanitizeArchiveOrFolderPath(rawPath: string, fallbackName = 'document.txt'): string {
  const normalizedSlashes = rawPath.replace(/\\/g, '/').replace(/\0/g, '').trim();
  const segments = normalizedSlashes
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.' && s !== '..');

  if (segments.length === 0) {
    return fallbackName.replace(/[\\/\0]/g, '').trim() || 'document.txt';
  }
  return segments.join('/').slice(0, 260);
}

export function shouldIgnoreRelativePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  const segments = normalized
    .split('/')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (segments.some((segment) => IGNORED_FOLDER_NAMES.has(segment))) {
    return true;
  }

  const last = segments[segments.length - 1] ?? '';
  if (last === 'thumbs.db' || last.startsWith('._')) {
    return true;
  }

  const ext = getNormalizedDocExtension(last);
  if (ext && IGNORED_BINARY_EXECUTABLE_EXTENSIONS.has(ext)) {
    return true;
  }

  return false;
}
