import { ChunkType, CodeDocChunk } from './types.js';

const CODE_EXTENSIONS = /\.(py|ts|tsx|js|jsx|mjs|cjs|java)$/i;
const DOC_EXTENSIONS = /\.(md|txt|rst)$/i;

const DEFAULT_MAX_CHUNK_CHARS = 1000;
const MIN_COMMENT_CHARS = 12;

export interface ChunkExtractorOptions {
  maxChunkChars?: number;
  minCommentChars?: number;
}

/**
 * Extracts semantic text chunks (docstrings, block/line comments, markdown sections,
 * and declaration signatures) from source and documentation files for vector indexing.
 */
export class ChunkExtractor {
  private readonly maxChunkChars: number;
  private readonly minCommentChars: number;

  constructor(options: ChunkExtractorOptions = {}) {
    this.maxChunkChars = options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
    this.minCommentChars = options.minCommentChars ?? MIN_COMMENT_CHARS;
  }

  supports(filePath: string): boolean {
    return CODE_EXTENSIONS.test(filePath) || DOC_EXTENSIONS.test(filePath);
  }

  extractFromFile(filePath: string, source: string): CodeDocChunk[] {
    const normPath = filePath.replace(/\\/g, '/');
    const normalizedSource = source.replace(/\r\n/g, '\n');

    if (DOC_EXTENSIONS.test(normPath)) {
      return this.extractDocChunks(normPath, normalizedSource);
    }
    if (normPath.endsWith('.py')) {
      return this.extractPythonChunks(normPath, normalizedSource);
    }
    if (CODE_EXTENSIONS.test(normPath)) {
      return this.extractBraceLangChunks(normPath, normalizedSource);
    }
    return [];
  }

  private extractDocChunks(filePath: string, source: string): CodeDocChunk[] {
    const lines = source.split('\n');
    const chunks: CodeDocChunk[] = [];
    let currentHeading = '';
    let buffer: string[] = [];
    let startLine = 1;

    const flush = (endLine: number) => {
      const rawText = buffer.join('\n').trim();
      buffer = [];
      if (rawText.length < this.minCommentChars) return;
      for (const piece of this.splitLargeText(rawText)) {
        chunks.push(
          this.makeChunk(
            filePath,
            startLine,
            Math.max(startLine, endLine),
            'doc',
            piece,
            currentHeading || undefined,
          ),
        );
      }
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      const headingMatch = line.match(/^#{1,6}\s+(.+)/);
      if (headingMatch) {
        flush(i);
        currentHeading = headingMatch[1]!.trim();
        startLine = i + 1;
        buffer.push(line);
      } else {
        if (buffer.length === 0) startLine = i + 1;
        buffer.push(line);
      }
    }
    flush(lines.length);

    return chunks;
  }

  private extractPythonChunks(filePath: string, source: string): CodeDocChunk[] {
    const lines = source.split('\n');
    const chunks: CodeDocChunk[] = [];
    const coveredLines = new Set<number>();

    // 1. Extract triple-quoted docstrings and associate with nearest preceding def/class
    let i = 0;
    while (i < lines.length) {
      const line = lines[i] ?? '';
      const quoteMatch = line.match(/^(\s*)(?:[rRuUfFbB]{0,2})("""|''')/);
      if (!quoteMatch) {
        i++;
        continue;
      }

      const delim = quoteMatch[2]!;
      const startLine = i + 1;
      const afterStart = line.slice(quoteMatch[0].length);
      const bodyLines: string[] = [];

      let endLine = startLine;
      const sameLineCloseIdx = afterStart.indexOf(delim);
      if (sameLineCloseIdx !== -1) {
        bodyLines.push(afterStart.slice(0, sameLineCloseIdx));
      } else {
        if (afterStart.trim()) bodyLines.push(afterStart);
        let j = i + 1;
        while (j < lines.length) {
          const nextLine = lines[j] ?? '';
          const closeIdx = nextLine.indexOf(delim);
          if (closeIdx !== -1) {
            bodyLines.push(nextLine.slice(0, closeIdx));
            endLine = j + 1;
            break;
          }
          bodyLines.push(nextLine);
          j++;
        }
        if (endLine === startLine) endLine = lines.length;
      }

      for (let k = startLine; k <= endLine; k++) coveredLines.add(k);
      const symbolName = this.findNearestPrecedingSymbol(lines, i - 1);
      const text = bodyLines.join('\n').trim();
      if (text.length >= this.minCommentChars) {
        for (const piece of this.splitLargeText(text)) {
          chunks.push(this.makeChunk(filePath, startLine, endLine, 'docstring', piece, symbolName));
        }
      }
      i = endLine;
    }

    // 2. Extract consecutive `#` comment blocks
    this.collectLineComments(
      filePath,
      lines,
      (line) => {
        const m = line.match(/^\s*#\s?(.*)$/);
        return m ? m[1]! : null;
      },
      coveredLines,
      chunks,
    );

    // 3. Fallback signature chunks for Python defs/classes lacking docstrings
    this.collectFallbackSignatures(
      filePath,
      lines,
      /^\s*(?:async\s+)?(?:def|class)\s+([a-zA-Z_][a-zA-Z0-9_]*)/,
      chunks,
    );

    return chunks;
  }

  private extractBraceLangChunks(filePath: string, source: string): CodeDocChunk[] {
    const lines = source.split('\n');
    const chunks: CodeDocChunk[] = [];
    const coveredLines = new Set<number>();

    // 1. Extract /* ... */ and /** ... */ block comments
    let i = 0;
    while (i < lines.length) {
      const line = lines[i] ?? '';
      const startIdx = line.indexOf('/*');
      if (startIdx === -1) {
        i++;
        continue;
      }

      const startLine = i + 1;
      let endLine = startLine;
      const bodyLines: string[] = [];
      const afterStart = line.slice(startIdx + 2);
      const closeSame = afterStart.indexOf('*/');

      if (closeSame !== -1) {
        bodyLines.push(afterStart.slice(0, closeSame));
      } else {
        bodyLines.push(afterStart);
        let j = i + 1;
        while (j < lines.length) {
          const nextLine = lines[j] ?? '';
          const closeIdx = nextLine.indexOf('*/');
          if (closeIdx !== -1) {
            bodyLines.push(nextLine.slice(0, closeIdx));
            endLine = j + 1;
            break;
          }
          bodyLines.push(nextLine);
          j++;
        }
        if (endLine === startLine) endLine = lines.length;
      }

      for (let k = startLine; k <= endLine; k++) coveredLines.add(k);
      const cleaned = bodyLines
        .map((l) => l.replace(/^\s*\*+\s?/, '').trim())
        .filter(Boolean)
        .join('\n')
        .trim();

      const symbolName = this.findNearestFollowingSymbol(lines, endLine);
      const chunkType: ChunkType = line.slice(startIdx).startsWith('/**') ? 'docstring' : 'comment';

      if (cleaned.length >= this.minCommentChars) {
        for (const piece of this.splitLargeText(cleaned)) {
          chunks.push(this.makeChunk(filePath, startLine, endLine, chunkType, piece, symbolName));
        }
      }
      i = endLine;
    }

    // 2. Extract consecutive `//` line comment blocks
    this.collectLineComments(
      filePath,
      lines,
      (line) => {
        const m = line.match(/^\s*\/\/\s?(.*)$/);
        return m ? m[1]! : null;
      },
      coveredLines,
      chunks,
    );

    // 3. Fallback signature chunks for exports/functions/classes lacking comments
    this.collectFallbackSignatures(
      filePath,
      lines,
      /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|interface|type)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)|^\s*(?:public|private|protected)\s+(?:static\s+)?(?:[\w<>[\]]+\s+)+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/,
      chunks,
    );

    return chunks;
  }

  private collectLineComments(
    filePath: string,
    lines: string[],
    matcher: (line: string) => string | null,
    coveredLines: Set<number>,
    out: CodeDocChunk[],
  ): void {
    let blockStart = -1;
    let blockLines: string[] = [];

    const flush = (endLine: number) => {
      const text = blockLines.join('\n').trim();
      const start = blockStart;
      blockStart = -1;
      blockLines = [];
      if (start === -1 || text.length < this.minCommentChars) return;
      const symbolName = this.findNearestFollowingSymbol(lines, endLine);
      for (const piece of this.splitLargeText(text)) {
        out.push(this.makeChunk(filePath, start, endLine, 'comment', piece, symbolName));
      }
    };

    for (let i = 0; i < lines.length; i++) {
      const lineNum = i + 1;
      if (coveredLines.has(lineNum)) {
        flush(lineNum - 1);
        continue;
      }
      const commentText = matcher(lines[i] ?? '');
      if (commentText !== null) {
        if (blockStart === -1) blockStart = lineNum;
        if (commentText.trim()) blockLines.push(commentText.trim());
      } else {
        flush(lineNum - 1);
      }
    }
    flush(lines.length);
  }

  private collectFallbackSignatures(
    filePath: string,
    lines: string[],
    pattern: RegExp,
    out: CodeDocChunk[],
  ): void {
    const documentedSymbols = new Set(out.map((c) => c.symbolName).filter(Boolean));
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      const match = line.match(pattern);
      const symbolName = match?.[1] ?? match?.[2];
      if (!symbolName || documentedSymbols.has(symbolName)) continue;

      documentedSymbols.add(symbolName);
      out.push(this.makeChunk(filePath, i + 1, i + 1, 'signature', line.trim(), symbolName));
    }
  }

  private findNearestPrecedingSymbol(lines: string[], idx: number): string | undefined {
    for (let i = idx; i >= Math.max(0, idx - 3); i--) {
      const m = (lines[i] ?? '').match(/^\s*(?:async\s+)?(?:def|class)\s+([a-zA-Z_][a-zA-Z0-9_]*)/);
      if (m?.[1]) return m[1];
      if ((lines[i] ?? '').trim().length > 0) break;
    }
    return undefined;
  }

  private findNearestFollowingSymbol(lines: string[], startIdx: number): string | undefined {
    for (let i = startIdx; i < Math.min(lines.length, startIdx + 3); i++) {
      const line = (lines[i] ?? '').trim();
      if (!line || line.startsWith('@')) continue;
      const m = line.match(
        /(?:async\s+)?(?:def|function|class|interface|type)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)|(?:const|let|var)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=/,
      );
      if (m) return m[1] ?? m[2];
      break;
    }
    return undefined;
  }

  private splitLargeText(text: string): string[] {
    if (text.length <= this.maxChunkChars) return [text];

    const pieces: string[] = [];
    let start = 0;
    while (start < text.length) {
      let end = Math.min(text.length, start + this.maxChunkChars);
      if (end < text.length) {
        const lastBreak = text.lastIndexOf('\n', end);
        if (lastBreak > start + Math.floor(this.maxChunkChars * 0.5)) {
          end = lastBreak;
        }
      }
      const slice = text.slice(start, end).trim();
      if (slice) pieces.push(slice);
      start = end;
    }
    return pieces;
  }

  private makeChunk(
    filePath: string,
    startLine: number,
    endLine: number,
    chunkType: ChunkType,
    text: string,
    symbolName?: string,
  ): CodeDocChunk {
    return {
      id: `vec:${filePath}:${startLine}-${endLine}:${chunkType}`,
      filePath,
      startLine,
      endLine,
      chunkType,
      ...(symbolName ? { symbolName } : {}),
      text,
    };
  }
}
