import { afterEach, describe, expect, test } from "bun:test"
import cleanupWorker, {
  CLEANUP_CONFIG,
  getCleanupRetryDelayMs,
  mapWithConcurrencySettled,
} from "./cleanup"

type Operation = "all" | "first" | "run"

interface StatementCall {
  query: string
  bindings: unknown[]
  operation: Operation
}

type StatementHandler = (call: StatementCall) => unknown | Promise<unknown>

function normalizeSql(query: string): string {
  return query.replace(/\s+/g, " ").trim()
}

class FakePreparedStatement {
  private bindings: unknown[] = []

  constructor(
    private readonly database: FakeD1Database,
    private readonly query: string
  ) {}

  bind(...values: unknown[]) {
    this.bindings = values
    return this
  }

  async all<T>() {
    return await this.database.execute<T>(this.query, this.bindings, "all")
  }

  async first<T>() {
    return await this.database.execute<T>(this.query, this.bindings, "first")
  }

  async run<T>() {
    return await this.database.execute<T>(this.query, this.bindings, "run")
  }
}

class FakeD1Database {
  readonly calls: StatementCall[] = []

  constructor(private readonly handler: StatementHandler) {}

  prepare(query: string) {
    return new FakePreparedStatement(this, query)
  }

  async execute<T>(query: string, bindings: unknown[], operation: Operation): Promise<T> {
    const call = { query: normalizeSql(query), bindings, operation }
    this.calls.push(call)
    return await this.handler(call) as T
  }
}

function scheduledEvent(): ScheduledEvent {
  return {
    scheduledTime: Date.now(),
    cron: "* * * * *",
    noRetry() {},
  } as ScheduledEvent
}

function workerEnv(
  database: FakeD1Database,
  siteConfig: {
    get: (key: string) => Promise<string | null>
    put: (key: string, value: string) => Promise<unknown>
  } = {
    get: async () => null,
    put: async () => undefined,
  }
) {
  return {
    DB: database,
    SITE_CONFIG: siteConfig,
    DNS_WORKER_URL: "https://dns-worker.test",
    DNS_WORKER_SECRET: "worker-secret",
  } as unknown as Parameters<typeof cleanupWorker.scheduled>[1]
}

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe("Cleanup worker scheduling", () => {
  test("uses bounded retry delays", () => {
    expect(getCleanupRetryDelayMs(1)).toBe(60_000)
    expect(getCleanupRetryDelayMs(2)).toBe(5 * 60_000)
    expect(getCleanupRetryDelayMs(3)).toBe(15 * 60_000)
    expect(getCleanupRetryDelayMs(4)).toBe(60 * 60_000)
    expect(getCleanupRetryDelayMs(5)).toBe(6 * 60 * 60_000)
    expect(getCleanupRetryDelayMs(100)).toBe(6 * 60 * 60_000)
  })

  test("limits concurrent work and isolates rejected tasks", async () => {
    let running = 0
    let maximumRunning = 0
    const settled = await mapWithConcurrencySettled(
      Array.from({ length: 12 }, (_, index) => index),
      CLEANUP_CONFIG.DOMAIN_CONCURRENCY,
      async (index) => {
        running += 1
        maximumRunning = Math.max(maximumRunning, running)
        try {
          await new Promise((resolve) => setTimeout(resolve, 2))
          if (index === 7) throw new Error("isolated failure")
          return index
        } finally {
          running -= 1
        }
      }
    )

    expect(maximumRunning).toBe(CLEANUP_CONFIG.DOMAIN_CONCURRENCY)
    expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(11)
    expect(settled.filter((result) => result.status === "rejected")).toHaveLength(1)
  })

  test("still loads domain queues when expired email cleanup fails", async () => {
    const database = new FakeD1Database((call) => {
      if (call.operation === "run" && call.query.includes("DELETE FROM email") && call.query.includes("LIMIT ?")) {
        throw new Error("expired delete failed")
      }
      if (call.operation === "all" && call.query.includes("FROM domain")) {
        return { results: [], success: true, meta: {} }
      }
      throw new Error(`Unexpected statement: ${call.operation} ${call.query}`)
    })

    await expect(cleanupWorker.scheduled(scheduledEvent(), workerEnv(database)))
      .rejects.toThrow("expired delete failed")

    const domainQueries = database.calls.filter((call) =>
      call.operation === "all" && call.query.includes("FROM domain")
    )
    expect(domainQueries).toHaveLength(2)
    expect(domainQueries.some((call) => call.query.includes("status IN ('provisioning', 'active')"))).toBe(true)
    expect(domainQueries.some((call) => call.query.includes("status = 'cleanup_failed'"))).toBe(true)
  })

  test("moves a DNS failure to exponential backoff without failing the batch", async () => {
    const domain = {
      id: "domain-1",
      name: "one.example.com",
      status: "active",
      zoneId: "zone-1",
      mxRecordIds: JSON.stringify(["mx-1", "mx-2", "mx-3"]),
      txtRecordId: null,
      cleanupAfter: Date.now() - 60_000,
      cleanupAttempts: 0,
      cleanupNextAttemptAt: null,
      cleanupStartedAt: null,
    }
    let scheduledNow = 0
    let failedUpdateBindings: unknown[] | null = null
    const database = new FakeD1Database((call) => {
      if (call.operation === "run" && call.query.includes("DELETE FROM email") && call.query.includes("LIMIT ?")) {
        scheduledNow = Number(call.bindings[0])
        return { success: true, meta: { changes: 0 } }
      }
      if (call.operation === "all" && call.query.includes("status IN ('provisioning', 'active')")) {
        return { results: [domain], success: true, meta: {} }
      }
      if (call.operation === "all" && call.query.includes("status = 'cleanup_failed'")) {
        return { results: [], success: true, meta: {} }
      }
      if (call.operation === "run" && call.query.includes("SET status = 'cleanup_pending'")) {
        return { success: true, meta: { changes: 1 } }
      }
      if (call.operation === "first" && call.query.includes("COUNT(*) AS count")) {
        return { count: 0, latestExpiresAt: null }
      }
      if (call.operation === "run" && call.query.includes("SET status = 'cleanup_failed'")) {
        failedUpdateBindings = call.bindings
        return { success: true, meta: { changes: 1 } }
      }
      throw new Error(`Unexpected statement: ${call.operation} ${call.query}`)
    })
    globalThis.fetch = (async () => new Response(JSON.stringify({
      success: false,
      error: "rate limited",
    }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch

    await expect(cleanupWorker.scheduled(scheduledEvent(), workerEnv(database))).resolves.toBeUndefined()
    expect(failedUpdateBindings).not.toBeNull()
    const failureBindings = failedUpdateBindings as unknown as unknown[]
    expect(failureBindings[0]).toBe(1)
    expect(failureBindings[1]).toBe(scheduledNow + 60_000)
    expect(failureBindings[2]).toBe("rate limited")
    expect(failureBindings[3]).toBe(domain.id)
  })

  test("deletes DNS, expired email, and the claimed domain on success", async () => {
    const domain = {
      id: "domain-success",
      name: "success.example.com",
      status: "active",
      zoneId: "zone-success",
      mxRecordIds: JSON.stringify(["mx-1", "mx-2", "mx-3"]),
      txtRecordId: null,
      cleanupAfter: Date.now() - 60_000,
      cleanupAttempts: 0,
      cleanupNextAttemptAt: null,
      cleanupStartedAt: null,
    }
    const database = new FakeD1Database((call) => {
      if (call.operation === "run" && call.query.includes("DELETE FROM email") && call.query.includes("LIMIT ?")) {
        return { success: true, meta: { changes: 0 } }
      }
      if (call.operation === "all" && call.query.includes("status IN ('provisioning', 'active')")) {
        return { results: [domain], success: true, meta: {} }
      }
      if (call.operation === "all" && call.query.includes("status = 'cleanup_failed'")) {
        return { results: [], success: true, meta: {} }
      }
      if (call.operation === "run" && call.query.includes("SET status = 'cleanup_pending'")) {
        return { success: true, meta: { changes: 1 } }
      }
      if (call.operation === "first" && call.query.includes("COUNT(*) AS count")) {
        return { count: 0, latestExpiresAt: null }
      }
      if (call.operation === "run" && call.query.includes("SET mx_record_ids = NULL")) {
        return { success: true, meta: { changes: 1 } }
      }
      if (call.operation === "run" && call.query.includes("DELETE FROM email") && !call.query.includes("LIMIT ?")) {
        return { success: true, meta: { changes: 2 } }
      }
      if (call.operation === "run" && call.query.includes("DELETE FROM domain")) {
        return { success: true, meta: { changes: 1 } }
      }
      throw new Error(`Unexpected statement: ${call.operation} ${call.query}`)
    })
    let dnsBody: Record<string, unknown> | null = null
    globalThis.fetch = (async (_input, init) => {
      dnsBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response(JSON.stringify({ success: true, results: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }) as typeof fetch

    await expect(cleanupWorker.scheduled(scheduledEvent(), workerEnv(database))).resolves.toBeUndefined()
    expect(dnsBody as unknown).toEqual({
      zoneId: domain.zoneId,
      recordIds: ["mx-1", "mx-2", "mx-3"],
      domain: domain.name,
    })
    expect(database.calls.some((call) =>
      call.operation === "run" && call.query.includes("DELETE FROM domain")
    )).toBe(true)
    expect(database.calls.some((call) =>
      call.operation === "run" && call.query.includes("DELETE FROM email") && !call.query.includes("LIMIT ?")
    )).toBe(true)
  })

  test("keeps the domain retryable when removing it from KV fails", async () => {
    const domain = {
      id: "domain-kv-failure",
      name: "kv-failure.example.com",
      status: "active",
      zoneId: "zone-kv-failure",
      mxRecordIds: JSON.stringify(["mx-1"]),
      txtRecordId: null,
      cleanupAfter: Date.now() - 60_000,
      cleanupAttempts: 0,
      cleanupNextAttemptAt: null,
      cleanupStartedAt: null,
    }
    let domainDeleted = false
    let failurePersisted = false
    const database = new FakeD1Database((call) => {
      if (call.operation === "run" && call.query.includes("DELETE FROM email") && call.query.includes("LIMIT ?")) {
        return { success: true, meta: { changes: 0 } }
      }
      if (call.operation === "all" && call.query.includes("status IN ('provisioning', 'active')")) {
        return { results: [domain], success: true, meta: {} }
      }
      if (call.operation === "all" && call.query.includes("status = 'cleanup_failed'")) {
        return { results: [], success: true, meta: {} }
      }
      if (call.operation === "run" && call.query.includes("SET status = 'cleanup_pending'")) {
        return { success: true, meta: { changes: 1 } }
      }
      if (call.operation === "first" && call.query.includes("COUNT(*) AS count")) {
        return { count: 0, latestExpiresAt: null }
      }
      if (call.operation === "run" && call.query.includes("SET mx_record_ids = NULL")) {
        return { success: true, meta: { changes: 1 } }
      }
      if (call.operation === "run" && call.query.includes("DELETE FROM email") && !call.query.includes("LIMIT ?")) {
        return { success: true, meta: { changes: 0 } }
      }
      if (call.operation === "run" && call.query.includes("DELETE FROM domain")) {
        domainDeleted = true
        return { success: true, meta: { changes: 1 } }
      }
      if (call.operation === "run" && call.query.includes("SET status = 'cleanup_failed'")) {
        failurePersisted = true
        return { success: true, meta: { changes: 1 } }
      }
      throw new Error(`Unexpected statement: ${call.operation} ${call.query}`)
    })
    globalThis.fetch = (async () => Response.json({ success: true, results: [] })) as typeof fetch

    await expect(cleanupWorker.scheduled(scheduledEvent(), workerEnv(database, {
      get: async () => `${domain.name},manual.example.com`,
      put: async () => {
        throw new Error("KV unavailable")
      },
    }))).resolves.toBeUndefined()

    expect(domainDeleted).toBe(false)
    expect(failurePersisted).toBe(true)
  })

  test("serializes KV removals so concurrent domain cleanup cannot restore stale entries", async () => {
    const domains = ["one.example.com", "two.example.com"].map((name, index) => ({
      id: `domain-${index + 1}`,
      name,
      status: "active",
      zoneId: "zone-1",
      mxRecordIds: JSON.stringify([`mx-${index + 1}`]),
      txtRecordId: null,
      cleanupAfter: Date.now() - 60_000,
      cleanupAttempts: 0,
      cleanupNextAttemptAt: null,
      cleanupStartedAt: null,
    }))
    const database = new FakeD1Database((call) => {
      if (call.operation === "run" && call.query.includes("DELETE FROM email") && call.query.includes("LIMIT ?")) {
        return { success: true, meta: { changes: 0 } }
      }
      if (call.operation === "all" && call.query.includes("status IN ('provisioning', 'active')")) {
        return { results: domains, success: true, meta: {} }
      }
      if (call.operation === "all" && call.query.includes("status = 'cleanup_failed'")) {
        return { results: [], success: true, meta: {} }
      }
      if (call.operation === "run" && call.query.includes("SET status = 'cleanup_pending'")) {
        return { success: true, meta: { changes: 1 } }
      }
      if (call.operation === "first" && call.query.includes("COUNT(*) AS count")) {
        return { count: 0, latestExpiresAt: null }
      }
      if (call.operation === "run" && call.query.includes("SET mx_record_ids = NULL")) {
        return { success: true, meta: { changes: 1 } }
      }
      if (call.operation === "run" && call.query.includes("DELETE FROM email") && !call.query.includes("LIMIT ?")) {
        return { success: true, meta: { changes: 0 } }
      }
      if (call.operation === "run" && call.query.includes("DELETE FROM domain")) {
        return { success: true, meta: { changes: 1 } }
      }
      throw new Error(`Unexpected statement: ${call.operation} ${call.query}`)
    })
    globalThis.fetch = (async () => Response.json({ success: true, results: [] })) as typeof fetch
    let domainList = `${domains.map((domain) => domain.name).join(",")},manual.example.com`
    let activeKvMutations = 0
    let maximumKvMutations = 0

    await expect(cleanupWorker.scheduled(scheduledEvent(), workerEnv(database, {
      get: async () => {
        activeKvMutations += 1
        maximumKvMutations = Math.max(maximumKvMutations, activeKvMutations)
        await new Promise((resolve) => setTimeout(resolve, 2))
        return domainList
      },
      put: async (_key, value) => {
        domainList = value
        activeKvMutations -= 1
      },
    }))).resolves.toBeUndefined()

    expect(maximumKvMutations).toBe(1)
    expect(domainList).toBe("manual.example.com")
  })

  test("reclaims a stale claim but restores domains that still have active email", async () => {
    const now = Date.now()
    const domain = {
      id: "domain-stale",
      name: "stale.example.com",
      status: "cleanup_pending",
      zoneId: "zone-1",
      mxRecordIds: JSON.stringify(["mx-1"]),
      txtRecordId: null,
      cleanupAfter: now - 60_000,
      cleanupAttempts: 2,
      cleanupNextAttemptAt: null,
      cleanupStartedAt: now - CLEANUP_CONFIG.PENDING_STALE_MS - 1,
    }
    let activeUpdateBindings: unknown[] | null = null
    let fetched = false
    const latestExpiresAt = now + 30 * 60_000
    const database = new FakeD1Database((call) => {
      if (call.operation === "run" && call.query.includes("DELETE FROM email") && call.query.includes("LIMIT ?")) {
        return { success: true, meta: { changes: 0 } }
      }
      if (call.operation === "all" && call.query.includes("status IN ('provisioning', 'active')")) {
        return { results: [], success: true, meta: {} }
      }
      if (call.operation === "all" && call.query.includes("status = 'cleanup_failed'")) {
        return { results: [domain], success: true, meta: {} }
      }
      if (call.operation === "run" && call.query.includes("SET cleanup_started_at = ?")) {
        return { success: true, meta: { changes: 1 } }
      }
      if (call.operation === "first" && call.query.includes("COUNT(*) AS count")) {
        return { count: 1, latestExpiresAt }
      }
      if (call.operation === "run" && call.query.includes("SET status = 'active'")) {
        activeUpdateBindings = call.bindings
        return { success: true, meta: { changes: 1 } }
      }
      throw new Error(`Unexpected statement: ${call.operation} ${call.query}`)
    })
    globalThis.fetch = (async () => {
      fetched = true
      throw new Error("DNS should not be called")
    }) as typeof fetch

    await expect(cleanupWorker.scheduled(scheduledEvent(), workerEnv(database))).resolves.toBeUndefined()
    expect(fetched).toBe(false)
    const activeBindings = activeUpdateBindings as unknown as unknown[]
    expect(activeBindings[0]).toBe(latestExpiresAt + 5 * 60_000)
    expect(activeBindings[1]).toBe(domain.id)
  })
})
