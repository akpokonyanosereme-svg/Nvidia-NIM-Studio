import { useEffect, useRef, useState } from 'react';
import { Download, Menu, SlidersHorizontal, Trash2 } from 'lucide-react';

interface ChatHeaderProps {
  title: string;
  modelName: string;
  streamEnabled: boolean;
  contextSummary: string;
  hasMessages?: boolean;
  isStreaming?: boolean;
  onOpenSidebar: () => void;
  onOpenSettings: () => void;
  onClearChat?: () => void;
  onExportMarkdown?: () => void;
  onExportJson?: () => void;
}

export function ChatHeader({
  title,
  modelName,
  streamEnabled,
  contextSummary,
  hasMessages = false,
  isStreaming = false,
  onOpenSidebar,
  onOpenSettings,
  onClearChat,
  onExportMarkdown,
  onExportJson,
}: ChatHeaderProps) {
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!exportMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setExportMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [exportMenuOpen]);

  return (
    <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-[#23272F] bg-[#0B0C0E] px-4 lg:px-6">
      <div className="flex min-w-0 items-center gap-3">
        <button
          type="button"
          onClick={onOpenSidebar}
          aria-label="Open conversations sidebar"
          className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-[#23272F] bg-[#121419] text-[#D4D4D8] transition-colors hover:bg-[#1A1D24] hover:text-[#F4F4F6] lg:hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] shrink-0"
        >
          <Menu className="h-4 w-4" aria-hidden="true" />
        </button>

        <div className="min-w-0">
          <h1 className="truncate font-[family-name:var(--font-display)] text-sm font-semibold text-[#F4F4F6]">
            {title}
          </h1>
          <div className="flex items-center gap-2 text-xs text-[#71717A] tabular-nums">
            <span className="truncate font-mono text-[#A1A1AA]">{modelName}</span>
            <span aria-hidden="true">·</span>
            <span className="whitespace-nowrap shrink-0">
              {streamEnabled ? 'SSE stream' : 'Standard JSON'}
            </span>
            <span className="hidden sm:inline" aria-hidden="true">
              ·
            </span>
            <span className="hidden sm:inline whitespace-nowrap shrink-0">
              {contextSummary}
            </span>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {hasMessages && (onExportMarkdown || onExportJson) && (
          <div className="relative" ref={menuRef}>
            <button
              type="button"
              onClick={() => setExportMenuOpen((prev) => !prev)}
              aria-label="Export conversation"
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
              className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-[#23272F] bg-[#121419] px-3 text-xs font-medium text-[#D4D4D8] transition-colors hover:border-[#343A46] hover:bg-[#1A1D24] hover:text-[#F4F4F6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5 text-[#A3E635]" aria-hidden="true" />
              <span className="hidden sm:inline">Export</span>
            </button>

            {exportMenuOpen && (
              <div
                role="menu"
                aria-label="Export format"
                className="absolute right-0 z-30 mt-1.5 w-44 rounded-lg border border-[#23272F] bg-[#14171D] py-1 shadow-xl"
              >
                {onExportMarkdown && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setExportMenuOpen(false);
                      onExportMarkdown();
                    }}
                    className="flex w-full items-center px-3 py-2 text-left text-xs text-[#E4E4E7] hover:bg-[#1E222B] hover:text-[#F4F4F6]"
                  >
                    Export Markdown (.md)
                  </button>
                )}
                {onExportJson && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setExportMenuOpen(false);
                      onExportJson();
                    }}
                    className="flex w-full items-center px-3 py-2 text-left text-xs text-[#E4E4E7] hover:bg-[#1E222B] hover:text-[#F4F4F6]"
                  >
                    Export JSON (.json)
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {hasMessages && onClearChat && (
          <button
            type="button"
            onClick={onClearChat}
            disabled={isStreaming}
            aria-label="Clear chat"
            className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-[#23272F] bg-[#121419] px-3 text-xs font-medium text-[#D4D4D8] transition-colors hover:border-[#343A46] hover:bg-[#1A1D24] hover:text-[#F87171] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] whitespace-nowrap shrink-0"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Clear</span>
          </button>
        )}

        <button
          type="button"
          onClick={onOpenSettings}
          className="inline-flex h-10 items-center gap-2 rounded-lg border border-[#23272F] bg-[#121419] px-3.5 text-xs font-medium text-[#E4E4E7] transition-colors hover:border-[#343A46] hover:bg-[#1A1D24] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] whitespace-nowrap shrink-0"
        >
          <SlidersHorizontal className="h-3.5 w-3.5 text-[#A3E635]" aria-hidden="true" />
          <span>Model settings</span>
        </button>
      </div>
    </header>
  );
}
