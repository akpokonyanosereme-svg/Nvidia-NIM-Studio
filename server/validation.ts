import { z } from 'zod';

export const MAX_MESSAGES = 100;
export const MAX_MESSAGE_CHARS = 32_000;
export const MAX_TOTAL_CHARS = 120_000;
export const MAX_OUTPUT_TOKENS = 8192;

const messageSchema = z.object({
  role: z.enum(['system', 'user', 'assistant']),
  content: z
    .string()
    .min(1, 'Message content cannot be empty.')
    .max(MAX_MESSAGE_CHARS, `Message content cannot exceed ${MAX_MESSAGE_CHARS} characters.`)
    .refine((val) => val.trim().length > 0, {
      message: 'Message content cannot be blank whitespace.',
    }),
});

export function createChatRequestSchema(defaultModel: string) {
  return z
    .object({
      messages: z
        .array(messageSchema)
        .min(1, 'At least one message is required.')
        .max(MAX_MESSAGES, `Conversation cannot exceed ${MAX_MESSAGES} messages.`)
        .refine((msgs) => msgs.some((m) => m.role === 'user'), {
          message: 'At least one user message is required.',
        })
        .refine(
          (msgs) => msgs.reduce((acc, m) => acc + m.content.length, 0) <= MAX_TOTAL_CHARS,
          {
            message: `Total conversation size cannot exceed ${MAX_TOTAL_CHARS} characters.`,
          }
        ),
      model: z
        .string()
        .trim()
        .min(1, 'Model name cannot be empty.')
        .max(120, 'Model name cannot exceed 120 characters.')
        .regex(/^[a-zA-Z0-9._:/-]+$/, 'Model name contains invalid characters.')
        .optional()
        .default(defaultModel),
      temperature: z
        .number()
        .finite('Temperature must be a finite number.')
        .min(0, 'Temperature must be at least 0.')
        .max(2, 'Temperature cannot exceed 2.')
        .optional()
        .default(0.5),
      top_p: z
        .number()
        .finite('Top-p must be a finite number.')
        .gt(0, 'Top-p must be greater than 0.')
        .max(1, 'Top-p cannot exceed 1.')
        .optional()
        .default(1),
      max_tokens: z
        .number()
        .int('max_tokens must be an integer.')
        .min(1, 'max_tokens must be at least 1.')
        .max(MAX_OUTPUT_TOKENS, `max_tokens cannot exceed ${MAX_OUTPUT_TOKENS}.`)
        .optional()
        .default(4096),
      stream: z.boolean().optional().default(true),
      sessionId: z
        .string()
        .trim()
        .regex(/^[a-zA-Z0-9_-]{1,80}$/, 'Invalid sessionId format.')
        .optional(),
      ragEnabled: z.boolean().optional().default(true),
    })
    .strict();
}

export type ChatMessageInput = z.infer<typeof messageSchema>;

export interface ValidatedChatRequest {
  messages: ChatMessageInput[];
  model: string;
  temperature: number;
  top_p: number;
  max_tokens: number;
  stream: boolean;
  sessionId?: string;
  ragEnabled: boolean;
}
