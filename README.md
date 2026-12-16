# NVIDIA NIM Studio

Production-oriented LLM chat workspace powered by NVIDIA NIM OpenAI-compatible inference APIs, built with React, TypeScript, Express, and Server-Sent Events (SSE).

## Architecture

- **Frontend (`src/`)**: React 19 + TypeScript + Tailwind CSS v4 workspace featuring real-time SSE token rendering, Markdown and syntax-highlighted code blocks, conversation management, configurable context-window trimming, and model parameter controls.
- **Backend (`server.ts`, `server/`)**: Express server acting as a secure inference proxy (`POST /api/chat`, `GET /api/health`) that holds `NVIDIA_API_KEY` exclusively server-side, validates payloads with Zod, enforces CORS allowlisting and sliding-window IP rate limiting, applies upstream timeouts and client-abort propagation, and streams SSE frames incrementally.
- **Persistence (`src/lib/storage.ts`)**: Browser `localStorage` persistence via a clean `PersistenceAdapter` interface so conversations and non-secret model settings persist locally with a direct migration path to Supabase or a backend database.

## Installation & Configuration

1. Install dependencies:

```bash
npm install
```

2. Configure environment variables (see `.env.example`):

```env
NVIDIA_API_KEY=your_nvidia_api_key
NVIDIA_BASE_URL=https://integrate.api.nvidia.com/v1
NVIDIA_MODEL=qwen/qwen4-35b-a3b
ALLOWED_ORIGINS=https://your-production-domain.example
```

Never place `NVIDIA_API_KEY` in `VITE_*` variables or browser storage.

## Running Locally

Start the development server (Express API + Vite middleware on port 3000):

```bash
npm run dev
```

## Verification & Testing

Run TypeScript type checking:

```bash
npm run lint
```

Run automated backend and frontend tests (NVIDIA API calls are mocked in tests):

```bash
npm test
```

Build the production frontend bundle:

```bash
npm run build
```

## Production Deployment

1. Build the client bundle:
   ```bash
   npm run build
   ```
2. Set `NODE_ENV=production`, `NVIDIA_API_KEY`, `NVIDIA_BASE_URL`, `NVIDIA_MODEL`, and `ALLOWED_ORIGINS` (or `APP_URL`) in your hosting environment.
3. Start the server:
   ```bash
   npm start
   ```

## Migrating Persistence to Supabase

`src/lib/storage.ts` isolates all storage behind the `PersistenceAdapter` interface. To persist conversations in Supabase PostgreSQL instead of `localStorage`, implement `PersistenceAdapter` against a `conversations` and `messages` table (using Row-Level Security policies scoped to `auth.uid()`) or expose authenticated `/api/conversations` endpoints on the Express server.
