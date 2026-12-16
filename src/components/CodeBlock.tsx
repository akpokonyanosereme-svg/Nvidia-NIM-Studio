import { useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';

interface CodeBlockProps {
  language: string;
  rawCode: string;
  children: ReactNode;
}

export function CodeBlock({ language, rawCode, children }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(rawCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback ignored if clipboard permissions are blocked
    }
  };

  return (
    <div className="my-4 overflow-hidden rounded-lg border border-[#23272F] bg-[#0E1014]">
      <div className="flex items-center justify-between border-b border-[#23272F] bg-[#14171D] px-3.5 py-2">
        <span className="font-mono text-xs text-[#A1A1AA]">
          {language || 'code'}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label="Copy code"
          className="inline-flex items-center gap-1.5 rounded px-2 py-1 text-xs font-medium text-[#A1A1AA] transition-colors hover:bg-[#1E222A] hover:text-[#F4F4F6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#84CC16] whitespace-nowrap shrink-0"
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
      </div>
      <pre className="overflow-x-auto p-4 font-mono text-[13px] leading-relaxed text-[#E4E4E7]">
        {children}
      </pre>
    </div>
  );
}
