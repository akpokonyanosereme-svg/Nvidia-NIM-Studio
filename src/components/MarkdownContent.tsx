import { isValidElement, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import { CodeBlock } from './CodeBlock';

interface MarkdownContentProps {
  content: string;
}

function extractTextFromChildren(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractTextFromChildren).join('');
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractTextFromChildren(node.props.children);
  }
  return '';
}

function isSafeExternalUrl(href: string | undefined): boolean {
  if (!href) return false;
  try {
    const parsed = new URL(href, 'https://example.com');
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

const MARKDOWN_COMPONENTS: Components = {
  h1: ({ children }) => (
    <h1 className="mt-5 mb-2 font-[family-name:var(--font-display)] text-xl font-semibold text-[#F4F4F6]">
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2 className="mt-4 mb-2 font-[family-name:var(--font-display)] text-lg font-semibold text-[#F4F4F6]">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="mt-3 mb-1.5 font-[family-name:var(--font-display)] text-base font-semibold text-[#F4F4F6]">
      {children}
    </h3>
  ),
  p: ({ children }) => <p className="leading-[1.65]">{children}</p>,
  ul: ({ children }) => <ul className="my-2 list-disc space-y-1.5 pl-6">{children}</ul>,
  ol: ({ children }) => <ol className="my-2 list-decimal space-y-1.5 pl-6">{children}</ol>,
  li: ({ children }) => <li className="leading-[1.6]">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="my-3 rounded-lg border border-[#23272F] bg-[#121419] px-4 py-3 text-[#D4D4D8]">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-5 border-[#23272F]" />,
  a: ({ href, children }) => {
    if (!isSafeExternalUrl(href)) {
      return <span className="text-[#A1A1AA]">{children}</span>;
    }
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-[#A3E635] underline decoration-[#A3E635]/40 underline-offset-4 hover:decoration-[#A3E635]"
      >
        {children}
      </a>
    );
  },
  table: ({ children }) => (
    <div className="my-4 overflow-x-auto rounded-lg border border-[#23272F]">
      <table className="w-full border-collapse text-left text-sm">{children}</table>
    </div>
  ),
  thead: ({ children }) => (
    <thead className="border-b border-[#23272F] bg-[#14171D] text-xs font-medium text-[#A1A1AA]">
      {children}
    </thead>
  ),
  th: ({ children }) => <th className="px-3.5 py-2.5">{children}</th>,
  td: ({ children }) => (
    <td className="border-t border-[#23272F] px-3.5 py-2.5 text-[#E4E4E7]">{children}</td>
  ),
  pre: ({ children }) => {
    let language = '';
    let rawCode = '';

    if (isValidElement<{ className?: string; children?: ReactNode }>(children)) {
      const cls = children.props.className || '';
      const match = /language-([a-zA-Z0-9_+-]+)/.exec(cls);
      if (match) {
        language = match[1];
      }
      rawCode = extractTextFromChildren(children.props.children).replace(/\n$/, '');
    } else {
      rawCode = extractTextFromChildren(children).replace(/\n$/, '');
    }

    return (
      <CodeBlock language={language} rawCode={rawCode}>
        {children}
      </CodeBlock>
    );
  },
  code: ({ className, children, ...props }) => {
    const isBlock =
      Boolean(className && className.includes('language-')) ||
      Boolean(className && className.includes('hljs'));
    if (isBlock) {
      return (
        <code className={className} {...props}>
          {children}
        </code>
      );
    }
    return (
      <code
        className="rounded bg-[#181B21] px-1.5 py-0.5 font-mono text-[13px] text-[#BEF264]"
        {...props}
      >
        {children}
      </code>
    );
  },
};

export function MarkdownContent({ content }: MarkdownContentProps) {
  return (
    <div className="space-y-3 text-[15px] leading-[1.65] text-[#E4E4E7] break-words">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeHighlight]}
        components={MARKDOWN_COMPONENTS}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
