/**
 * Minimal in-memory stand-in for the subset of the Upstash client the story
 * backend uses, so the shared cache, locks, circuit breaker and usage
 * metering are tested against real command semantics (NX, EX, INCR, hashes)
 * without a network. TTLs are honoured against `Date.now()`.
 */
export class FakeRedis {
  private data = new Map<string, { value: unknown; expiresAt: number | null }>();
  commands: string[] = [];

  private live(key: string) {
    const e = this.data.get(key);
    if (!e) return undefined;
    if (e.expiresAt !== null && Date.now() >= e.expiresAt) {
      this.data.delete(key);
      return undefined;
    }
    return e;
  }

  async get<T>(key: string): Promise<T | null> {
    this.commands.push(`get ${key}`);
    return (this.live(key)?.value as T) ?? null;
  }

  async set(key: string, value: unknown, opts?: { ex?: number; nx?: boolean }): Promise<"OK" | null> {
    this.commands.push(`set ${key}`);
    if (opts?.nx && this.live(key)) return null;
    this.data.set(key, { value, expiresAt: opts?.ex ? Date.now() + opts.ex * 1000 : null });
    return "OK";
  }

  async del(key: string): Promise<number> {
    this.commands.push(`del ${key}`);
    return this.data.delete(key) ? 1 : 0;
  }

  async exists(key: string): Promise<number> {
    return this.live(key) ? 1 : 0;
  }

  async incr(key: string): Promise<number> {
    const next = Number(this.live(key)?.value ?? 0) + 1;
    const prev = this.live(key);
    this.data.set(key, { value: next, expiresAt: prev?.expiresAt ?? null });
    return next;
  }

  async ttl(key: string): Promise<number> {
    const e = this.live(key);
    if (!e) return -2;
    return e.expiresAt === null ? -1 : Math.max(1, Math.ceil((e.expiresAt - Date.now()) / 1000));
  }

  async expire(key: string, seconds: number): Promise<number> {
    const e = this.live(key);
    if (!e) return 0;
    e.expiresAt = Date.now() + seconds * 1000;
    return 1;
  }

  private hash(key: string): Record<string, unknown> {
    const e = this.live(key);
    if (e) return e.value as Record<string, unknown>;
    const h: Record<string, unknown> = {};
    this.data.set(key, { value: h, expiresAt: null });
    return h;
  }

  async lpush(key: string, ...values: string[]): Promise<number> {
    const e = this.live(key);
    const list = (e?.value as string[] | undefined) ?? [];
    this.data.set(key, { value: [...values.reverse(), ...list], expiresAt: e?.expiresAt ?? null });
    return list.length + values.length;
  }

  async ltrim(key: string, start: number, stop: number): Promise<"OK"> {
    const e = this.live(key);
    if (e) e.value = (e.value as string[]).slice(start, stop + 1);
    return "OK";
  }

  async lrange<T>(key: string, start: number, stop: number): Promise<T[]> {
    return ((this.live(key)?.value as T[] | undefined) ?? []).slice(start, stop + 1);
  }

  async hset(key: string, fields: Record<string, unknown>): Promise<number> {
    const h = this.hash(key);
    let added = 0;
    for (const [f, v] of Object.entries(fields)) {
      if (!(f in h)) added += 1;
      h[f] = v;
    }
    return added;
  }

  /** Like Upstash: only fields that exist come back, and nothing at all yields null. */
  async hmget<T>(key: string, ...fields: string[]): Promise<T | null> {
    const e = this.live(key);
    if (!e) return null;
    const h = e.value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const f of fields) if (f in h) out[f] = h[f];
    return Object.keys(out).length ? (out as T) : null;
  }

  async hincrby(key: string, field: string, by: number): Promise<number> {
    const h = this.hash(key);
    h[field] = Number(h[field] ?? 0) + by;
    return h[field] as number;
  }

  async hincrbyfloat(key: string, field: string, by: number): Promise<number> {
    const h = this.hash(key);
    h[field] = Number(h[field] ?? 0) + by;
    return h[field] as number;
  }

  async hsetnx(key: string, field: string, value: unknown): Promise<number> {
    const h = this.hash(key);
    if (field in h) return 0;
    h[field] = value;
    return 1;
  }

  async hgetall<T>(key: string): Promise<T | null> {
    const e = this.live(key);
    return e ? ({ ...(e.value as object) } as T) : null;
  }

  pipeline() {
    const ops: (() => Promise<unknown>)[] = [];
    const p = {
      hincrby: (k: string, f: string, by: number) => (ops.push(() => this.hincrby(k, f, by)), p),
      hincrbyfloat: (k: string, f: string, by: number) => (ops.push(() => this.hincrbyfloat(k, f, by)), p),
      exec: async <T>() => (await Promise.all(ops.map((op) => op()))) as T,
    };
    return p;
  }

  /** Test helper: reads a hash field directly. */
  field(key: string, field: string): unknown {
    return (this.live(key)?.value as Record<string, unknown> | undefined)?.[field];
  }

  keys(): string[] {
    return [...this.data.keys()];
  }
}
