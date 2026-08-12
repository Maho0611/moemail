import { afterEach, describe, expect, test } from "bun:test"
import dnsWorker from "./dns-worker"

const originalFetch = globalThis.fetch

function cloudflareResponse(result: unknown, status = 200) {
  return new Response(JSON.stringify({ success: status < 400, errors: [], result }), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function workerRequest(path: string, body: unknown) {
  return new Request(`https://dns-worker.test${path}`, {
    method: "POST",
    headers: {
      Authorization: "Bearer worker-secret",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  })
}

const env = {
  CLOUDFLARE_API_TOKEN: "cf-token",
  DNS_WORKER_SECRET: "worker-secret",
  EMAIL_WORKER_NAME: "email-receiver",
}

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe("DNS worker", () => {
  test("batch-creates receive-only MX records and caches zone routing setup", async () => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = []
    let mxBatch = 0
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
      calls.push({ path: url.pathname, body })

      if (url.pathname.endsWith("/dns_records/batch")) {
        mxBatch += 1
        const posts = body.posts as Array<Record<string, unknown>>
        return cloudflareResponse({
          posts: posts.map((record, index) => ({ ...record, id: `mx-${mxBatch}-${index}` })),
        })
      }
      if (url.pathname.endsWith("/email/routing/enable")) {
        return cloudflareResponse({})
      }
      if (url.pathname.endsWith("/email/routing/rules/catch_all")) {
        return cloudflareResponse({})
      }
      throw new Error(`Unexpected Cloudflare request: ${url.pathname}`)
    }) as typeof fetch

    const first = await dnsWorker.fetch(workerRequest("/provision", {
      zoneId: "batch-zone",
      subdomain: "one",
      rootDomain: "example.com",
    }), env)
    const second = await dnsWorker.fetch(workerRequest("/provision", {
      zoneId: "batch-zone",
      subdomain: "two",
      rootDomain: "example.com",
    }), env)

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(await first.json()).toMatchObject({
      success: true,
      mxRecordIds: ["mx-1-0", "mx-1-1", "mx-1-2"],
      txtRecordId: null,
    })

    const batches = calls.filter((call) => call.path.endsWith("/dns_records/batch"))
    expect(batches).toHaveLength(2)
    for (const batch of batches) {
      const posts = batch.body.posts as Array<Record<string, unknown>>
      expect(posts).toHaveLength(3)
      expect(posts.every((record) => record.type === "MX")).toBe(true)
    }
    expect(calls.filter((call) => call.path.endsWith("/email/routing/enable"))).toHaveLength(1)
    expect(calls.filter((call) => call.path.endsWith("/email/routing/rules/catch_all"))).toHaveLength(1)
  })

  test("batch-deletes all stored DNS record ids", async () => {
    let deleteBody: Record<string, unknown> | undefined
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (!url.pathname.endsWith("/dns_records/batch")) {
        throw new Error(`Unexpected Cloudflare request: ${url.pathname}`)
      }
      deleteBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return cloudflareResponse({ deletes: [] })
    }) as typeof fetch

    const response = await dnsWorker.fetch(workerRequest("/deprovision", {
      zoneId: "delete-zone",
      recordIds: ["mx-1", "mx-2", "mx-3", "mx-3"],
      domain: "old.example.com",
    }), env)

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ success: true })
    expect(deleteBody).toEqual({
      deletes: [{ id: "mx-1" }, { id: "mx-2" }, { id: "mx-3" }],
    })
  })
})
