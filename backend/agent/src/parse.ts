import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { Locator } from '@lumina/contract';

/** A run of text that shares one locator: a PDF page, or a Markdown section. */
export interface Block {
  text: string;
  locator: Locator;
}

export interface Parsed {
  blocks: Block[];
  pages?: number;
}

/** PDF → one block per page. Page numbers come from the PDF itself, 1-based. */
export async function parsePdf(data: Uint8Array): Promise<Parsed> {
  // verbosity 0: text extraction needs no fonts, so pdfjs's font-loading warnings are noise.
  const pdf = await getDocument({ data, isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0 })
    .promise;
  try {
    const blocks: Block[] = [];
    for (let page = 1; page <= pdf.numPages; page++) {
      const content = await (await pdf.getPage(page)).getTextContent();
      let text = '';
      for (const item of content.items) {
        if (!('str' in item)) continue;
        text += item.str + (item.hasEOL ? '\n' : ' ');
      }
      text = tidy(text);
      if (text) blocks.push({ text, locator: { page } });
    }
    return { blocks, pages: pdf.numPages };
  } finally {
    await pdf.destroy();
  }
}

/**
 * Markdown → one block per section, located by its heading and starting line; plain text
 * → one block located by line 1. Lines are 1-based, as an editor shows them.
 */
export function parseText(raw: string, markdown: boolean): Parsed {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  if (!markdown) return { blocks: lines.join('\n').trim() ? [{ text: tidy(raw), locator: { line: 1 } }] : [] };

  const blocks: Block[] = [];
  let heading: string | undefined;
  let start = 1;
  let buf: string[] = [];
  const flush = () => {
    const text = tidy(buf.join('\n'));
    if (text) blocks.push({ text, locator: heading ? { heading, line: start } : { line: start } });
    buf = [];
  };
  lines.forEach((line, i) => {
    const h = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      flush();
      heading = h[1];
      start = i + 1;
    } else {
      if (!buf.length && !heading) start = i + 1;
      buf.push(line);
    }
  });
  flush();
  return { blocks };
}

const tidy = (s: string) =>
  s
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const TARGET_CHARS = 900;
const OVERLAP_CHARS = 150;

/**
 * Split each block into overlapping chunks of ~900 characters on sentence boundaries.
 * A chunk never crosses blocks, so a PDF chunk's page is exact: a page-level citation is
 * only honest if the chunk came from that page alone.
 */
export function chunk(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    const sentences = b.text.split(/(?<=[.!?:])\s+|\n+/).filter((s) => s.trim());
    let cur: string[] = [];
    let len = 0;
    const emit = () => {
      if (cur.length) out.push({ text: cur.join(' '), locator: b.locator });
    };
    for (const s of sentences) {
      if (len + s.length > TARGET_CHARS && cur.length) {
        emit();
        // Carry the tail forward so a fact on the boundary is whole in at least one chunk.
        const keep: string[] = [];
        let kept = 0;
        for (let i = cur.length - 1; i >= 0 && kept < OVERLAP_CHARS; i--) {
          keep.unshift(cur[i]!);
          kept += cur[i]!.length;
        }
        cur = keep;
        len = kept;
      }
      cur.push(s.trim());
      len += s.length + 1;
    }
    emit();
  }
  return out;
}
