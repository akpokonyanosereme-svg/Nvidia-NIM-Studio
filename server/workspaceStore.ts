import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface PersistedWorkspacePayload {
  workspaceId: string;
  conversations: unknown[];
  activeConversationId: string | null;
  settings: Record<string, unknown> | null;
  updatedAt: number;
}

export function isValidWorkspaceId(workspaceId: string): boolean {
  return /^[a-zA-Z0-9_-]{1,80}$/.test(workspaceId);
}

export function getDefaultWorkspaceStorePath(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  return path.join(os.tmpdir(), `nvidia-nim-studio-data-${uid}`, 'workspace-store.json');
}

function sanitizeSettingsForPersistence(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const clone: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  // Never store user API keys or secrets inside server-side workspace snapshots
  delete clone.apiKey;
  delete clone.nvidiaApiKey;
  return clone;
}

export class WorkspaceStore {
  private readonly workspaces = new Map<string, PersistedWorkspacePayload>();
  private readonly persistFilePath: string | null;

  constructor(persistFilePath: string | null = null) {
    this.persistFilePath = persistFilePath;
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
        workspaces?: Record<string, PersistedWorkspacePayload>;
      };
      if (!parsed || typeof parsed !== 'object' || !parsed.workspaces) return;

      for (const [id, entry] of Object.entries(parsed.workspaces)) {
        if (!isValidWorkspaceId(id) || !entry || typeof entry !== 'object') continue;
        this.workspaces.set(id, {
          workspaceId: id,
          conversations: Array.isArray(entry.conversations) ? entry.conversations : [],
          activeConversationId:
            typeof entry.activeConversationId === 'string' ? entry.activeConversationId : null,
          settings: sanitizeSettingsForPersistence(entry.settings),
          updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : Date.now(),
        });
      }
    } catch {
      // Ignore corrupt workspace store gracefully
    }
  }

  private persistToDisk(): void {
    if (!this.persistFilePath) return;
    try {
      const dir = path.dirname(this.persistFilePath);
      fs.mkdirSync(dir, { recursive: true });
      const serializable: Record<string, PersistedWorkspacePayload> = {};
      for (const [id, entry] of this.workspaces.entries()) {
        serializable[id] = entry;
      }
      const tempPath = `${this.persistFilePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(tempPath, JSON.stringify({ workspaces: serializable }), 'utf8');
      fs.renameSync(tempPath, this.persistFilePath);
    } catch {
      // Ignore transient disk write failures gracefully
    }
  }

  getWorkspace(workspaceId: string): PersistedWorkspacePayload | null {
    if (!isValidWorkspaceId(workspaceId)) return null;
    return this.workspaces.get(workspaceId) ?? null;
  }

  saveWorkspace(
    workspaceId: string,
    payload: {
      conversations: unknown[];
      activeConversationId: string | null;
      settings: unknown;
    }
  ): PersistedWorkspacePayload {
    const sanitized: PersistedWorkspacePayload = {
      workspaceId,
      conversations: Array.isArray(payload.conversations) ? payload.conversations.slice(0, 100) : [],
      activeConversationId:
        typeof payload.activeConversationId === 'string' ? payload.activeConversationId : null,
      settings: sanitizeSettingsForPersistence(payload.settings),
      updatedAt: Date.now(),
    };
    this.workspaces.set(workspaceId, sanitized);
    this.persistToDisk();
    return sanitized;
  }
}
