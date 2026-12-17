/**
 * Small key/value store for short-lived OAuth state (registered MCP clients,
 * pending authorizations, issued auth codes, revoked tokens).
 *
 * On serverless platforms such as Vercel each request may hit a fresh
 * instance, so this state must live in shared storage (Redis) rather than
 * in process memory. Falls back to memory for local development.
 */
export interface IStateStore {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
}

export class MemoryStateStore implements IStateStore {
  private data = new Map<string, { value: unknown; expiresAt?: number }>();

  async get<T>(key: string): Promise<T | null> {
    const entry = this.data.get(key);
    if (!entry) return null;
    if (entry.expiresAt && entry.expiresAt < Date.now()) {
      this.data.delete(key);
      return null;
    }
    return entry.value as T;
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    this.data.set(key, {
      value,
      expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : undefined
    });
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
}

export class UpstashStateStore implements IStateStore {
  private redis: import("@upstash/redis").Redis | null = null;

  constructor(private prefix = "fortnox_mcp_state:") {}

  private async getRedis() {
    if (!this.redis) {
      const { Redis } = await import("@upstash/redis");
      const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
      const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
      if (!url || !token) {
        throw new Error("Missing Redis configuration for OAuth state store");
      }
      this.redis = new Redis({ url, token });
    }
    return this.redis;
  }

  async get<T>(key: string): Promise<T | null> {
    const redis = await this.getRedis();
    return (await redis.get<T>(this.prefix + key)) ?? null;
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const redis = await this.getRedis();
    if (ttlSeconds) {
      await redis.set(this.prefix + key, value, { ex: ttlSeconds });
    } else {
      await redis.set(this.prefix + key, value);
    }
  }

  async delete(key: string): Promise<void> {
    const redis = await this.getRedis();
    await redis.del(this.prefix + key);
  }
}

/**
 * Pick a state store based on the same environment detection as token storage.
 */
let sharedMemoryStore: MemoryStateStore | null = null;
function memoryStore(): MemoryStateStore {
  return (sharedMemoryStore ||= new MemoryStateStore());
}

export function getStateStoreFromEnv(): IStateStore {
  const type = process.env.TOKEN_STORAGE;
  if (type === "memory") return memoryStore();
  if (
    type === "vercel-kv" ||
    type === "upstash-redis" ||
    process.env.UPSTASH_REDIS_REST_URL ||
    process.env.KV_REST_API_URL
  ) {
    return new UpstashStateStore();
  }
  console.error("[StateStore] Warning: Using in-memory OAuth state. Logins will fail on serverless platforms.");
  return memoryStore();
}
