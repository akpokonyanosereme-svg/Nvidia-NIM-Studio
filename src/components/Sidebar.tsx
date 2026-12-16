import { useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Database,
  FileArchive,
  FileText,
  Folder,
  MessageSquare,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { Conversation, RagAttachment } from '../types/chat';
import { formatRelativeDate } from '../lib/storage';

interface SidebarProps {
  conversations: Conversation[];
  activeId: string;
  isOpenMobile: boolean;
  onCloseMobile: () => void;
  onSelectConversation: (id: string) => void;
  onCreateConversation: () => void;
  onRenameConversation: (id: string, title: string) => void;
  onDeleteConversation: (id: string) => void;
  attachments?: RagAttachment[];
  onRemoveAttachment?: (id: string) => void;
  onRemoveFolder?: (folderName: string) => void;
  onClearAttachments?: () => void;
}

interface KbGroup {
  key: string;
  kind: 'folder' | 'file';
  label: string;
  isArchive: boolean;
  fileCount: number;
  chunkCount: number;
  status: RagAttachment['status'];
  targetId: string;
}

export function Sidebar({
  conversations,
  activeId,
  isOpenMobile,
  onCloseMobile,
  onSelectConversation,
  onCreateConversation,
  onRenameConversation,
  onDeleteConversation,
  attachments = [],
  onRemoveAttachment,
  onRemoveFolder,
  onClearAttachments,
}: SidebarProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [kbExpanded, setKbExpanded] = useState(true);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!normalizedQuery) return conversations;
    return conversations.filter((conv) => {
      if (conv.title.toLowerCase().includes(normalizedQuery)) return true;
      return conv.messages.some((m) => m.content.toLowerCase().includes(normalizedQuery));
    });
  }, [conversations, normalizedQuery]);

  const kbItems = useMemo<KbGroup[]>(() => {
    const list: KbGroup[] = [];
    const folderMap = new Map<string, KbGroup>();

    for (const att of attachments) {
      if (!att.folderName) {
        list.push({
          key: `file-${att.id}`,
          kind: 'file',
          label: att.relativePath,
          isArchive: false,
          fileCount: 1,
          chunkCount: att.chunkCount ?? 0,
          status: att.status,
          targetId: att.id,
        });
        continue;
      }

      let group = folderMap.get(att.folderName);
      if (!group) {
        group = {
          key: `folder-${att.folderName}`,
          kind: 'folder',
          label: att.folderName,
          isArchive: Boolean(att.isArchive),
          fileCount: 0,
          chunkCount: 0,
          status: 'ready',
          targetId: att.folderName,
        };
        folderMap.set(att.folderName, group);
        list.push(group);
      }

      if (att.isArchive) group.isArchive = true;
      group.fileCount += 1;
      group.chunkCount += att.chunkCount ?? 0;
      if (att.status === 'indexing') {
        group.status = 'indexing';
      } else if (att.status === 'error' && group.status !== 'indexing' && group.chunkCount === 0) {
        group.status = 'error';
      }
    }

    return list;
  }, [attachments]);

  const totalChunks = useMemo(
    () => attachments.reduce((sum, att) => sum + (att.chunkCount ?? 0), 0),
    [attachments]
  );

  const startEditing = (conv: Conversation) => {
    setEditingId(conv.id);
    setDraftTitle(conv.title);
  };

  const commitEdit = () => {
    if (editingId) {
      const trimmed = draftTitle.trim();
      if (trimmed) {
        onRenameConversation(editingId, trimmed);
      }
      setEditingId(null);
      setDraftTitle('');
    }
  };

  const cancelEdit = () => {
    setEditingId(null);
    setDraftTitle('');
  };

  const sidebarContent = (
    <div className="flex h-full w-[272px] flex-col border-r border-[#23272F] bg-[#101216]">
      <div className="flex h-14 items-center justify-between border-b border-[#23272F] px-4">
        <span className="font-[family-name:var(--font-display)] text-sm font-semibold tracking-tight text-[#F4F4F6] whitespace-nowrap shrink-0">
          NVIDIA NIM Studio
        </span>
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close sidebar"
          className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-[#A1A1AA] hover:bg-[#1A1D24] hover:text-[#F4F4F6] lg:hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16]"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <div className="p-3">
        <button
          type="button"
          onClick={() => {
            onCreateConversation();
            onCloseMobile();
          }}
          className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#84CC16] px-4 py-2.5 text-sm font-semibold text-[#090B08] transition-colors hover:bg-[#A3E635] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#A3E635] whitespace-nowrap shrink-0"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          <span>New conversation</span>
        </button>
      </div>

      <div className="px-3 pb-2">
        <div className="relative">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[#71717A]"
            aria-hidden="true"
          />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search conversations..."
            aria-label="Search conversations"
            className="w-full rounded-lg border border-[#23272F] bg-[#15181E] py-2 pr-8 pl-8 text-xs text-[#F4F4F6] placeholder-[#71717A] focus:border-[#84CC16] focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
              className="absolute top-1/2 right-2 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-[#71717A] hover:text-[#F4F4F6]"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <nav
        aria-label="Conversations"
        className="flex-1 space-y-1 overflow-y-auto px-2.5 py-2"
      >
        {filtered.length === 0 ? (
          <p className="px-3 py-6 text-center text-xs text-[#71717A]">
            No matching conversations
          </p>
        ) : (
          filtered.map((conv) => {
            const isActive = conv.id === activeId;
            const isEditing = editingId === conv.id;

            return (
              <div
                key={conv.id}
                className={`group flex items-center justify-between rounded-lg px-2.5 py-2 transition-colors ${
                  isActive
                    ? 'bg-[#1A1E26] text-[#F4F4F6]'
                    : 'text-[#A1A1AA] hover:bg-[#15181F] hover:text-[#E4E4E7]'
                }`}
              >
                {isEditing ? (
                  <div className="flex w-full items-center gap-1.5">
                    <input
                      type="text"
                      value={draftTitle}
                      onChange={(e) => setDraftTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitEdit();
                        if (e.key === 'Escape') cancelEdit();
                      }}
                      autoFocus
                      aria-label="Rename conversation"
                      className="min-w-0 flex-1 rounded border border-[#84CC16] bg-[#0B0C0E] px-2 py-1 text-xs text-[#F4F4F6] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={commitEdit}
                      aria-label="Save title"
                      className="inline-flex h-7 w-7 items-center justify-center rounded text-[#A3E635] hover:bg-[#23272F]"
                    >
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={cancelEdit}
                      aria-label="Cancel rename"
                      className="inline-flex h-7 w-7 items-center justify-center rounded text-[#A1A1AA] hover:bg-[#23272F]"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        onSelectConversation(conv.id);
                        onCloseMobile();
                      }}
                      className="flex min-w-0 flex-1 items-start gap-2.5 text-left focus-visible:outline-none"
                    >
                      <MessageSquare
                        className={`mt-0.5 h-4 w-4 shrink-0 ${
                          isActive ? 'text-[#A3E635]' : 'text-[#71717A]'
                        }`}
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-medium leading-snug">
                          {conv.title}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[#71717A] tabular-nums">
                          <span>{conv.messages.length} msgs</span>
                          <span aria-hidden="true">·</span>
                          <span>{formatRelativeDate(conv.updatedAt)}</span>
                        </div>
                      </div>
                    </button>
                    <div className="ml-1 flex items-center gap-0.5 opacity-100 transition-opacity lg:opacity-0 lg:group-hover:opacity-100 lg:focus-within:opacity-100">
                      <button
                        type="button"
                        onClick={() => startEditing(conv)}
                        aria-label={`Rename ${conv.title}`}
                        className="inline-flex h-7 w-7 items-center justify-center rounded text-[#71717A] hover:bg-[#23272F] hover:text-[#F4F4F6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16]"
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteConversation(conv.id)}
                        aria-label={`Delete ${conv.title}`}
                        className="inline-flex h-7 w-7 items-center justify-center rounded text-[#71717A] hover:bg-[#23272F] hover:text-[#F87171] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16]"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })
        )}
      </nav>

      <section
        aria-label="Knowledge base"
        className="border-t border-[#23272F] bg-[#0E1014] px-3 py-2.5"
      >
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setKbExpanded((prev) => !prev)}
            aria-expanded={kbExpanded}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-medium text-[#D4D4D8] hover:text-[#F4F4F6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16]"
          >
            {kbExpanded ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#71717A]" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#71717A]" aria-hidden="true" />
            )}
            <Database className="h-3.5 w-3.5 shrink-0 text-[#A3E635]" aria-hidden="true" />
            <span className="truncate">Knowledge base</span>
            <span className="ml-auto font-mono text-[11px] text-[#71717A] tabular-nums">
              {attachments.length}
            </span>
          </button>

          {attachments.length > 0 && onClearAttachments && (
            <button
              type="button"
              onClick={onClearAttachments}
              aria-label="Clear knowledge base"
              className="text-[11px] font-medium text-[#71717A] hover:text-[#F4F4F6] whitespace-nowrap shrink-0"
            >
              Clear
            </button>
          )}
        </div>

        {kbExpanded && (
          <div className="mt-2 max-h-40 space-y-1 overflow-y-auto">
            {kbItems.length === 0 ? (
              <p className="px-1 py-1.5 text-[11px] text-[#71717A]">
                No indexed files for this thread yet.
              </p>
            ) : (
              kbItems.map((item) => {
                const Icon =
                  item.kind === 'folder'
                    ? item.isArchive
                      ? FileArchive
                      : Folder
                    : FileText;

                return (
                  <div
                    key={item.key}
                    className="flex items-center justify-between gap-2 rounded-md border border-[#1E222B] bg-[#14171D] px-2 py-1.5 text-[11px]"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Icon className="h-3.5 w-3.5 shrink-0 text-[#A3E635]" aria-hidden="true" />
                      <div className="min-w-0">
                        <div className="truncate font-mono text-[#E4E4E7]">{item.label}</div>
                        <div className="text-[10px] text-[#71717A] tabular-nums">
                          {item.kind === 'folder' ? `${item.fileCount} files · ` : ''}
                          {item.chunkCount} chunks
                        </div>
                      </div>
                    </div>

                    {(item.kind === 'folder' ? onRemoveFolder : onRemoveAttachment) && (
                      <button
                        type="button"
                        onClick={() => {
                          if (item.kind === 'folder') {
                            onRemoveFolder?.(item.targetId);
                          } else {
                            onRemoveAttachment?.(item.targetId);
                          }
                        }}
                        aria-label={`Remove ${item.label} from knowledge base`}
                        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-[#71717A] hover:bg-[#23272F] hover:text-[#F4F4F6]"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                );
              })
            )}

            {totalChunks > 0 && (
              <div className="px-1 pt-1 text-[10px] text-[#71717A] tabular-nums">
                Total indexed: {totalChunks} chunks
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );

  return (
    <>
      {/* Desktop persistent sidebar */}
      <aside className="hidden lg:block lg:shrink-0">{sidebarContent}</aside>

      {/* Mobile slide-over drawer */}
      {isOpenMobile && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/70"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <div className="relative z-50 flex h-full">{sidebarContent}</div>
        </div>
      )}
    </>
  );
}
