// Splitting knowledge into chunks for embedding: copied from ai-agent-platform's
// embedding/chunking.service.ts (1000 characters with 200 overlap, cut at a sentence end, repeated lines dropped,
// tokens estimated as words × 1.3), as a plain class without NestJS's @Injectable (the knowledge module provides it).
// Changed after a QA finding: the agent's loop lost text. The last window was also cut back to a sentence end and then
// the loop stopped, dropping the final sentence; and the next window started from the window's end before that cut,
// so up to the cut's length minus the overlap was never in any chunk. Now the last window is kept whole and the next
// window starts from where the stored chunk really ended (minus the overlap). Chunk sizes and the rest are unchanged.

const DEFAULT_CHUNK_SIZE = 1000;
const DEFAULT_CHUNK_OVERLAP = 200;

export interface TextChunk {
  chunkIndex: number;
  chunkText: string;
  tokenCount: number;
}

export class ChunkingService {
  chunk(content: string, options: { chunkSize?: number; chunkOverlap?: number } = {}): TextChunk[] {
    const cleaned = this.clean(content);
    if (!cleaned) {
      return [];
    }

    const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
    const chunkOverlap = Math.min(options.chunkOverlap ?? DEFAULT_CHUNK_OVERLAP, chunkSize - 1);
    const chunks: TextChunk[] = [];
    let start = 0;

    while (start < cleaned.length) {
      const end = Math.min(start + chunkSize, cleaned.length);
      const window = cleaned.slice(start, end);
      const last = end >= cleaned.length;
      const chunkText = last ? window.trim() : this.trimToSentenceBoundary(window);

      if (chunkText) {
        chunks.push({
          chunkIndex: chunks.length,
          chunkText,
          tokenCount: estimateTokenCount(chunkText),
        });
      }

      if (last) {
        break;
      }

      // Where this chunk's text really ends in `cleaned` (it may have been cut back to a sentence end).
      const covered = chunkText ? start + (window.length - window.trimStart().length) + chunkText.length : end;
      start = Math.max(covered - chunkOverlap, start + 1);
    }

    return chunks;
  }

  clean(content: string): string {
    const lines = content
      .replace(/\r/g, "\n")
      .split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const deduped: string[] = [];
    const seen = new Set<string>();

    for (const line of lines) {
      const key = line.toLowerCase();
      if (seen.has(key)) {
        continue;
      }

      seen.add(key);
      deduped.push(line);
    }

    return deduped
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  private trimToSentenceBoundary(value: string): string {
    const trimmed = value.trim();
    if (trimmed.length < DEFAULT_CHUNK_SIZE * 0.7) {
      return trimmed;
    }

    const boundary = Math.max(
      trimmed.lastIndexOf(". "),
      trimmed.lastIndexOf("! "),
      trimmed.lastIndexOf("? "),
      trimmed.lastIndexOf("\n"),
    );

    if (boundary < DEFAULT_CHUNK_SIZE * 0.5) {
      return trimmed;
    }

    return trimmed.slice(0, boundary + 1).trim();
  }
}

export function estimateTokenCount(content: string): number {
  const words = content.split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.ceil(words * 1.3));
}
