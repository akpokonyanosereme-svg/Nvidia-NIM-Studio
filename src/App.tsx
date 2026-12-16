import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, KeyRound, Terminal } from 'lucide-react';
import {
  DEFAULT_MODEL,
  DEFAULT_VOICE_SETTINGS,
  type ChatMessage,
  type Conversation,
  type ModelSettings,
  type RagAttachment,
  type ServerHealth,
} from './types/chat';
import {
  createConversation,
  deriveConversationTitle,
  exportConversationAsJson,
  exportConversationAsMarkdown,
  fetchRemoteWorkspace,
  generateId,
  getOrCreateWorkspaceId,
  persistence,
  syncRemoteWorkspace,
  triggerFileDownload,
} from './lib/storage';
import {
  clearUserApiKey,
  getUserApiKeyStorageMode,
  loadUserApiKey,
  saveUserApiKey,
  type ApiKeyStorageMode,
} from './lib/apiKeyStore';
import { buildContextMessages } from './lib/contextWindow';
import { fetchServerHealth, streamChatCompletion } from './lib/chatClient';
import {
  clearRagDocuments,
  deleteRagDocument,
  expandUploadEntries,
  fetchRagDocuments,
  indexRagEntries,
  type UploadEntry,
} from './lib/ragClient';
import { useVoiceConversation } from './lib/useVoiceConversation';
import { Sidebar } from './components/Sidebar';
import { ChatHeader } from './components/ChatHeader';
import { MessageItem } from './components/MessageItem';
import { ChatInput } from './components/ChatInput';
import { SettingsDrawer } from './components/SettingsDrawer';

const STARTER_PROMPTS = [
  'Write a TypeScript SSE parser that handles partial JSON chunks across stream frames.',
  'Compare sliding-window vs token-budget context trimming for multi-turn chat.',
  'Design an Express rate limiter and error sanitizer for an upstream LLM gateway.',
];

function getInitialWorkspace(): {
  conversations: Conversation[];
  activeId: string;
  hadLocalData: boolean;
} {
  const stored = persistence.loadConversations();
  if (stored.length > 0) {
    const savedActiveId = persistence.loadActiveConversationId();
    const validActive = stored.find((c) => c.id === savedActiveId) ?? stored[0];
    return { conversations: stored, activeId: validActive.id, hadLocalData: true };
  }
  const initial = createConversation();
  return { conversations: [initial], activeId: initial.id, hadLocalData: false };
}

export default function App() {
  const workspaceId = useMemo(() => getOrCreateWorkspaceId(), []);
  const initial = useMemo(() => getInitialWorkspace(), []);
  const [conversations, setConversations] = useState<Conversation[]>(initial.conversations);
  const [activeId, setActiveId] = useState<string>(initial.activeId);
  const hadSavedSettingsRef = useRef<boolean>(persistence.hasSavedSettings());
  const [settings, setSettings] = useState<ModelSettings>(() => persistence.loadSettings());
  const [input, setInput] = useState('');
  const [isSidebarOpenMobile, setIsSidebarOpenMobile] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsFocusSection, setSettingsFocusSection] = useState<'apiKey' | 'voice' | null>(null);
  const [streamingMessageId, setStreamingMessageId] = useState<string | null>(null);
  const [serverHealth, setServerHealth] = useState<ServerHealth | null>(null);
  const [userApiKey, setUserApiKey] = useState<string>(() => loadUserApiKey());
  const [apiKeyMode, setApiKeyMode] = useState<ApiKeyStorageMode>(() => getUserApiKeyStorageMode());
  const [attachmentsBySession, setAttachmentsBySession] = useState<
    Record<string, RagAttachment[]>
  >({});

  const abortControllerRef = useRef<AbortController | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const shouldAutoScrollRef = useRef(true);
  const didMountSyncRef = useRef(false);

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeId) ?? conversations[0],
    [conversations, activeId]
  );

  const activeAttachments = useMemo(
    () => (activeConversation ? attachmentsBySession[activeConversation.id] ?? [] : []),
    [attachmentsBySession, activeConversation]
  );

  const voiceSendRef = useRef<(transcript: string) => void>(() => {});
  const voiceInterruptRef = useRef<() => void>(() => {});

  const voiceSettings = useMemo(
    () => ({
      ...DEFAULT_VOICE_SETTINGS,
      ...(settings.voice ?? {}),
    }),
    [settings.voice]
  );

  const voice = useVoiceConversation({
    voiceSettings,
    isStreaming: streamingMessageId !== null,
    onSendTranscript: (transcript) => voiceSendRef.current(transcript),
    onInterruptChat: () => voiceInterruptRef.current(),
  });

  // Sync conversations & active ID to localStorage
  useEffect(() => {
    persistence.saveConversations(conversations);
  }, [conversations]);

  useEffect(() => {
    persistence.saveActiveConversationId(activeConversation?.id ?? null);
  }, [activeConversation?.id]);

  useEffect(() => {
    persistence.saveSettings(settings);
  }, [settings]);

  // Hydrate workspace from server persistent store on mount if local storage had no threads
  useEffect(() => {
    const controller = new AbortController();
    fetchRemoteWorkspace(workspaceId, controller.signal).then((remote) => {
      if (!remote) return;
      if (!initial.hadLocalData && remote.conversations.length > 0) {
        setConversations(remote.conversations);
        const validRemoteActive =
          remote.conversations.find((c) => c.id === remote.activeConversationId) ??
          remote.conversations[0];
        if (validRemoteActive) {
          setActiveId(validRemoteActive.id);
        }
      }
      if (!hadSavedSettingsRef.current && remote.settings) {
        setSettings(remote.settings);
      }
    });
    return () => controller.abort();
  }, [initial.hadLocalData, workspaceId]);

  // Debounced background sync to backend workspace store after mount
  useEffect(() => {
    if (!didMountSyncRef.current) {
      didMountSyncRef.current = true;
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void syncRemoteWorkspace(
        workspaceId,
        {
          conversations,
          activeConversationId: activeConversation?.id ?? null,
          settings,
        },
        controller.signal
      );
    }, 350);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [workspaceId, conversations, activeConversation?.id, settings]);

  const refreshHealth = useCallback((signal?: AbortSignal) => {
    fetchServerHealth(signal).then((health) => {
      if (health) {
        setServerHealth(health);
        if (!hadSavedSettingsRef.current && health.defaultModel) {
          setSettings((prev) =>
            prev.model === health.defaultModel ? prev : { ...prev, model: health.defaultModel }
          );
        }
      }
    });
  }, []);

  // Check backend configuration status at startup
  useEffect(() => {
    const controller = new AbortController();
    refreshHealth(controller.signal);
    return () => controller.abort();
  }, [refreshHealth]);

  // Sync session RAG documents from backend when switching conversations
  useEffect(() => {
    const sessionId = activeConversation?.id;
    if (!sessionId) return;
    let cancelled = false;
    fetchRagDocuments(sessionId).then((docs) => {
      if (cancelled || docs.length === 0) return;
      setAttachmentsBySession((prev) => {
        const existing = prev[sessionId] ?? [];
        const existingIds = new Set(existing.map((item) => item.docId).filter(Boolean));
        const merged = [
          ...existing,
          ...docs.filter((d) => !d.docId || !existingIds.has(d.docId)),
        ];
        return { ...prev, [sessionId]: merged };
      });
    });
    return () => {
      cancelled = true;
    };
  }, [activeConversation?.id]);

  // Cleanup active request on unmount
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  // Auto-scroll during streaming when user is near the bottom
  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    shouldAutoScrollRef.current = distanceFromBottom < 80;
  }, []);

  useEffect(() => {
    if (shouldAutoScrollRef.current && scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
    }
  }, [activeConversation?.messages, streamingMessageId]);

  const contextInfo = useMemo(() => {
    return buildContextMessages(activeConversation?.messages ?? [], settings);
  }, [activeConversation?.messages, settings]);

  const updateConversationMessages = useCallback(
    (conversationId: string, updater: (conv: Conversation) => Conversation) => {
      setConversations((prev) =>
        prev.map((conv) => (conv.id === conversationId ? updater(conv) : conv))
      );
    },
    []
  );

  const runInference = useCallback(
    async (conversationId: string, historyForRequest: ChatMessage[], assistantMessageId: string) => {
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const context = buildContextMessages(historyForRequest, settings);
      const effectiveModel = settings.model.trim() || DEFAULT_MODEL;
      shouldAutoScrollRef.current = true;
      setStreamingMessageId(assistantMessageId);

      try {
        await streamChatCompletion(
          {
            messages: context.payloadMessages,
            model: effectiveModel,
            temperature: settings.temperature,
            top_p: settings.topP,
            max_tokens: settings.maxTokens,
            stream: settings.stream,
            sessionId: conversationId,
            ragEnabled: true,
          },
          {
            onToken: (token) => {
              voice.feedAssistantToken(token);
              updateConversationMessages(conversationId, (conv) => ({
                ...conv,
                updatedAt: Date.now(),
                messages: conv.messages.map((msg) =>
                  msg.id === assistantMessageId
                    ? { ...msg, content: msg.content + token }
                    : msg
                ),
              }));
            },
            onReasoning: (reasoningChunk) => {
              updateConversationMessages(conversationId, (conv) => ({
                ...conv,
                updatedAt: Date.now(),
                messages: conv.messages.map((msg) =>
                  msg.id === assistantMessageId
                    ? { ...msg, reasoning: (msg.reasoning ?? '') + reasoningChunk }
                    : msg
                ),
              }));
            },
            onSources: (sources) => {
              updateConversationMessages(conversationId, (conv) => ({
                ...conv,
                updatedAt: Date.now(),
                messages: conv.messages.map((msg) =>
                  msg.id === assistantMessageId ? { ...msg, sources } : msg
                ),
              }));
            },
            onDone: () => {
              voice.finishAssistantStream();
              updateConversationMessages(conversationId, (conv) => ({
                ...conv,
                updatedAt: Date.now(),
                messages: conv.messages.map((msg) =>
                  msg.id === assistantMessageId ? { ...msg, isStreaming: false } : msg
                ),
              }));
              setStreamingMessageId((current) =>
                current === assistantMessageId ? null : current
              );
            },
            onError: (errorMessage) => {
              voice.finishAssistantStream();
              updateConversationMessages(conversationId, (conv) => ({
                ...conv,
                updatedAt: Date.now(),
                messages: conv.messages.map((msg) =>
                  msg.id === assistantMessageId
                    ? { ...msg, isStreaming: false, error: errorMessage }
                    : msg
                ),
              }));
              setStreamingMessageId((current) =>
                current === assistantMessageId ? null : current
              );
            },
            onAbort: () => {
              updateConversationMessages(conversationId, (conv) => ({
                ...conv,
                updatedAt: Date.now(),
                messages: conv.messages.map((msg) =>
                  msg.id === assistantMessageId
                    ? { ...msg, isStreaming: false, interrupted: true }
                    : msg
                ),
              }));
              setStreamingMessageId((current) =>
                current === assistantMessageId ? null : current
              );
            },
          },
          controller.signal
        );
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
      }
    },
    [settings, updateConversationMessages, voice]
  );

  const handleSend = useCallback(
    async (overridePrompt?: string) => {
      const promptText = (overridePrompt ?? input).trim();
      if (!promptText || streamingMessageId || !activeConversation) return;

      const now = Date.now();
      const userMessage: ChatMessage = {
        id: generateId(),
        role: 'user',
        content: promptText,
        createdAt: now,
      };

      const assistantMessage: ChatMessage = {
        id: generateId(),
        role: 'assistant',
        content: '',
        createdAt: now,
        model: settings.model.trim() || DEFAULT_MODEL,
        isStreaming: true,
      };

      const isFirstMessage = activeConversation.messages.length === 0;
      const nextHistory = [...activeConversation.messages, userMessage];

      updateConversationMessages(activeConversation.id, (conv) => ({
        ...conv,
        title: isFirstMessage ? deriveConversationTitle(promptText) : conv.title,
        updatedAt: now,
        messages: [...conv.messages, userMessage, assistantMessage],
      }));

      if (!overridePrompt) {
        setInput('');
      }

      await runInference(activeConversation.id, nextHistory, assistantMessage.id);
    },
    [
      input,
      streamingMessageId,
      activeConversation,
      settings.model,
      updateConversationMessages,
      runInference,
    ]
  );

  const handleStop = useCallback(() => {
    abortControllerRef.current?.abort();
  }, []);

  voiceSendRef.current = (transcript: string) => {
    void handleSend(transcript);
  };
  voiceInterruptRef.current = () => {
    handleStop();
  };

  const handleEditUserMessage = useCallback(
    async (messageId: string, newContent: string) => {
      if (streamingMessageId || !activeConversation) return;
      const idx = activeConversation.messages.findIndex(
        (m) => m.id === messageId && m.role === 'user'
      );
      if (idx === -1) return;

      const trimmed = newContent.trim();
      if (!trimmed) return;

      const now = Date.now();
      const editedUserMsg: ChatMessage = {
        ...activeConversation.messages[idx],
        content: trimmed,
        createdAt: now,
      };
      const replacementAssistant: ChatMessage = {
        id: generateId(),
        role: 'assistant',
        content: '',
        createdAt: now,
        model: settings.model.trim() || DEFAULT_MODEL,
        isStreaming: true,
      };

      const nextHistory = [...activeConversation.messages.slice(0, idx), editedUserMsg];

      updateConversationMessages(activeConversation.id, (conv) => ({
        ...conv,
        title: idx === 0 ? deriveConversationTitle(trimmed) : conv.title,
        updatedAt: now,
        messages: [...nextHistory, replacementAssistant],
      }));

      await runInference(activeConversation.id, nextHistory, replacementAssistant.id);
    },
    [
      streamingMessageId,
      activeConversation,
      settings.model,
      updateConversationMessages,
      runInference,
    ]
  );

  const handleRegenerate = useCallback(
    async (assistantMsgId: string) => {
      if (streamingMessageId || !activeConversation) return;
      const idx = activeConversation.messages.findIndex((m) => m.id === assistantMsgId);
      if (idx === -1) return;

      const historyBeforeAssistant = activeConversation.messages.slice(0, idx);
      const hasUserMessage = historyBeforeAssistant.some((m) => m.role === 'user');
      if (!hasUserMessage) return;

      const replacementId = generateId();
      const now = Date.now();
      const replacementMsg: ChatMessage = {
        id: replacementId,
        role: 'assistant',
        content: '',
        createdAt: now,
        model: settings.model.trim() || DEFAULT_MODEL,
        isStreaming: true,
      };

      updateConversationMessages(activeConversation.id, (conv) => ({
        ...conv,
        updatedAt: now,
        messages: [...historyBeforeAssistant, replacementMsg],
      }));

      await runInference(activeConversation.id, historyBeforeAssistant, replacementId);
    },
    [
      streamingMessageId,
      activeConversation,
      settings.model,
      updateConversationMessages,
      runInference,
    ]
  );

  const handleClearChat = useCallback(() => {
    if (!activeConversation) return;
    if (streamingMessageId) {
      abortControllerRef.current?.abort();
      setStreamingMessageId(null);
    }
    voice.stopSpeechPlayback();
    updateConversationMessages(activeConversation.id, (conv) => ({
      ...conv,
      title: 'New conversation',
      updatedAt: Date.now(),
      messages: [],
    }));
  }, [activeConversation, streamingMessageId, updateConversationMessages, voice]);

  const handleExportMarkdown = useCallback(() => {
    if (!activeConversation) return;
    const slug =
      activeConversation.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'conversation';
    triggerFileDownload(
      `${slug}.md`,
      exportConversationAsMarkdown(activeConversation),
      'text/markdown;charset=utf-8'
    );
  }, [activeConversation]);

  const handleExportJson = useCallback(() => {
    if (!activeConversation) return;
    const slug =
      activeConversation.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'conversation';
    triggerFileDownload(
      `${slug}.json`,
      exportConversationAsJson(activeConversation),
      'application/json;charset=utf-8'
    );
  }, [activeConversation]);

  const handleCreateConversation = useCallback(() => {
    if (streamingMessageId) {
      abortControllerRef.current?.abort();
      setStreamingMessageId(null);
    }
    const created = createConversation();
    setConversations((prev) => [created, ...prev]);
    setActiveId(created.id);
  }, [streamingMessageId]);

  const handleSelectConversation = useCallback(
    (id: string) => {
      if (id === activeId) return;
      if (streamingMessageId) {
        abortControllerRef.current?.abort();
        setStreamingMessageId(null);
      }
      setActiveId(id);
    },
    [activeId, streamingMessageId]
  );

  const handleRenameConversation = useCallback((id: string, title: string) => {
    setConversations((prev) =>
      prev.map((c) => (c.id === id ? { ...c, title, updatedAt: Date.now() } : c))
    );
  }, []);

  const handleDeleteConversation = useCallback(
    (id: string) => {
      if (streamingMessageId && activeId === id) {
        abortControllerRef.current?.abort();
        setStreamingMessageId(null);
      }
      clearRagDocuments(id);
      setAttachmentsBySession((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setConversations((prev) => {
        const remaining = prev.filter((c) => c.id !== id);
        if (remaining.length === 0) {
          const fresh = createConversation();
          setActiveId(fresh.id);
          return [fresh];
        }
        if (activeId === id) {
          setActiveId(remaining[0].id);
        }
        return remaining;
      });
    },
    [activeId, streamingMessageId]
  );

  const handleAttachEntries = useCallback(
    async (rawEntries: UploadEntry[]) => {
      const sessionId = activeConversation?.id;
      if (!sessionId || rawEntries.length === 0) return;

      const prepared = await expandUploadEntries(rawEntries);

      const metaByRelPath = new Map<string, { folderName?: string; isArchive?: boolean }>();
      for (const entry of prepared.entries) {
        if (entry.folderName || entry.isArchive) {
          metaByRelPath.set(entry.relativePath, {
            folderName: entry.folderName,
            isArchive: entry.isArchive,
          });
        }
      }

      const pendingChips: Array<{ tempId: string; entry: UploadEntry }> = prepared.entries.map(
        (entry) => ({
          tempId: generateId(),
          entry,
        })
      );

      const initialSkippedChips: RagAttachment[] = prepared.skipped.map((item) => ({
        id: generateId(),
        fileName: item.fileName,
        relativePath: item.relativePath,
        folderName: item.folderName,
        isArchive: item.isArchive,
        sizeBytes: item.sizeBytes,
        status: item.status,
        error: item.reason,
      }));

      const initialAdding: RagAttachment[] = [
        ...pendingChips.map(({ tempId, entry }) => ({
          id: tempId,
          fileName: entry.file.name,
          relativePath: entry.relativePath,
          folderName: entry.folderName,
          isArchive: entry.isArchive,
          sizeBytes: entry.file.size,
          status: 'indexing' as const,
        })),
        ...initialSkippedChips,
      ];

      if (initialAdding.length === 0) return;

      setAttachmentsBySession((prev) => ({
        ...prev,
        [sessionId]: [...(prev[sessionId] ?? []), ...initialAdding],
      }));

      if (prepared.entries.length === 0) return;

      const pendingIds = new Set(pendingChips.map((p) => p.tempId));

      try {
        const result = await indexRagEntries(sessionId, prepared.entries);
        const readyChips: RagAttachment[] = result.indexed.map((doc) => {
          const meta = metaByRelPath.get(doc.relativePath);
          return {
            id: doc.docId,
            docId: doc.docId,
            fileName: doc.fileName,
            relativePath: doc.relativePath,
            folderName: meta?.folderName,
            isArchive: meta?.isArchive,
            sizeBytes: doc.sizeBytes,
            chunkCount: doc.chunkCount,
            status: 'ready',
          };
        });
        const skippedChips: RagAttachment[] = result.skipped.map((item) => {
          const meta = metaByRelPath.get(item.relativePath);
          return {
            id: generateId(),
            fileName: item.fileName,
            relativePath: item.relativePath,
            folderName: meta?.folderName,
            isArchive: meta?.isArchive,
            sizeBytes: item.sizeBytes,
            status: item.status,
            error: item.reason,
          };
        });

        const replacedPaths = new Set([
          ...readyChips.map((c) => c.relativePath),
          ...skippedChips.map((c) => c.relativePath),
        ]);

        setAttachmentsBySession((prev) => {
          const current = prev[sessionId] ?? [];
          const kept = current.filter(
            (item) =>
              !pendingIds.has(item.id) &&
              !(item.status === 'ready' && replacedPaths.has(item.relativePath))
          );
          return {
            ...prev,
            [sessionId]: [...kept, ...readyChips, ...skippedChips],
          };
        });
      } catch (err: unknown) {
        const message =
          err instanceof Error ? err.message : 'Failed to index uploaded documents.';
        setAttachmentsBySession((prev) => ({
          ...prev,
          [sessionId]: (prev[sessionId] ?? []).map((item) =>
            pendingIds.has(item.id)
              ? { ...item, status: 'error', error: message }
              : item
          ),
        }));
      }
    },
    [activeConversation?.id]
  );

  const handleRemoveAttachment = useCallback(
    (attachmentId: string) => {
      const sessionId = activeConversation?.id;
      if (!sessionId) return;
      const target = (attachmentsBySession[sessionId] ?? []).find(
        (item) => item.id === attachmentId
      );
      setAttachmentsBySession((prev) => ({
        ...prev,
        [sessionId]: (prev[sessionId] ?? []).filter((item) => item.id !== attachmentId),
      }));
      if (target?.docId) {
        deleteRagDocument(sessionId, target.docId);
      }
    },
    [activeConversation?.id, attachmentsBySession]
  );

  const handleRemoveFolder = useCallback(
    (folderName: string) => {
      const sessionId = activeConversation?.id;
      if (!sessionId) return;
      const folderItems = (attachmentsBySession[sessionId] ?? []).filter(
        (item) => item.folderName === folderName
      );
      setAttachmentsBySession((prev) => ({
        ...prev,
        [sessionId]: (prev[sessionId] ?? []).filter((item) => item.folderName !== folderName),
      }));
      for (const item of folderItems) {
        if (item.docId) {
          deleteRagDocument(sessionId, item.docId);
        }
      }
    },
    [activeConversation?.id, attachmentsBySession]
  );

  const handleClearAttachments = useCallback(() => {
    const sessionId = activeConversation?.id;
    if (!sessionId) return;
    setAttachmentsBySession((prev) => ({
      ...prev,
      [sessionId]: [],
    }));
    clearRagDocuments(sessionId);
  }, [activeConversation?.id]);

  const handleSaveApiKey = useCallback(
    (key: string, mode: ApiKeyStorageMode) => {
      saveUserApiKey(key, mode);
      setUserApiKey(loadUserApiKey());
      setApiKeyMode(getUserApiKeyStorageMode());
      refreshHealth();
    },
    [refreshHealth]
  );

  const handleClearApiKey = useCallback(() => {
    clearUserApiKey();
    setUserApiKey('');
    refreshHealth();
  }, [refreshHealth]);

  const contextSummary =
    contextInfo.totalHistoryCount === 0
      ? 'Ready'
      : `${contextInfo.includedHistoryCount}/${contextInfo.totalHistoryCount} msgs in context`;

  const lastAssistantIndex = useMemo(() => {
    if (!activeConversation) return -1;
    for (let i = activeConversation.messages.length - 1; i >= 0; i--) {
      if (activeConversation.messages[i].role === 'assistant') return i;
    }
    return -1;
  }, [activeConversation]);

  const needsApiKeyOnboarding =
    serverHealth !== null && !serverHealth.configured && !userApiKey.trim();

  return (
    <div className="flex h-full w-full overflow-hidden bg-[#0B0C0E] text-[#F4F4F6]">
      <Sidebar
        conversations={conversations}
        activeId={activeConversation?.id ?? ''}
        isOpenMobile={isSidebarOpenMobile}
        onCloseMobile={() => setIsSidebarOpenMobile(false)}
        onSelectConversation={handleSelectConversation}
        onCreateConversation={handleCreateConversation}
        onRenameConversation={handleRenameConversation}
        onDeleteConversation={handleDeleteConversation}
        attachments={activeAttachments}
        onRemoveAttachment={handleRemoveAttachment}
        onRemoveFolder={handleRemoveFolder}
        onClearAttachments={handleClearAttachments}
      />

      <main className="flex min-w-0 flex-1 flex-col">
        <ChatHeader
          title={activeConversation?.title || 'New conversation'}
          modelName={settings.model.trim() || DEFAULT_MODEL}
          streamEnabled={settings.stream}
          contextSummary={contextSummary}
          hasMessages={Boolean(activeConversation && activeConversation.messages.length > 0)}
          isStreaming={streamingMessageId !== null}
          onOpenSidebar={() => setIsSidebarOpenMobile(true)}
          onOpenSettings={() => {
            setSettingsFocusSection(null);
            setIsSettingsOpen(true);
          }}
          onClearChat={handleClearChat}
          onExportMarkdown={handleExportMarkdown}
          onExportJson={handleExportJson}
        />

        {needsApiKeyOnboarding && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#422006] bg-[#1C1408] px-4 py-2.5 text-xs text-[#FCD34D] lg:px-6"
          >
            <div className="flex items-center gap-2.5">
              <AlertTriangle className="h-4 w-4 shrink-0 text-[#F59E0B]" aria-hidden="true" />
              <span>
                No NVIDIA API key is configured. Add your own key in settings or configure{' '}
                <code className="font-mono">NVIDIA_API_KEY</code> on the server.
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                setSettingsFocusSection('apiKey');
                setIsSettingsOpen(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#92400E] bg-[#2B1D0A] px-2.5 py-1 text-xs font-semibold text-[#FDE68A] hover:bg-[#3A270E] whitespace-nowrap shrink-0"
            >
              <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Add API Key</span>
            </button>
          </div>
        )}

        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          className="flex-1 overflow-y-auto px-4 lg:px-6"
        >
          <div className="mx-auto max-w-3xl py-6">
            {!activeConversation || activeConversation.messages.length === 0 ? (
              <div className="py-16">
                <div className="mb-3 inline-flex h-10 w-10 items-center justify-center rounded-lg border border-[#23272F] bg-[#14171D]">
                  <Terminal className="h-5 w-5 text-[#A3E635]" aria-hidden="true" />
                </div>
                <h2 className="max-w-xl font-[family-name:var(--font-display)] text-2xl font-semibold tracking-tight text-[#F4F4F6] text-balance">
                  NVIDIA NIM Inference Workspace
                </h2>
                <p className="mt-2 max-w-xl text-sm leading-relaxed text-[#A1A1AA]">
                  Real-time SSE streaming routed through your Express backend to{' '}
                  <span className="font-mono text-[#E4E4E7]">
                    {settings.model.trim() || DEFAULT_MODEL}
                  </span>
                  . Credentials remain strictly protected.
                </p>

                <div className="mt-8 grid gap-2.5">
                  {STARTER_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => handleSend(prompt)}
                      className="rounded-lg border border-[#23272F] bg-[#121419] px-4 py-3 text-left text-sm text-[#D4D4D8] transition-colors hover:border-[#84CC16]/60 hover:bg-[#171A21] hover:text-[#F4F4F6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16]"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div>
                {activeConversation.messages.map((message, index) => (
                  <MessageItem
                    key={message.id}
                    message={message}
                    isStreamingThisMessage={streamingMessageId === message.id}
                    isBusy={streamingMessageId !== null}
                    canRegenerate={message.role === 'assistant' && index === lastAssistantIndex}
                    onRegenerate={() => handleRegenerate(message.id)}
                    onEditUserMessage={handleEditUserMessage}
                  />
                ))}
              </div>
            )}
          </div>
        </div>

        <ChatInput
          value={input}
          onChange={setInput}
          onSend={() => handleSend()}
          onStop={handleStop}
          isStreaming={streamingMessageId !== null}
          contextHint={
            settings.contextStrategy === 'sliding_window'
              ? `Window: last ${settings.contextWindowMessages} msgs`
              : `Budget: ${settings.contextBudgetChars.toLocaleString()} chars`
          }
          attachments={activeAttachments}
          onAttachEntries={handleAttachEntries}
          onRemoveAttachment={handleRemoveAttachment}
          onRemoveFolder={handleRemoveFolder}
          onClearAttachments={handleClearAttachments}
          isVoiceModeOpen={voice.isVoiceModeOpen}
          voiceState={voice.voiceState}
          voiceMicLevel={voice.micLevel}
          voiceTranscript={voice.voiceTranscript}
          voiceNotice={voice.voiceNotice}
          isVoiceMuted={voice.isVoiceMuted}
          onToggleVoiceMode={voice.toggleVoiceMode}
          onToggleVoiceMute={voice.toggleVoiceMute}
          onInterruptVoice={voice.interruptVoice}
          onSendVoiceTranscriptNow={voice.sendTranscriptNow}
        />
      </main>

      <SettingsDrawer
        isOpen={isSettingsOpen}
        settings={settings}
        onChange={setSettings}
        onClose={() => {
          setIsSettingsOpen(false);
          setSettingsFocusSection(null);
        }}
        serverConfigured={Boolean(serverHealth?.serverConfigured ?? serverHealth?.configured)}
        userApiKey={userApiKey}
        apiKeyStorageMode={apiKeyMode}
        onSaveApiKey={handleSaveApiKey}
        onClearApiKey={handleClearApiKey}
        initialFocusSection={settingsFocusSection}
      />
    </div>
  );
}
