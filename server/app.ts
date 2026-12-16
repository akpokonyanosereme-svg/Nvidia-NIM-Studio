import express from 'express';
import type { Express, Request, Response, NextFunction } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import multer from 'multer';
import type { ServerConfig } from './config.ts';
import { createChatRequestSchema } from './validation.ts';
import { SlidingWindowRateLimiter, createRateLimitMiddleware } from './rateLimit.ts';
import {
  forwardNvidiaChatRequest,
  type FetchFn,
  type RagSourceCitationPayload,
} from './nvidia.ts';
import { extractArchiveBuffer } from '../shared/archiveExtractor.ts';
import { isArchiveFileName } from '../shared/ragFormats.ts';
import {
  chunkText,
  extractTextFromBuffer,
  getNormalizedExtension,
  isSupportedRagExtension,
  sanitizeRelativePath,
} from './rag/chunker.ts';
import {
  buildRagSystemPrompt,
  indexChunkEmbeddings,
  retrieveTopChunks,
} from './rag/retrieval.ts';
import {
  createDocumentId,
  getDefaultRagStorePath,
  isValidSessionId,
  MAX_FILES_PER_UPLOAD,
  MAX_RAG_FILE_BYTES,
  RagStore,
  type StoredRagDocument,
} from './rag/store.ts';
import {
  getDefaultWorkspaceStorePath,
  isValidWorkspaceId,
  WorkspaceStore,
} from './workspaceStore.ts';
import {
  forwardSpeakRequest,
  forwardTranscribeRequest,
  MAX_VOICE_AUDIO_BYTES,
} from './voice.ts';

export interface CreateAppOptions {
  config: ServerConfig;
  fetchImpl?: FetchFn;
  rateLimiter?: SlidingWindowRateLimiter;
  ragStore?: RagStore;
  workspaceStore?: WorkspaceStore;
}

function getRagUploadTempDir(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  const dir = path.join(os.tmpdir(), `nvidia-nim-rag-uploads-${uid}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function resolveRequestApiKey(req: Request, config: ServerConfig): string {
  const rawHeader = req.headers['x-nvidia-api-key'];
  const headerKey = typeof rawHeader === 'string' ? rawHeader.trim() : '';
  if (headerKey.length > 0 && headerKey.length <= 512) {
    return headerKey;
  }
  return config.nvidiaApiKey;
}

export function createApp(options: CreateAppOptions): Express {
  const { config } = options;
  const fetchImpl: FetchFn = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const ragStore =
    options.ragStore ?? new RagStore({ persistFilePath: getDefaultRagStorePath() });
  const workspaceStore =
    options.workspaceStore ?? new WorkspaceStore(getDefaultWorkspaceStorePath());
  const rateLimiter =
    options.rateLimiter ??
    new SlidingWindowRateLimiter({
      windowMs: config.rateLimitWindowMs,
      maxRequests: config.rateLimitMaxRequests,
    });

  const chatRequestSchema = createChatRequestSchema(config.nvidiaModel);
  const app = express();

  const uploadTempDir = getRagUploadTempDir();
  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => {
        try {
          fs.mkdirSync(uploadTempDir, { recursive: true });
          cb(null, uploadTempDir);
        } catch (err) {
          cb(err as Error, uploadTempDir);
        }
      },
      filename: (_req, _file, cb) => {
        cb(null, `${Date.now()}-${crypto.randomUUID()}.upload`);
      },
    }),
    limits: {
      fileSize: Math.max(MAX_RAG_FILE_BYTES, MAX_VOICE_AUDIO_BYTES),
      files: MAX_FILES_PER_UPLOAD,
    },
  });

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Security headers (iframe-compatible for AI Studio preview)
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });

  // Strict CORS allowlisting
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin) {
      if (!config.allowedOrigins.has(origin)) {
        res.status(403).json({
          error: {
            code: 'CORS_FORBIDDEN',
            message: 'Request origin is not allowed.',
          },
        });
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Nvidia-Api-Key');
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    next();
  });

  app.use('/api/workspace', express.json({ limit: '2mb' }));
  app.use('/api', express.json({ limit: '256kb' }));

  // Handle malformed JSON bodies safely
  app.use('/api', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({
        error: {
          code: 'INVALID_JSON',
          message: 'Request body must be valid JSON.',
        },
      });
      return;
    }
    if (
      err &&
      typeof err === 'object' &&
      'type' in err &&
      (err as { type: string }).type === 'entity.too.large'
    ) {
      res.status(413).json({
        error: {
          code: 'PAYLOAD_TOO_LARGE',
          message: 'Request payload exceeds the maximum allowed size.',
        },
      });
      return;
    }
    next(err);
  });

  app.get('/api/health', (req: Request, res: Response) => {
    const headerKey =
      typeof req.headers['x-nvidia-api-key'] === 'string'
        ? req.headers['x-nvidia-api-key'].trim()
        : '';
    res.status(200).json({
      status: 'ok',
      configured: Boolean(config.isConfigured || headerKey.length > 0),
      serverConfigured: config.isConfigured,
      defaultModel: config.nvidiaModel,
    });
  });

  app.get('/api/workspace', (req: Request, res: Response) => {
    const rawWorkspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId.trim() : '';
    if (!isValidWorkspaceId(rawWorkspaceId)) {
      res.status(400).json({
        error: {
          code: 'INVALID_WORKSPACE_ID',
          message: 'A valid workspaceId query parameter is required.',
        },
      });
      return;
    }
    const workspace = workspaceStore.getWorkspace(rawWorkspaceId);
    res.status(200).json({
      workspaceId: rawWorkspaceId,
      workspace,
    });
  });

  app.put('/api/workspace', (req: Request, res: Response) => {
    const rawWorkspaceId =
      typeof req.body?.workspaceId === 'string' ? req.body.workspaceId.trim() : '';
    if (!isValidWorkspaceId(rawWorkspaceId)) {
      res.status(400).json({
        error: {
          code: 'INVALID_WORKSPACE_ID',
          message: 'A valid workspaceId is required.',
        },
      });
      return;
    }

    const saved = workspaceStore.saveWorkspace(rawWorkspaceId, {
      conversations: Array.isArray(req.body?.conversations) ? req.body.conversations : [],
      activeConversationId:
        typeof req.body?.activeConversationId === 'string' ? req.body.activeConversationId : null,
      settings: req.body?.settings ?? null,
    });

    res.status(200).json({
      workspaceId: rawWorkspaceId,
      updatedAt: saved.updatedAt,
    });
  });

  const rateLimitMiddleware = createRateLimitMiddleware(rateLimiter);

  const handleMultipartUpload = (req: Request, res: Response, next: NextFunction) => {
    upload.array('files', MAX_FILES_PER_UPLOAD)(req, res, (err: unknown) => {
      if (!err) {
        next();
        return;
      }
      if (err instanceof multer.MulterError) {
        const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        const message =
          err.code === 'LIMIT_FILE_SIZE'
            ? `Uploaded file exceeds the ${Math.round(MAX_RAG_FILE_BYTES / (1024 * 1024))}MB limit.`
            : err.code === 'LIMIT_FILE_COUNT'
              ? `You can upload at most ${MAX_FILES_PER_UPLOAD} files per batch.`
              : `Upload error: ${err.message}`;
        res.status(status).json({ error: { code: 'UPLOAD_ERROR', message } });
        return;
      }
      res.status(400).json({
        error: { code: 'UPLOAD_ERROR', message: 'Failed to process uploaded files.' },
      });
    });
  };

  app.post(
    '/api/rag/index',
    rateLimitMiddleware,
    handleMultipartUpload,
    async (req: Request, res: Response) => {
      const files = (req.files as Express.Multer.File[] | undefined) ?? [];

      const cleanupTempFiles = async () => {
        await Promise.allSettled(
          files.map(async (file) => {
            const resolved = path.resolve(file.path);
            if (resolved.startsWith(uploadTempDir + path.sep)) {
              await fs.promises.unlink(resolved).catch(() => {});
            }
          })
        );
      };

      try {
        const rawSessionId =
          typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
        if (!isValidSessionId(rawSessionId)) {
          res.status(400).json({
            error: {
              code: 'INVALID_SESSION_ID',
              message: 'A valid sessionId is required to index documents.',
            },
          });
          return;
        }

        if (files.length === 0) {
          res.status(400).json({
            error: {
              code: 'NO_FILES_UPLOADED',
              message: 'Select at least one file or folder to index.',
            },
          });
          return;
        }

        let relativePaths: string[] = [];
        if (typeof req.body?.relativePaths === 'string') {
          try {
            const parsedPaths: unknown = JSON.parse(req.body.relativePaths);
            if (Array.isArray(parsedPaths)) {
              relativePaths = parsedPaths.map((p) => (typeof p === 'string' ? p : ''));
            }
          } catch {
            relativePaths = [];
          }
        }

        const effectiveApiKey = resolveRequestApiKey(req, config);
        const storedDocs: StoredRagDocument[] = [];
        const skipped: Array<{
          fileName: string;
          relativePath: string;
          sizeBytes: number;
          status: 'unsupported' | 'error';
          reason: string;
        }> = [];

        const indexSingleDocument = async (
          fileName: string,
          relPath: string,
          sizeBytes: number,
          buffer: Buffer
        ) => {
          if (!isSupportedRagExtension(fileName)) {
            skipped.push({
              fileName,
              relativePath: relPath,
              sizeBytes,
              status: 'unsupported',
              reason: `Unsupported format (${getNormalizedExtension(fileName) || 'unknown'})`,
            });
            return;
          }

          try {
            const ext = getNormalizedExtension(fileName);
            const extractedText = await extractTextFromBuffer(buffer, ext);
            const rawChunks = chunkText(extractedText);

            if (rawChunks.length === 0) {
              skipped.push({
                fileName,
                relativePath: relPath,
                sizeBytes,
                status: 'error',
                reason: 'No extractable text found in file.',
              });
              return;
            }

            const docId = createDocumentId();
            const chunks = rawChunks.map((content, chunkIndex) => ({
              docId,
              fileName,
              relativePath: relPath,
              chunkIndex,
              content,
            }));

            const embeddingStatus = await indexChunkEmbeddings(chunks, {
              baseUrl: config.nvidiaBaseUrl,
              apiKey: effectiveApiKey,
              embedModel: config.nvidiaEmbedModel,
              fetchImpl,
            });

            storedDocs.push({
              docId,
              fileName,
              relativePath: relPath,
              sizeBytes,
              ext,
              chunkCount: chunks.length,
              chunks,
              createdAt: Date.now(),
              embeddingStatus,
            });
          } catch (err: unknown) {
            const reason =
              err instanceof Error ? err.message : 'Failed to parse document text.';
            skipped.push({
              fileName,
              relativePath: relPath,
              sizeBytes,
              status: 'error',
              reason,
            });
          }
        };

        for (let i = 0; i < files.length; i += 1) {
          const file = files[i];
          const rawName = file.originalname || `document-${i + 1}`;
          const relPath = sanitizeRelativePath(relativePaths[i] || rawName, rawName);
          const fileName = path.posix.basename(relPath);

          const resolved = path.resolve(file.path);
          if (!resolved.startsWith(uploadTempDir + path.sep)) {
            skipped.push({
              fileName,
              relativePath: relPath,
              sizeBytes: file.size,
              status: 'error',
              reason: 'Invalid temporary upload path.',
            });
            continue;
          }

          const buffer = await fs.promises.readFile(resolved);

          if (isArchiveFileName(fileName)) {
            try {
              const archiveResult = extractArchiveBuffer(new Uint8Array(buffer), fileName);
              for (const item of archiveResult.skipped) {
                skipped.push({
                  fileName: item.fileName,
                  relativePath: item.relativePath,
                  sizeBytes: item.sizeBytes,
                  status: item.status,
                  reason: item.reason,
                });
              }
              for (const extracted of archiveResult.extracted) {
                await indexSingleDocument(
                  extracted.fileName,
                  extracted.relativePath,
                  extracted.bytes.byteLength,
                  Buffer.from(extracted.bytes)
                );
              }
              if (archiveResult.extracted.length === 0 && archiveResult.skipped.length === 0) {
                skipped.push({
                  fileName,
                  relativePath: relPath,
                  sizeBytes: file.size,
                  status: 'error',
                  reason: 'Archive contained no supported documents.',
                });
              }
            } catch (err: unknown) {
              skipped.push({
                fileName,
                relativePath: relPath,
                sizeBytes: file.size,
                status: 'error',
                reason: err instanceof Error ? err.message : 'Failed to extract archive.',
              });
            }
            continue;
          }

          await indexSingleDocument(fileName, relPath, file.size, buffer);
        }

        const indexed =
          storedDocs.length > 0 ? ragStore.upsertDocuments(rawSessionId, storedDocs) : [];

        res.status(200).json({
          sessionId: rawSessionId,
          indexed,
          skipped,
          totalSessionDocuments: ragStore.listDocuments(rawSessionId).length,
        });
      } finally {
        await cleanupTempFiles();
      }
    }
  );

  app.get('/api/rag/documents', (req: Request, res: Response) => {
    const rawSessionId =
      typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';
    if (!isValidSessionId(rawSessionId)) {
      res.status(400).json({
        error: {
          code: 'INVALID_SESSION_ID',
          message: 'A valid sessionId query parameter is required.',
        },
      });
      return;
    }
    res.status(200).json({
      sessionId: rawSessionId,
      documents: ragStore.listDocuments(rawSessionId),
    });
  });

  app.delete('/api/rag/documents/:docId', (req: Request, res: Response) => {
    const rawSessionId =
      typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';
    const docId = typeof req.params.docId === 'string' ? req.params.docId.trim() : '';
    if (!isValidSessionId(rawSessionId) || !docId) {
      res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: 'Valid sessionId and docId are required.',
        },
      });
      return;
    }
    const removed = ragStore.removeDocument(rawSessionId, docId);
    res.status(200).json({
      sessionId: rawSessionId,
      removed,
      documents: ragStore.listDocuments(rawSessionId),
    });
  });

  app.delete('/api/rag/documents', (req: Request, res: Response) => {
    const rawSessionId =
      typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';
    if (!isValidSessionId(rawSessionId)) {
      res.status(400).json({
        error: {
          code: 'INVALID_SESSION_ID',
          message: 'A valid sessionId query parameter is required.',
        },
      });
      return;
    }
    ragStore.clearSession(rawSessionId);
    res.status(200).json({
      sessionId: rawSessionId,
      documents: [],
    });
  });

  app.post('/api/voice/transcribe', rateLimitMiddleware, (req: Request, res: Response) => {
    upload.single('audio')(req, res, async (uploadErr: unknown) => {
      const uploadedFile = req.file;
      const cleanupAudioTemp = async () => {
        if (!uploadedFile) return;
        const resolved = path.resolve(uploadedFile.path);
        if (resolved.startsWith(uploadTempDir + path.sep)) {
          await fs.promises.unlink(resolved).catch(() => {});
        }
      };

      try {
        if (uploadErr) {
          res.status(400).json({
            error: { code: 'AUDIO_UPLOAD_ERROR', message: 'Failed to process uploaded audio.' },
          });
          return;
        }

        const effectiveApiKey = resolveRequestApiKey(req, config);
        if (!effectiveApiKey) {
          res.status(503).json({
            error: {
              code: 'API_KEY_MISSING',
              message: 'No NVIDIA API key configured for speech transcription.',
            },
          });
          return;
        }

        if (!uploadedFile) {
          res.status(400).json({
            error: { code: 'NO_AUDIO', message: 'Audio recording is required.' },
          });
          return;
        }

        const resolved = path.resolve(uploadedFile.path);
        if (!resolved.startsWith(uploadTempDir + path.sep)) {
          res.status(400).json({
            error: { code: 'INVALID_UPLOAD_PATH', message: 'Invalid audio file path.' },
          });
          return;
        }

        const audioBuffer = await fs.promises.readFile(resolved);
        const model =
          typeof req.body?.model === 'string' && req.body.model.trim()
            ? req.body.model.trim()
            : undefined;

        const result = await forwardTranscribeRequest({
          baseUrl: config.nvidiaBaseUrl,
          apiKey: effectiveApiKey,
          audioBuffer,
          fileName: uploadedFile.originalname || 'recording.webm',
          mimeType: uploadedFile.mimetype || 'audio/webm',
          model,
          fetchImpl,
        });

        res.status(result.status).json(result.body);
      } finally {
        await cleanupAudioTemp();
      }
    });
  });

  app.post('/api/voice/speak', rateLimitMiddleware, async (req: Request, res: Response) => {
    const effectiveApiKey = resolveRequestApiKey(req, config);
    if (!effectiveApiKey) {
      res.status(503).json({
        error: {
          code: 'API_KEY_MISSING',
          message: 'No NVIDIA API key configured for speech synthesis.',
        },
      });
      return;
    }

    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > 2000) {
      res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Text for speech synthesis must be between 1 and 2000 characters.',
        },
      });
      return;
    }

    const voice =
      typeof req.body?.voice === 'string' && req.body.voice.trim()
        ? req.body.voice.trim().slice(0, 80)
        : undefined;
    const model =
      typeof req.body?.model === 'string' && req.body.model.trim()
        ? req.body.model.trim().slice(0, 120)
        : undefined;
    const speed =
      typeof req.body?.speed === 'number' &&
      Number.isFinite(req.body.speed) &&
      req.body.speed >= 0.5 &&
      req.body.speed <= 2.0
        ? req.body.speed
        : undefined;

    const result = await forwardSpeakRequest({
      baseUrl: config.nvidiaBaseUrl,
      apiKey: effectiveApiKey,
      text,
      voice,
      model,
      speed,
      fetchImpl,
    });

    if (result.status !== 200 || !result.audioBuffer) {
      res.status(result.status).json(
        result.errorBody ?? {
          error: { code: 'TTS_ERROR', message: 'Failed to synthesize speech.' },
        }
      );
      return;
    }

    res.setHeader('Content-Type', result.contentType || 'audio/wav');
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(result.audioBuffer);
  });

  app.post('/api/chat', rateLimitMiddleware, async (req: Request, res: Response) => {
    const effectiveApiKey = resolveRequestApiKey(req, config);
    if (!effectiveApiKey) {
      res.status(503).json({
        error: {
          code: 'API_KEY_MISSING',
          message:
            'NVIDIA_API_KEY is not configured. Add a server key or enter your personal NVIDIA API key in Model settings.',
        },
      });
      return;
    }

    const parsed = chatRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: firstIssue?.message || 'Invalid chat request payload.',
        },
      });
      return;
    }

    const payload = { ...parsed.data, messages: [...parsed.data.messages] };
    let ragSources: RagSourceCitationPayload[] | undefined;

    const clientAbortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        clientAbortController.abort();
      }
    };
    res.on('close', onClose);
    if (res.closed || res.destroyed) {
      onClose();
    }

    try {
      if (payload.sessionId && payload.ragEnabled) {
        const sessionChunks = ragStore.getChunks(payload.sessionId);
        if (sessionChunks.length > 0) {
          const latestUserMsg = [...payload.messages]
            .reverse()
            .find((m) => m.role === 'user');
          const queryText = latestUserMsg?.content ?? '';
          const retrieval = await retrieveTopChunks(queryText, sessionChunks, {
            baseUrl: config.nvidiaBaseUrl,
            apiKey: effectiveApiKey,
            embedModel: config.nvidiaEmbedModel,
            fetchImpl,
            topK: 5,
          });

          if (clientAbortController.signal.aborted) {
            return;
          }

          if (retrieval.chunks.length > 0) {
            ragSources = retrieval.chunks.map((c) => ({
              docId: c.docId,
              fileName: c.fileName,
              relativePath: c.relativePath,
              chunkIndex: c.chunkIndex,
              excerpt: c.excerpt,
              score: c.score,
              method: c.method,
            }));

            const existingSystemIdx = payload.messages.findIndex(
              (m) => m.role === 'system'
            );
            const augmentedSystem = buildRagSystemPrompt(
              existingSystemIdx !== -1 ? payload.messages[existingSystemIdx].content : '',
              retrieval.chunks
            );

            if (existingSystemIdx !== -1) {
              payload.messages[existingSystemIdx] = {
                role: 'system',
                content: augmentedSystem,
              };
            } else {
              payload.messages.unshift({
                role: 'system',
                content: augmentedSystem,
              });
            }
          }
        }
      }

      if (clientAbortController.signal.aborted) {
        return;
      }

      await forwardNvidiaChatRequest({
        baseUrl: config.nvidiaBaseUrl,
        apiKey: effectiveApiKey,
        payload,
        timeoutMs: config.requestTimeoutMs,
        ttfbTimeoutMs: config.ttfbTimeoutMs,
        clientSignal: clientAbortController.signal,
        fetchImpl,
        res,
        ragSources,
      });
    } finally {
      res.off('close', onClose);
    }
  });

  return app;
}
