// Paced, caching JSON client for the fork's own metadata providers (Discogs,
// Spotify, AcoustID, Last.fm, Cover Art Archive, iTunes, LRCLIB). One client
// per service: requests are spaced by `minIntervalMs`, identical GETs share one
// in-flight request and a TTL cache, and a 429/503 is retried once after the
// server's Retry-After (capped). MusicBrainz and Deezer keep going through
// Aurral's own clients (AGENTS.md rule 5).
//
// `fetchFn` is injectable so tests never touch the network.

import { APP_NAME, APP_VERSION } from "../../config/constants.ts";

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export type PacedClientOptions = {
  name: string;
  minIntervalMs: number;
  ttlMs?: number;
  maxEntries?: number;
  timeoutMs?: number;
  fetchFn?: FetchFn;
};

export class ProviderHttpError extends Error {
  readonly status: number;
  constructor(service: string, status: number, url: string) {
    super(`${service} returned HTTP ${status} for ${new URL(url).pathname}`);
    this.name = "ProviderHttpError";
    this.status = status;
  }
}

export const USER_AGENT = `${APP_NAME}/${APP_VERSION} (https://github.com/lklynet/aurral; fork)`;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

export type RequestOptions = {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** Cache key; defaults to the URL for GET, none for POST. */
  cacheKey?: string | null;
  /** Statuses that return null instead of throwing (e.g. 404). */
  emptyOn?: number[];
  /** Extra statuses whose body is still wanted (e.g. an API error payload). */
  okStatus?: (status: number) => boolean;
};

const RETRY_STATUSES = new Set([429, 503]);

function retryDelayMs(header: string | null) {
  const seconds = Number(header);
  return Math.min(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1000, 30_000);
}

function cacheKeyFor(url: string, request: RequestOptions) {
  if (request.cacheKey !== undefined) return request.cacheKey;
  return (request.method ?? "GET") === "GET" ? url : null;
}

export function createPacedClient(options: PacedClientOptions) {
  const ttlMs = options.ttlMs ?? 6 * 3600_000;
  const maxEntries = options.maxEntries ?? 500;
  const cache = new Map<string, { at: number; value: unknown }>();
  const inflight = new Map<string, Promise<unknown>>();
  let nextSlot = 0;

  async function turn(signal?: AbortSignal) {
    const now = Date.now();
    const wait = Math.max(0, nextSlot - now);
    nextSlot = Math.max(now, nextSlot) + options.minIntervalMs;
    if (wait > 0) await sleep(wait, signal);
  }

  const fetchFn = options.fetchFn ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 15_000;

  function requestSignal(signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  async function send(url: string, request: RequestOptions, attempt = 0): Promise<unknown> {
    await turn(request.signal);
    const response = await fetchFn(url, {
      method: request.method ?? "GET",
      headers: { "User-Agent": USER_AGENT, Accept: "application/json", ...request.headers },
      body: request.body,
      signal: requestSignal(request.signal),
    });
    if (RETRY_STATUSES.has(response.status) && attempt === 0) {
      await sleep(retryDelayMs(response.headers.get("retry-after")), request.signal);
      return send(url, request, 1);
    }
    if (request.emptyOn?.includes(response.status)) return null;
    if (!response.ok && !request.okStatus?.(response.status)) {
      throw new ProviderHttpError(options.name, response.status, url);
    }
    return response.json();
  }

  return {
    name: options.name,
    async json(url: string, request: RequestOptions = {}): Promise<unknown> {
      const key = cacheKeyFor(url, request);
      if (key) {
        const hit = cache.get(key);
        if (hit && Date.now() - hit.at < ttlMs) return hit.value;
        const pending = inflight.get(key);
        if (pending) return pending;
      }
      const promise = send(url, request).then((value) => {
        if (key) {
          cache.set(key, { at: Date.now(), value });
          if (cache.size > maxEntries) cache.delete(cache.keys().next().value ?? "");
        }
        return value;
      });
      if (!key) return promise;
      inflight.set(key, promise);
      try {
        return await promise;
      } finally {
        inflight.delete(key);
      }
    },
    clear() {
      cache.clear();
    },
  };
}

export type PacedClient = ReturnType<typeof createPacedClient>;

// --- tiny readers for untyped JSON ------------------------------------------

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const field = (value: unknown, key: string): unknown =>
  isRecord(value) ? value[key] : undefined;

export function textOf(value: unknown): string | null {
  if (typeof value === "number") return String(value);
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function numberOf(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Lower-cased, punctuation-free form for loose name comparison. */
export const looseName = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
