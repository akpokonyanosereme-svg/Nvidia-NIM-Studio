import { useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  Loader2,
  Pencil,
  RotateCcw,
} from 'lucide-react';
import type { ChatMessage } from '../types/chat';
import { formatTimestamp } from '../lib/storage';
import { MarkdownContent } from './MarkdownContent';

interface MessageItemProps {
  message: ChatMessage;
  isStreamingThisMessage: boolean;
  isBusy: boolean;
  canRegenerate: boolean;
  onRegenerate: () => void;
  onEditUserMessage?: (messageId: string, newContent: string) => void;
}

export function MessageItem({
  message,
  isStreamingThisMessage,
  isBusy,
  canRegenerate,
  onRegenerate,
  onEditUserMessage,
}: MessageItemProps) {
  const [copied, setCopied] = useState(false);
  const [thinkingExpanded, setThinkingExpanded] = useState(
    () => message.content.trim().length === 0
  );
  const [userToggledThinking, setUserToggledThinking] = useState(false);
  const [sourcesExpanded, setSourcesExpanded] = useState(false);
  const [isEditingUser, setIsEditingUser] = useState(false);
  const [draftUserContent, setDraftUserContent] = useState(message.content);

  const hasContent = message.content.trim().length > 0;
  const isThinkingStreaming =
    isStreamingThisMessage && Boolean(message.reasoning) && !hasContent;

  useEffect(() => {
    if (hasContent && !userToggledThinking) {
      setThinkingExpanded(false);
    }
  }, [hasContent, userToggledThinking]);

  const copyPayload = message.content || message.reasoning || '';

  const handleCopy = async () => {
    if (!copyPayload) return;
    try {
      await navigator.clipboard.writeText(copyPayload);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  if (message.role === 'user') {
    const commitUserEdit = () => {
      const trimmed = draftUserContent.trim();
      if (!trimmed || !onEditUserMessage) return;
      setIsEditingUser(false);
      onEditUserMessage(message.id, trimmed);
    };

    return (
      <div className="group flex justify-end py-3">
        <div className="w-full max-w-2xl rounded-xl border border-[#23272F] bg-[#161920] px-4 py-3 sm:w-auto sm:min-w-[260px]">
          <div className="mb-1.5 flex items-center justify-end gap-2 text-xs text-[#71717A] tabular-nums">
            {onEditUserMessage && !isBusy && !isEditingUser && (
              <button
                type="button"
                onClick={() => {
                  setDraftUserContent(message.content);
                  setIsEditingUser(true);
                }}
                aria-label="Edit message"
                className="mr-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-[#A1A1AA] transition-colors hover:bg-[#23272F] hover:text-[#F4F4F6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16]"
              >
                <Pencil className="h-3 w-3" aria-hidden="true" />
                <span>Edit</span>
              </button>
            )}
            <span className="font-medium text-[#A1A1AA]">You</span>
            <span aria-hidden="true">·</span>
            <span>{formatTimestamp(message.createdAt)}</span>
          </div>

          {isEditingUser ? (
            <div className="space-y-2">
              <textarea
                value={draftUserContent}
                onChange={(e) => setDraftUserContent(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setIsEditingUser(false);
                    setDraftUserContent(message.content);
                  } else if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    commitUserEdit();
                  }
                }}
                rows={3}
                autoFocus
                aria-label="Edit prompt"
                className="w-full min-w-[240px] rounded-lg border border-[#84CC16] bg-[#0B0C0E] px-3 py-2 text-sm text-[#F4F4F6] focus:outline-none"
              />
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setIsEditingUser(false);
                    setDraftUserContent(message.content);
                  }}
                  className="rounded-md border border-[#23272F] bg-[#121419] px-3 py-1.5 text-xs font-medium text-[#A1A1AA] hover:text-[#F4F4F6]"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={commitUserEdit}
                  disabled={!draftUserContent.trim()}
                  className="rounded-md bg-[#84CC16] px-3 py-1.5 text-xs font-semibold text-[#090B08] hover:bg-[#A3E635] disabled:opacity-50"
                >
                  Save &amp; Send
                </button>
              </div>
            </div>
          ) : (
            <div className="whitespace-pre-wrap text-[15px] leading-[1.6] text-[#F4F4F6]">
              {message.content}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <article className="border-b border-[#181B21] py-5 last:border-b-0">
      <div className="mb-2 flex items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-2 text-xs text-[#71717A] tabular-nums">
          <span className="font-semibold text-[#A3E635]">Assistant</span>
          {message.model && (
            <>
              <span aria-hidden="true">·</span>
              <span className="truncate font-mono text-[#A1A1AA]">{message.model}</span>
            </>
          )}
          <span aria-hidden="true">·</span>
          <span className="whitespace-nowrap shrink-0">{formatTimestamp(message.createdAt)}</span>
          {message.interrupted && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-[#A1A1AA]">Stopped</span>
            </>
          )}
        </div>

        {!isStreamingThisMessage && (copyPayload || canRegenerate) && (
          <div className="flex items-center gap-1.5 shrink-0">
            {copyPayload && (
              <button
                type="button"
                onClick={handleCopy}
                aria-label="Copy response"
                className="inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-[#A1A1AA] transition-colors hover:bg-[#161920] hover:text-[#F4F4F6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] whitespace-nowrap shrink-0"
              >
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-[#A3E635]" aria-hidden="true" />
                    <span className="text-[#A3E635]">Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            )}
            {canRegenerate && !isBusy && (
              <button
                type="button"
                onClick={onRegenerate}
                aria-label="Regenerate response"
                className="inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-[#A1A1AA] transition-colors hover:bg-[#161920] hover:text-[#F4F4F6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] whitespace-nowrap shrink-0"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Regenerate</span>
              </button>
            )}
          </div>
        )}
      </div>

      {isStreamingThisMessage && !message.content && !message.reasoning && !message.error ? (
        <div className="py-2 text-sm text-[#A1A1AA]" aria-live="polite">
          Waiting for model tokens...
        </div>
      ) : null}

      {message.reasoning ? (
        <div className="mb-3 rounded-lg border border-[#23272F] bg-[#111318]">
          <button
            type="button"
            onClick={() => {
              setUserToggledThinking(true);
              setThinkingExpanded((prev) => !prev);
            }}
            aria-expanded={thinkingExpanded}
            className="flex w-full items-center justify-between px-3.5 py-2 text-left text-xs font-medium text-[#A1A1AA] transition-colors hover:text-[#F4F4F6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16]"
          >
            <span className="inline-flex items-center gap-2">
              {isThinkingStreaming ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[#A3E635]" aria-hidden="true" />
                  <span className="text-[#E4E4E7]">Thinking...</span>
                </>
              ) : (
                <span>Thinking</span>
              )}
            </span>
            {thinkingExpanded ? (
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>
          {thinkingExpanded && (
            <div className="border-t border-[#23272F] px-3.5 py-2.5 whitespace-pre-wrap font-mono text-xs leading-relaxed text-[#A1A1AA]">
              {message.reasoning}
            </div>
          )}
        </div>
      ) : null}

      {message.content ? <MarkdownContent content={message.content} /> : null}

      {message.sources && message.sources.length > 0 && (
        <div className="mt-3 rounded-lg border border-[#23272F] bg-[#111318]">
          <button
            type="button"
            onClick={() => setSourcesExpanded((prev) => !prev)}
            aria-expanded={sourcesExpanded}
            className="flex w-full items-center justify-between gap-3 px-3.5 py-2 text-left text-xs font-medium text-[#A1A1AA] transition-colors hover:text-[#F4F4F6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16]"
          >
            <span className="flex items-center gap-2">
              <FileText className="h-3.5 w-3.5 text-[#A3E635]" aria-hidden="true" />
              <span className="text-[#E4E4E7]">Sources used</span>
              <span className="text-[#71717A] tabular-nums">
                · {new Set(message.sources.map((s) => s.relativePath)).size} file(s) ·{' '}
                {message.sources.length} excerpt(s)
              </span>
            </span>
            {sourcesExpanded ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            )}
          </button>

          {sourcesExpanded && (
            <div className="divide-y divide-[#1D2027] border-t border-[#23272F]">
              {message.sources.map((src, idx) => (
                <div key={`${src.docId}-${src.chunkIndex}-${idx}`} className="px-3.5 py-2.5 text-xs">
                  <div className="mb-1 flex flex-wrap items-center gap-2 text-[#A1A1AA] tabular-nums">
                    <span className="font-mono text-[#BEF264]">{src.relativePath}</span>
                    <span aria-hidden="true">·</span>
                    <span>Chunk {src.chunkIndex + 1}</span>
                    <span aria-hidden="true">·</span>
                    <span>{src.method === 'embeddings' ? 'Embeddings' : 'BM25'}</span>
                  </div>
                  <p className="leading-relaxed text-[#A1A1AA]">{src.excerpt}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {!isStreamingThisMessage &&
        !message.content.trim() &&
        !message.reasoning?.trim() &&
        !message.error && (
          <div className="py-1.5 text-sm text-[#A1A1AA]">
            {message.interrupted
              ? 'Generation stopped before any output arrived.'
              : 'No response text was received for this message.'}
          </div>
        )}

      {message.error && (
        <div
          role="alert"
          className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#7F1D1D] bg-[#1F1215] px-4 py-3 text-sm text-[#FCA5A5]"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#F87171]" aria-hidden="true" />
            <span>{message.error}</span>
          </div>
          {canRegenerate && !isBusy && (
            <button
              type="button"
              onClick={onRegenerate}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#7F1D1D] bg-[#2B171B] px-3 py-1.5 text-xs font-medium text-[#FECACA] hover:bg-[#3A1E24] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] whitespace-nowrap shrink-0"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Retry</span>
            </button>
          )}
        </div>
      )}
    </article>
  );
}
