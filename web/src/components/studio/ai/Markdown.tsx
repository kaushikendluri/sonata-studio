"use client";

import { useMemo } from "react";

/**
 * Minimal markdown renderer for AI replies.
 *
 * Deliberately hand-rolled rather than pulling a parser: the output surface is small
 * (bold, italic, inline code, bullets, headings) and building the React tree directly
 * means no dangerouslySetInnerHTML anywhere in the app — provider text, local or remote,
 * can never inject markup.
 */
export function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => parseBlocks(text), [text]);

  return (
    <div className="text-2xs text-ink-200 leading-relaxed space-y-1.5">
      {blocks.map((b, i) => {
        switch (b.kind) {
          case "heading":
            return (
              <div key={i} className="text-2xs font-semibold text-ink-100 mt-2 first:mt-0">
                {inline(b.text)}
              </div>
            );
          case "bullet":
            return (
              <ul key={i} className="space-y-0.5 pl-3">
                {b.items.map((item, j) => (
                  <li key={j} className="list-disc list-outside marker:text-ink-500">
                    {inline(item)}
                  </li>
                ))}
              </ul>
            );
          case "code":
            return (
              <pre
                key={i}
                className="bg-ink-950 border border-ink-800 rounded p-2 overflow-x-auto text-[10px] font-mono text-ink-300"
              >
                {b.text}
              </pre>
            );
          default:
            return (
              <p key={i} className="whitespace-pre-wrap">
                {inline(b.text)}
              </p>
            );
        }
      })}
    </div>
  );
}

type Block =
  | { kind: "para"; text: string }
  | { kind: "heading"; text: string }
  | { kind: "bullet"; items: string[] }
  | { kind: "code"; text: string };

function parseBlocks(text: string): Block[] {
  const lines = text.split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let bullets: string[] = [];
  let code: string[] | null = null;

  const flushParagraph = () => {
    if (paragraph.length) {
      blocks.push({ kind: "para", text: paragraph.join("\n").trim() });
      paragraph = [];
    }
  };
  const flushBullets = () => {
    if (bullets.length) {
      blocks.push({ kind: "bullet", items: bullets });
      bullets = [];
    }
  };

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      if (code) {
        blocks.push({ kind: "code", text: code.join("\n") });
        code = null;
      } else {
        flushParagraph();
        flushBullets();
        code = [];
      }
      continue;
    }
    if (code) {
      code.push(line);
      continue;
    }

    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      flushParagraph();
      bullets.push(bullet[1]);
      continue;
    }
    flushBullets();

    if (/^\s*#{1,4}\s+/.test(line)) {
      flushParagraph();
      blocks.push({ kind: "heading", text: line.replace(/^\s*#{1,4}\s+/, "") });
      continue;
    }
    // a line that is entirely bold reads as a heading
    if (/^\*\*[^*]+\*\*$/.test(line.trim())) {
      flushParagraph();
      blocks.push({ kind: "heading", text: line.trim().slice(2, -2) });
      continue;
    }

    if (line.trim() === "") {
      flushParagraph();
      continue;
    }
    paragraph.push(line);
  }

  if (code) blocks.push({ kind: "code", text: code.join("\n") });
  flushParagraph();
  flushBullets();
  return blocks;
}

/** Inline emphasis: bold, italic and inline code. */
function inline(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*|_[^_]+_)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const token = match[0];
    if (token.startsWith("**")) {
      out.push(
        <strong key={key++} className="font-semibold text-ink-100">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("`")) {
      out.push(
        <code key={key++} className="font-mono text-[10px] text-accent bg-ink-950 px-1 rounded">
          {token.slice(1, -1)}
        </code>,
      );
    } else {
      out.push(
        <em key={key++} className="italic text-ink-300">
          {token.slice(1, -1)}
        </em>,
      );
    }
    last = match.index + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
