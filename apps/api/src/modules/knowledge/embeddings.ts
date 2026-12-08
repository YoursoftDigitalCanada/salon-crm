// Embeddings for the knowledge base. The provider interface and the OpenAI provider are copied from ai-agent-platform's
// embedding/providers/embedding.provider.ts and openai-embedding.provider.ts: POST /v1/embeddings with the model, the
// texts, `dimensions` 1536 and `encoding_format` "float", vectors put back in input order, OpenAI's error message
// passed on. Changed: settings come from this API's env (OPENAI_API_KEY, OPENAI_EMBEDDING_MODEL; the dimensions are
// fixed at 1536, the agent's default and the size of knowledge_embeddings.embedding), the request has this API's
// OpenAI time limit (OPENAI_TIMEOUT_MS) besides the caller's signal, `user` is not sent (the agent sends its acting
// user; here the work is the salon's, not a person's), and errors are EmbeddingUnavailableError rather than NestJS's
// ServiceUnavailableException, so a caller can tell "the AI is down" from a bug.
//
// AI_MODE=fake (as fake.ts plays OpenAI for the WhatsApp bot): a local stand-in, no network, no key. Each text becomes
// a 1536-number vector from its words (each word hashed to a position, counted, then scaled to length 1), so texts
// that share words are close by cosine and a test can search for real. It is not a language model: "haircut" and
// "trim" are not close. Per salon, Redis can switch it off (FAKE_EMBED_DOWN, to play an outage) and counts the texts it
// embedded (FAKE_EMBED_COUNT, so a test sees that unchanged knowledge isn't embedded again).
import type { Redis } from "ioredis";
import type { Env } from "../../env";

export const EMBEDDING_DIMENSIONS = 1536;
export const FAKE_EMBED_DOWN = "dev:ai:embed-down:";
export const FAKE_EMBED_COUNT = "dev:ai:embed-count:";

export interface GenerateEmbeddingsInput {
  texts: string[];
  /** The salon the texts are for (the fake keeps its outage switch and count per salon). */
  tenantId: string;
  signal?: AbortSignal;
}

export interface GenerateEmbeddingsResult {
  model: string;
  dimensions: number;
  vectors: number[][];
}

export interface EmbeddingProvider {
  generate(input: GenerateEmbeddingsInput): Promise<GenerateEmbeddingsResult>;
}

/** OpenAI can't embed now (no key, an error answer, a timeout): the knowledge stays as it was. */
export class EmbeddingUnavailableError extends Error {}

interface OpenAIEmbeddingResponse {
  data: Array<{ index: number; embedding: number[] }>;
  model: string;
}

export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  constructor(private readonly env: Pick<Env, "OPENAI_API_KEY" | "OPENAI_EMBEDDING_MODEL" | "OPENAI_TIMEOUT_MS">) {}

  async generate(input: GenerateEmbeddingsInput): Promise<GenerateEmbeddingsResult> {
    const apiKey = this.env.OPENAI_API_KEY;
    if (!apiKey) throw new EmbeddingUnavailableError("OpenAI API key is not configured.");
    const model = this.env.OPENAI_EMBEDDING_MODEL;
    const dimensions = EMBEDDING_DIMENSIONS;
    const signal = input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(this.env.OPENAI_TIMEOUT_MS)]) : AbortSignal.timeout(this.env.OPENAI_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch("https://api.openai.com/v1/embeddings", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        signal,
        body: JSON.stringify({ model, input: input.texts, dimensions, encoding_format: "float" }),
      });
    } catch (err) {
      throw new EmbeddingUnavailableError(`OpenAI embeddings request failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: { message?: unknown } } | null;
      const message = typeof body?.error?.message === "string" ? body.error.message : `OpenAI embeddings request failed with status ${response.status}.`;
      throw new EmbeddingUnavailableError(message);
    }
    const body = (await response.json()) as OpenAIEmbeddingResponse;
    const ordered = [...body.data].sort((a, b) => a.index - b.index);
    const vectors = ordered.map((item) => item.embedding);
    return { model: body.model || model, dimensions: vectors[0]?.length ?? dimensions, vectors };
  }
}

/** The fake's vector for one text: hashed word counts, length 1 (all zeros for a text without words). */
export function fakeVector(text: string): number[] {
  const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const word of text.toLowerCase().normalize("NFKD").match(/[\p{L}\p{N}]+/gu) ?? []) {
    // FNV-1a, 32 bits.
    let h = 0x811c9dc5;
    for (let i = 0; i < word.length; i++) h = Math.imul(h ^ word.charCodeAt(i), 0x01000193) >>> 0;
    v[h % EMBEDDING_DIMENSIONS]! += 1;
  }
  const norm = Math.sqrt(v.reduce((a, x) => a + x * x, 0));
  return norm ? v.map((x) => x / norm) : v;
}

export class FakeEmbeddingProvider implements EmbeddingProvider {
  constructor(
    private readonly redis: Redis,
    private readonly model: string,
  ) {}

  async generate(input: GenerateEmbeddingsInput): Promise<GenerateEmbeddingsResult> {
    input.signal?.throwIfAborted();
    if (await this.redis.get(FAKE_EMBED_DOWN + input.tenantId)) throw new EmbeddingUnavailableError("stand-in error");
    await this.redis.multi().incrby(FAKE_EMBED_COUNT + input.tenantId, input.texts.length).expire(FAKE_EMBED_COUNT + input.tenantId, 3600).exec();
    return { model: `fake-${this.model}`, dimensions: EMBEDDING_DIMENSIONS, vectors: input.texts.map(fakeVector) };
  }
}

/** The provider for this server's AI_MODE. */
export function embeddingProvider(env: Env, redis: Redis): EmbeddingProvider {
  return env.AI_MODE === "fake" ? new FakeEmbeddingProvider(redis, env.OPENAI_EMBEDDING_MODEL) : new OpenAIEmbeddingProvider(env);
}

/** The model name the provider for this server stores with each vector (a change of model means embedding again). */
export function embeddingModel(env: Env): string {
  return env.AI_MODE === "fake" ? `fake-${env.OPENAI_EMBEDDING_MODEL}` : env.OPENAI_EMBEDDING_MODEL;
}
