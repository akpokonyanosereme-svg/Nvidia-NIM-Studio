export interface ThinkSplitChunk {
  content: string;
  reasoning: string;
}

const OPEN_TAG = '<think>';
const CLOSE_TAG = '</think>';

function longestSuffixPrefixLength(text: string, tag: string): number {
  const lower = text.toLowerCase();
  const maxCheck = Math.min(lower.length, tag.length - 1);
  for (let len = maxCheck; len >= 1; len -= 1) {
    if (lower.endsWith(tag.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

/**
 * Incrementally separates `<think>...</think>` reasoning blocks from final
 * assistant content across arbitrary streaming chunk boundaries.
 */
export class ThinkTagStreamParser {
  private inThink = false;
  private pending = '';
  private hasEmittedContent = false;
  private trimLeadingNewlinesOnNextContent = false;

  private pushContent(text: string, currentOut: string): string {
    if (!text) return currentOut;
    let chunk = text;
    if (this.trimLeadingNewlinesOnNextContent && !this.hasEmittedContent) {
      chunk = chunk.replace(/^\n+/, '');
      if (!chunk) {
        return currentOut;
      }
      this.trimLeadingNewlinesOnNextContent = false;
    }
    if (chunk.length > 0) {
      this.hasEmittedContent = true;
    }
    return currentOut + chunk;
  }

  feed(chunk: string): ThinkSplitChunk {
    if (!chunk) {
      return { content: '', reasoning: '' };
    }

    this.pending += chunk;
    let content = '';
    let reasoning = '';

    while (this.pending.length > 0) {
      if (!this.inThink) {
        const openIdx = this.pending.toLowerCase().indexOf(OPEN_TAG);
        if (openIdx !== -1) {
          content = this.pushContent(this.pending.slice(0, openIdx), content);
          this.pending = this.pending.slice(openIdx + OPEN_TAG.length);
          this.inThink = true;
          continue;
        }

        const holdLen = longestSuffixPrefixLength(this.pending, OPEN_TAG);
        const safeLen = this.pending.length - holdLen;
        if (safeLen > 0) {
          content = this.pushContent(this.pending.slice(0, safeLen), content);
          this.pending = this.pending.slice(safeLen);
        }
        break;
      } else {
        const closeIdx = this.pending.toLowerCase().indexOf(CLOSE_TAG);
        if (closeIdx !== -1) {
          reasoning += this.pending.slice(0, closeIdx);
          this.pending = this.pending.slice(closeIdx + CLOSE_TAG.length);
          this.inThink = false;
          if (!this.hasEmittedContent) {
            this.trimLeadingNewlinesOnNextContent = true;
          }
          continue;
        }

        const holdLen = longestSuffixPrefixLength(this.pending, CLOSE_TAG);
        const safeLen = this.pending.length - holdLen;
        if (safeLen > 0) {
          reasoning += this.pending.slice(0, safeLen);
          this.pending = this.pending.slice(safeLen);
        }
        break;
      }
    }

    return { content, reasoning };
  }

  flush(): ThinkSplitChunk {
    if (!this.pending) {
      return { content: '', reasoning: '' };
    }

    const leftover = this.pending;
    this.pending = '';
    if (this.inThink) {
      return { content: '', reasoning: leftover };
    }
    return { content: this.pushContent(leftover, ''), reasoning: '' };
  }
}

export function splitThinkBlocks(rawText: string): ThinkSplitChunk {
  if (!rawText) {
    return { content: '', reasoning: '' };
  }
  const parser = new ThinkTagStreamParser();
  const a = parser.feed(rawText);
  const b = parser.flush();
  return {
    content: a.content + b.content,
    reasoning: a.reasoning + b.reasoning,
  };
}

export function stripThinkBlocks(rawText: string): string {
  return splitThinkBlocks(rawText).content.trim();
}
