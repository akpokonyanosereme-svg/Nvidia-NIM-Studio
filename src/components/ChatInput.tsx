import { useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import {
  AlertCircle,
  ArrowUp,
  AudioLines,
  CheckCircle2,
  FileArchive,
  FileText,
  Folder,
  FolderUp,
  Loader2,
  Paperclip,
  Square,
  X,
} from 'lucide-react';
import type { RagAttachment } from '../types/chat';
import {
  extractDroppedEntries,
  fileListToUploadEntries,
  formatBytes,
  SUPPORTED_RAG_ACCEPT,
  type UploadEntry,
} from '../lib/ragClient';
import type { VoiceModeState } from '../lib/voiceEngine';
import { VoiceModeBar } from './VoiceModeBar';

interface ChatInputProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  isStreaming: boolean;
  disabled?: boolean;
  contextHint: string;
  attachments: RagAttachment[];
  onAttachEntries: (entries: UploadEntry[]) => void;
  onRemoveAttachment: (id: string) => void;
  onRemoveFolder: (folderName: string) => void;
  onClearAttachments: () => void;
  isVoiceModeOpen?: boolean;
  voiceState?: VoiceModeState;
  voiceMicLevel?: number;
  voiceTranscript?: string;
  voiceNotice?: string | null;
  isVoiceMuted?: boolean;
  onToggleVoiceMode?: () => void;
  onToggleVoiceMute?: () => void;
  onInterruptVoice?: () => void;
  onSendVoiceTranscriptNow?: () => void;
}

interface FolderChipGroup {
  kind: 'folder';
  folderName: string;
  isArchive: boolean;
  items: RagAttachment[];
  readyCount: number;
  skippedCount: number;
  totalBytes: number;
  status: RagAttachment['status'];
  error?: string;
}

interface FileChipItem {
  kind: 'file';
  attachment: RagAttachment;
}

type DisplayChip = FolderChipGroup | FileChipItem;

export function ChatInput({
  value,
  onChange,
  onSend,
  onStop,
  isStreaming,
  disabled = false,
  contextHint,
  attachments,
  onAttachEntries,
  onRemoveAttachment,
  onRemoveFolder,
  onClearAttachments,
  isVoiceModeOpen = false,
  voiceState = 'idle',
  voiceMicLevel = 0,
  voiceTranscript = '',
  voiceNotice = null,
  isVoiceMuted = false,
  onToggleVoiceMode,
  onToggleVoiceMute,
  onInterruptVoice,
  onSendVoiceTranscriptNow,
}: ChatInputProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const [isDraggingOver, setIsDraggingOver] = useState(false);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [value]);

  // Set webkitdirectory & directory imperatively for cross-browser folder selection
  useEffect(() => {
    if (folderInputRef.current) {
      folderInputRef.current.setAttribute('webkitdirectory', '');
      folderInputRef.current.setAttribute('directory', '');
    }
  }, []);

  const displayChips = useMemo<DisplayChip[]>(() => {
    const result: DisplayChip[] = [];
    const folderMap = new Map<string, FolderChipGroup>();

    for (const att of attachments) {
      if (!att.folderName) {
        result.push({ kind: 'file', attachment: att });
        continue;
      }

      let group = folderMap.get(att.folderName);
      if (!group) {
        group = {
          kind: 'folder',
          folderName: att.folderName,
          isArchive: Boolean(att.isArchive),
          items: [],
          readyCount: 0,
          skippedCount: 0,
          totalBytes: 0,
          status: 'ready',
        };
        folderMap.set(att.folderName, group);
        result.push(group);
      }

      if (att.isArchive) {
        group.isArchive = true;
      }
      group.items.push(att);
      group.totalBytes += att.sizeBytes;
      if (att.status === 'ready') {
        group.readyCount += 1;
      } else if (att.status === 'unsupported' || att.status === 'error') {
        group.skippedCount += 1;
        if (!group.error && att.error) {
          group.error = att.error;
        }
      }
    }

    for (const group of folderMap.values()) {
      if (group.items.some((i) => i.status === 'indexing')) {
        group.status = 'indexing';
      } else if (group.readyCount > 0) {
        group.status = 'ready';
      } else if (group.items.some((i) => i.status === 'error')) {
        group.status = 'error';
      } else {
        group.status = 'unsupported';
      }
    }

    return result;
  }, [attachments]);

  const isIndexing = attachments.some((a) => a.status === 'indexing');
  const readyCount = attachments.filter((a) => a.status === 'ready').length;
  const canSend = !isStreaming && !isIndexing && value.trim().length > 0 && !disabled;

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape' && isStreaming) {
      e.preventDefault();
      e.stopPropagation();
      onStop();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (canSend) {
        onSend();
      }
    }
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape' && isStreaming) {
      e.preventDefault();
      onStop();
    }
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isDraggingOver) {
      setIsDraggingOver(true);
    }
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.currentTarget.contains(e.relatedTarget as Node)) {
      return;
    }
    setIsDraggingOver(false);
  };

  const handleDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);
    if (!e.dataTransfer) return;
    const entries = await extractDroppedEntries(e.dataTransfer);
    if (entries.length > 0) {
      onAttachEntries(entries);
    }
  };

  return (
    <div className="shrink-0 border-t border-[#23272F] bg-[#0B0C0E] px-4 py-3.5 lg:px-6">
      <div className="mx-auto max-w-3xl">
        <VoiceModeBar
          isOpen={isVoiceModeOpen}
          voiceState={voiceState}
          micLevel={voiceMicLevel}
          transcript={voiceTranscript}
          notice={voiceNotice}
          isMuted={isVoiceMuted}
          onToggleMute={onToggleVoiceMute ?? (() => {})}
          onInterrupt={onInterruptVoice ?? (() => {})}
          onSendTranscriptNow={onSendVoiceTranscriptNow ?? (() => {})}
          onClose={onToggleVoiceMode ?? (() => {})}
        />

        <div
          onKeyDown={handleComposerKeyDown}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`rounded-xl border p-2.5 transition-colors ${
            isDraggingOver
              ? 'border-[#84CC16] bg-[#141912]'
              : 'border-[#23272F] bg-[#121419] focus-within:border-[#84CC16]/70'
          }`}
        >
          {isDraggingOver && (
            <div className="mb-2 rounded-lg border border-dashed border-[#84CC16]/60 bg-[#182012] px-3 py-2 text-xs font-medium text-[#BEF264]">
              Drop files, folders, or archives here to index (.pdf, .docx, .xlsx, .zip, .tar.gz, code, text)
            </div>
          )}

          {displayChips.length > 0 && (
            <div className="mb-2.5 border-b border-[#1D2027] pb-2.5">
              <div className="mb-1.5 flex items-center justify-between gap-2 px-1 text-xs text-[#A1A1AA]">
                <span className="tabular-nums">
                  Knowledge context · {readyCount} ready
                  {attachments.length > readyCount ? ` · ${attachments.length} total` : ''}
                </span>
                <button
                  type="button"
                  onClick={onClearAttachments}
                  disabled={isStreaming}
                  className="text-xs font-medium text-[#A1A1AA] hover:text-[#F4F4F6] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16]"
                >
                  Clear files
                </button>
              </div>

              <div className="flex flex-wrap gap-1.5" role="list" aria-label="Attached documents">
                {displayChips.map((chip) => {
                  const status = chip.kind === 'folder' ? chip.status : chip.attachment.status;
                  const statusLabel =
                    status === 'indexing'
                      ? 'Indexing...'
                      : status === 'ready'
                        ? 'Ready'
                        : status === 'unsupported'
                          ? 'Unsupported'
                          : 'Error';

                  const isIssue = status === 'unsupported' || status === 'error';

                  if (chip.kind === 'folder') {
                    const countText =
                      chip.status === 'ready' && chip.skippedCount > 0
                        ? `${chip.readyCount} ${chip.readyCount === 1 ? 'file' : 'files'} · ${chip.skippedCount} skipped`
                        : `${chip.items.length} ${chip.items.length === 1 ? 'file' : 'files'}`;

                    const GroupIcon = chip.isArchive ? FileArchive : Folder;

                    return (
                      <div
                        key={`folder-${chip.folderName}`}
                        role="listitem"
                        title={chip.items.map((i) => i.relativePath).join('\n')}
                        className={`inline-flex max-w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs ${
                          isIssue
                            ? 'border-[#5B2121] bg-[#1D1214] text-[#FCA5A5]'
                            : 'border-[#23272F] bg-[#161920] text-[#E4E4E7]'
                        }`}
                      >
                        <GroupIcon
                          className={`h-3.5 w-3.5 shrink-0 ${
                            status === 'ready'
                              ? 'text-[#A3E635]'
                              : status === 'indexing'
                                ? 'text-[#FBBF24]'
                                : 'text-[#F87171]'
                          }`}
                          aria-hidden="true"
                        />
                        <span className="max-w-[240px] truncate font-mono text-[#F4F4F6]">
                          {chip.folderName} ({countText})
                        </span>
                        <span className="text-[#71717A] tabular-nums whitespace-nowrap">
                          {formatBytes(chip.totalBytes)}
                        </span>
                        <span className="inline-flex items-center gap-1 whitespace-nowrap font-medium">
                          {status === 'indexing' && (
                            <Loader2 className="h-3 w-3 animate-spin text-[#FBBF24]" aria-hidden="true" />
                          )}
                          {status === 'ready' && (
                            <CheckCircle2 className="h-3 w-3 text-[#A3E635]" aria-hidden="true" />
                          )}
                          {isIssue && (
                            <AlertCircle className="h-3 w-3 text-[#F87171]" aria-hidden="true" />
                          )}
                          <span
                            className={
                              status === 'ready'
                                ? 'text-[#A3E635]'
                                : status === 'indexing'
                                  ? 'text-[#FBBF24]'
                                  : 'text-[#FCA5A5]'
                            }
                          >
                            {statusLabel}
                          </span>
                        </span>
                        <button
                          type="button"
                          onClick={() => onRemoveFolder(chip.folderName)}
                          aria-label={`Remove folder ${chip.folderName}`}
                          className="ml-0.5 inline-flex h-5 w-5 items-center justify-center rounded text-[#71717A] hover:bg-[#23272F] hover:text-[#F4F4F6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16]"
                        >
                          <X className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </div>
                    );
                  }

                  const att = chip.attachment;
                  return (
                    <div
                      key={att.id}
                      role="listitem"
                      title={att.error ? `${att.relativePath} — ${att.error}` : att.relativePath}
                      className={`inline-flex max-w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs ${
                        isIssue
                          ? 'border-[#5B2121] bg-[#1D1214] text-[#FCA5A5]'
                          : 'border-[#23272F] bg-[#161920] text-[#E4E4E7]'
                      }`}
                    >
                      <FileText
                        className={`h-3.5 w-3.5 shrink-0 ${
                          status === 'ready'
                            ? 'text-[#A3E635]'
                            : status === 'indexing'
                              ? 'text-[#FBBF24]'
                              : 'text-[#F87171]'
                        }`}
                        aria-hidden="true"
                      />
                      <span className="max-w-[160px] truncate font-mono text-[#F4F4F6]">
                        {att.relativePath}
                      </span>
                      <span className="text-[#71717A] tabular-nums whitespace-nowrap">
                        {formatBytes(att.sizeBytes)}
                      </span>
                      <span className="inline-flex items-center gap-1 whitespace-nowrap font-medium">
                        {status === 'indexing' && (
                          <Loader2 className="h-3 w-3 animate-spin text-[#FBBF24]" aria-hidden="true" />
                        )}
                        {status === 'ready' && (
                          <CheckCircle2 className="h-3 w-3 text-[#A3E635]" aria-hidden="true" />
                        )}
                        {isIssue && (
                          <AlertCircle className="h-3 w-3 text-[#F87171]" aria-hidden="true" />
                        )}
                        <span
                          className={
                            status === 'ready'
                              ? 'text-[#A3E635]'
                              : status === 'indexing'
                                ? 'text-[#FBBF24]'
                                : 'text-[#FCA5A5]'
                          }
                        >
                          {statusLabel}
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() => onRemoveAttachment(att.id)}
                        aria-label={`Remove ${att.relativePath}`}
                        className="ml-0.5 inline-flex h-5 w-5 items-center justify-center rounded text-[#71717A] hover:bg-[#23272F] hover:text-[#F4F4F6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16]"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <textarea
            ref={textareaRef}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={handleKeyDown}
            rows={1}
            placeholder={
              readyCount > 0
                ? 'Ask a question grounded in your attached files...'
                : 'Message NVIDIA NIM...'
            }
            aria-label="Prompt input"
            disabled={disabled}
            className="max-h-[200px] min-h-[44px] w-full resize-none bg-transparent px-2 py-1.5 text-[15px] leading-relaxed text-[#F4F4F6] placeholder-[#71717A] focus:outline-none disabled:opacity-50"
          />

          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={SUPPORTED_RAG_ACCEPT}
            aria-label="Upload files"
            className="hidden"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                onAttachEntries(fileListToUploadEntries(e.target.files, { fromFolder: false }));
              }
              e.target.value = '';
            }}
          />

          <input
            ref={folderInputRef}
            type="file"
            multiple
            aria-label="Upload folder"
            className="hidden"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                onAttachEntries(fileListToUploadEntries(e.target.files, { fromFolder: true }));
              }
              e.target.value = '';
            }}
          />

          <div className="mt-2 flex items-center justify-between gap-3 border-t border-[#1D2027] pt-2 px-1">
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={disabled || isStreaming}
                aria-label="Attach files"
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#23272F] bg-[#161920] px-2.5 text-xs font-medium text-[#D4D4D8] transition-colors hover:border-[#343A46] hover:text-[#F4F4F6] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] whitespace-nowrap shrink-0"
              >
                <Paperclip className="h-3.5 w-3.5 text-[#A3E635]" aria-hidden="true" />
                <span>Attach</span>
              </button>

              <button
                type="button"
                onClick={() => folderInputRef.current?.click()}
                disabled={disabled || isStreaming}
                aria-label="Attach folder"
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#23272F] bg-[#161920] px-2.5 text-xs font-medium text-[#D4D4D8] transition-colors hover:border-[#343A46] hover:text-[#F4F4F6] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] whitespace-nowrap shrink-0"
              >
                <FolderUp className="h-3.5 w-3.5 text-[#A3E635]" aria-hidden="true" />
                <span>Folder</span>
              </button>

              {onToggleVoiceMode && (
                <button
                  type="button"
                  onClick={onToggleVoiceMode}
                  aria-label="Toggle voice mode"
                  aria-pressed={isVoiceModeOpen}
                  className={`inline-flex h-9 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] whitespace-nowrap shrink-0 ${
                    isVoiceModeOpen
                      ? 'border-[#84CC16] bg-[#1D2614] text-[#BEF264]'
                      : 'border-[#23272F] bg-[#161920] text-[#D4D4D8] hover:border-[#343A46] hover:text-[#F4F4F6]'
                  }`}
                >
                  <AudioLines className="h-3.5 w-3.5 text-[#A3E635]" aria-hidden="true" />
                  <span>Voice</span>
                </button>
              )}

              <div className="hidden items-center gap-2 pl-1 text-xs text-[#71717A] tabular-nums sm:flex">
                <span>{isStreaming ? 'Esc to stop' : 'Enter to send'}</span>
                <span aria-hidden="true">·</span>
                <span>{contextHint}</span>
              </div>
            </div>

            {isStreaming ? (
              <button
                type="button"
                onClick={onStop}
                aria-label="Stop generating"
                className="inline-flex h-10 items-center gap-2 rounded-lg border border-[#3F3F46] bg-[#1E2028] px-4 text-xs font-semibold text-[#F4F4F6] transition-colors hover:border-[#84CC16]/60 hover:bg-[#272A34] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] whitespace-nowrap shrink-0"
              >
                <Square className="h-3.5 w-3.5 fill-current text-[#A3E635]" aria-hidden="true" />
                <span>Stop generating</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onSend}
                disabled={!canSend}
                className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-[#84CC16] px-4 text-xs font-semibold text-[#090B08] transition-colors hover:bg-[#A3E635] disabled:cursor-not-allowed disabled:bg-[#23272F] disabled:text-[#71717A] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A3E635] whitespace-nowrap shrink-0"
              >
                <span>{isIndexing ? 'Indexing...' : 'Send'}</span>
                <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
