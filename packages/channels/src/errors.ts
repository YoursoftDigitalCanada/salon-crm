/** A provider fetch: the global one in the app, a fake in tests (no network in tests). */
export type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

/**
 * A send that failed. `retryable` says whether trying again later can help (the provider is down, rate-limited, or
 * didn't answer) or not (a wrong number, a blocked bot, bad credentials): the notification log retries only the first.
 */
export class ChannelError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ChannelError";
  }
}

/** The answer of one send: the provider's id for the message, and its first status. */
export interface SendResult {
  providerId: string;
  status: "queued" | "sent";
}

/** Calls a provider; a network failure or a 5xx/429 is retryable, any other 4xx is not. */
export async function call(fetchImpl: Fetch, provider: string, url: string, init: Parameters<Fetch>[1]): Promise<{ status: number; json: unknown }> {
  let res: Awaited<ReturnType<Fetch>>;
  try {
    res = await fetchImpl(url, init);
  } catch (err) {
    throw new ChannelError(`${provider} could not be reached: ${(err as Error).message}`, true);
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

export const retryableStatus = (status: number) => status >= 500 || status === 429;
