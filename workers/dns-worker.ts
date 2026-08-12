/**
 * DNS Worker - 独立的 Cloudflare Worker，负责调用 Cloudflare DNS API
 *
 * 解决了 Pages Functions 无法调用 api.cloudflare.com 的限制。
 * Pages Function 通过 HTTP 调用此 Worker 来执行 DNS 操作。
 *
 * 认证：请求必须携带 Authorization: Bearer <DNS_WORKER_SECRET> 头
 */

import { describeError } from "./logging"

interface Env {
  CLOUDFLARE_API_TOKEN: string
  DNS_WORKER_SECRET: string
  EMAIL_WORKER_NAME: string
}

const CF_API_BASE = "https://api.cloudflare.com/client/v4"
const CF_API_TIMEOUT_MS = 8_000
const CF_API_RETRY_DELAYS_MS = [250]
const ZONE_SETUP_CACHE_TTL_MS = 10 * 60 * 1000

const CF_EMAIL_MX_SERVERS = [
  { content: "route1.mx.cloudflare.net", priority: 86 },
  { content: "route2.mx.cloudflare.net", priority: 4 },
  { content: "route3.mx.cloudflare.net", priority: 24 },
]

const CF_EMAIL_SPF_RECORD = "v=spf1 include:_spf.mx.cloudflare.net ~all"
const CF_EMAIL_MX_RECORD_CONTENTS = new Set(CF_EMAIL_MX_SERVERS.map((mx) => mx.content))
const MAX_DNS_LABEL_LENGTH = 63
const MAX_DOMAIN_LENGTH = 253
const MAX_SUBDOMAIN_PREFIX_LEVELS = 5
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
const NOT_FOUND_PATTERN = /not\s+found|could\s+not\s+find|does\s+not\s+exist/i

interface CloudflareApiResponse<T = unknown> {
  success: boolean
  errors: Array<{ code: number; message: string }>
  result: T
}

class CloudflareApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = "CloudflareApiError"
  }
}

interface DnsDeleteResult {
  id: string
  success: boolean
  error?: string
}

interface DnsRecord {
  id: string
  type: string
  name: string
  content: string
}

interface DnsBatchResult {
  deletes?: DnsRecord[]
  posts?: DnsRecord[]
}

interface EmailRoutingSetupResult {
  emailRoutingEnabled: boolean
  catchAllSet: boolean
  enableError?: string
  catchAllError?: string
}

const zoneSetupCache = new Map<string, {
  expiresAt: number
  promise: Promise<EmailRoutingSetupResult>
}>()

type SubdomainValidationResult =
  | { success: true; value: string; fullDomain: string }
  | { success: false; error: string }

function getRequestLogContext(request: Request) {
  const url = new URL(request.url)

  return {
    method: request.method,
    path: url.pathname,
    cfRay: request.headers.get("cf-ray"),
    callerWorker: request.headers.get("cf-worker"),
  }
}

function normalizeDomainName(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "")
}

function validateSubdomainPrefix(value: unknown, rootDomain: string): SubdomainValidationResult {
  if (typeof value !== "string") {
    return { success: false, error: "Subdomain prefix must be a string" }
  }

  const normalized = value.trim().toLowerCase()
  if (!normalized) {
    return { success: false, error: "Subdomain prefix is required" }
  }

  if (normalized === rootDomain || normalized.endsWith(`.${rootDomain}`)) {
    return {
      success: false,
      error: "Use a relative subdomain prefix only; do not include rootDomain",
    }
  }

  if (normalized.startsWith(".") || normalized.endsWith(".")) {
    return { success: false, error: "Subdomain prefix cannot start or end with a dot" }
  }

  if (normalized.includes("..")) {
    return { success: false, error: "Subdomain prefix cannot contain consecutive dots" }
  }

  const labels = normalized.split(".")
  if (labels.length > MAX_SUBDOMAIN_PREFIX_LEVELS) {
    return {
      success: false,
      error: `Subdomain prefix supports at most ${MAX_SUBDOMAIN_PREFIX_LEVELS} levels`,
    }
  }

  for (const label of labels) {
    if (label.length > MAX_DNS_LABEL_LENGTH || !DNS_LABEL_PATTERN.test(label)) {
      return {
        success: false,
        error: "Each subdomain label must be 1-63 chars, letters, numbers, or hyphens, and cannot start or end with a hyphen",
      }
    }
  }

  const fullDomain = `${normalized}.${rootDomain}`
  if (fullDomain.length > MAX_DOMAIN_LENGTH) {
    return { success: false, error: "Full domain cannot exceed 253 characters" }
  }

  return { success: true, value: normalized, fullDomain }
}

async function cfFetch<T>(
  path: string,
  apiToken: string,
  options: RequestInit = {},
  retryable = false
): Promise<CloudflareApiResponse<T>> {
  const url = `${CF_API_BASE}${path}`
  const maxAttempts = retryable ? CF_API_RETRY_DELAYS_MS.length + 1 : 1
  let lastError: unknown

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const response = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(CF_API_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
          ...options.headers,
        },
      })

      const contentType = response.headers.get("content-type") || ""
      if (!contentType.includes("application/json")) {
        const text = await response.text().catch(() => "(unreadable)")
        throw new CloudflareApiError(
          `CF API non-JSON (${response.status}): ${text.substring(0, 200)}`,
          response.status
        )
      }

      const data = (await response.json()) as CloudflareApiResponse<T>
      if (!data.success) {
        const errorMsg = data.errors?.map((e) => e.message).join(", ") || "Unknown error"
        throw new CloudflareApiError(`CF API error (${response.status}): ${errorMsg}`, response.status)
      }
      return data
    } catch (error) {
      lastError = error
      if (attempt >= maxAttempts - 1) break
      if (error instanceof CloudflareApiError && error.status !== 429 && error.status < 500) break
      await new Promise((resolve) => setTimeout(resolve, CF_API_RETRY_DELAYS_MS[attempt]))
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

// ---- Email Routing Helpers ----

/**
 * 启用 Zone 的 Email Routing（幂等操作）
 * POST /zones/{zone_id}/email/routing/enable
 */
async function enableEmailRouting(
  zoneId: string,
  apiToken: string
): Promise<{ success: boolean; error?: string }> {
  try {
    await cfFetch(
      `/zones/${zoneId}/email/routing/enable`,
      apiToken,
      { method: "POST", body: JSON.stringify({}) },
      true
    )
    return { success: true }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    // "already enabled" is not a real error
    if (msg.includes("already enabled") || msg.includes("Email Routing is already configured")) {
      return { success: true }
    }
    return { success: false, error: msg }
  }
}

/**
 * 设置 Catch-all 规则将所有邮件路由到 Email Worker
 * PUT /zones/{zone_id}/email/routing/rules/catch_all
 */
async function setCatchAllToWorker(
  zoneId: string,
  apiToken: string,
  workerName: string
): Promise<{ success: boolean; error?: string }> {
  try {
    await cfFetch(
      `/zones/${zoneId}/email/routing/rules/catch_all`,
      apiToken,
      {
        method: "PUT",
        body: JSON.stringify({
          enabled: true,
          actions: [
            {
              type: "worker",
              value: [workerName],
            },
          ],
          matchers: [
            {
              type: "all",
            },
          ],
        }),
      },
      true
    )
    return { success: true }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

async function ensureEmailRouting(
  zoneId: string,
  apiToken: string,
  emailWorkerName?: string
): Promise<EmailRoutingSetupResult> {
  const cacheKey = `${zoneId}:${emailWorkerName || ""}`
  const cached = zoneSetupCache.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) {
    return cached.promise
  }

  const promise = (async () => {
    const enableResult = await enableEmailRouting(zoneId, apiToken)
    if (!enableResult.success) {
      return {
        emailRoutingEnabled: false,
        catchAllSet: false,
        enableError: enableResult.error,
      }
    }

    if (!emailWorkerName) {
      return { emailRoutingEnabled: true, catchAllSet: false }
    }

    const catchAllResult = await setCatchAllToWorker(zoneId, apiToken, emailWorkerName)
    return {
      emailRoutingEnabled: true,
      catchAllSet: catchAllResult.success,
      ...(catchAllResult.success ? {} : { catchAllError: catchAllResult.error }),
    }
  })()

  zoneSetupCache.set(cacheKey, {
    expiresAt: Date.now() + ZONE_SETUP_CACHE_TTL_MS,
    promise,
  })

  const result = await promise
  if (!result.emailRoutingEnabled || (emailWorkerName && !result.catchAllSet)) {
    zoneSetupCache.delete(cacheKey)
  }
  return result
}

async function createEmailMxRecords(
  zoneId: string,
  apiToken: string,
  domain: string
): Promise<string[]> {
  const data = await cfFetch<DnsBatchResult>(
    `/zones/${zoneId}/dns_records/batch`,
    apiToken,
    {
      method: "POST",
      body: JSON.stringify({
        posts: CF_EMAIL_MX_SERVERS.map((mx) => ({
          type: "MX",
          name: domain,
          content: mx.content,
          priority: mx.priority,
          ttl: 3600,
        })),
      }),
    }
  )

  const recordIds = (data.result.posts || [])
    .map((record) => record.id)
    .filter(Boolean)
  if (recordIds.length !== CF_EMAIL_MX_SERVERS.length) {
    throw new Error(`CF API returned ${recordIds.length} of ${CF_EMAIL_MX_SERVERS.length} MX records`)
  }
  return recordIds
}

async function deleteDnsRecords(
  zoneId: string,
  apiToken: string,
  recordIds: string[]
): Promise<DnsDeleteResult[]> {
  const uniqueRecordIds = Array.from(new Set(recordIds.filter(Boolean)))
  if (uniqueRecordIds.length === 0) return []

  try {
    await cfFetch<DnsBatchResult>(
      `/zones/${zoneId}/dns_records/batch`,
      apiToken,
      {
        method: "POST",
        body: JSON.stringify({
          deletes: uniqueRecordIds.map((id) => ({ id })),
        }),
      }
    )
    return uniqueRecordIds.map((id) => ({ id, success: true }))
  } catch (batchError) {
    console.warn("DNS batch delete failed, falling back to individual deletes", {
      zoneId,
      recordCount: uniqueRecordIds.length,
      error: describeError(batchError),
    })
  }

  return Promise.all(uniqueRecordIds.map(async (recordId): Promise<DnsDeleteResult> => {
    try {
      await cfFetch(
        `/zones/${zoneId}/dns_records/${recordId}`,
        apiToken,
        { method: "DELETE" }
      )
      return { id: recordId, success: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (NOT_FOUND_PATTERN.test(message)) {
        console.warn("DNS record already absent during delete", {
          zoneId,
          recordId,
          error: message,
        })
        return { id: recordId, success: true }
      }

      console.error("DNS record delete failed", {
        zoneId,
        recordId,
        error: message,
      })

      return {
        id: recordId,
        success: false,
        error: message,
      }
    }
  }))
}

function isProvisionedEmailDnsRecord(record: DnsRecord, domainName: string): boolean {
  if (normalizeDomainName(record.name) !== normalizeDomainName(domainName)) {
    return false
  }

  if (record.type === "MX") {
    return CF_EMAIL_MX_RECORD_CONTENTS.has(record.content)
  }

  return record.type === "TXT" && record.content === CF_EMAIL_SPF_RECORD
}

async function findProvisionedEmailDnsRecordIds(
  zoneId: string,
  apiToken: string,
  domainName: string
): Promise<string[]> {
  const normalizedDomainName = normalizeDomainName(domainName)
  if (!normalizedDomainName) {
    return []
  }

  const data = await cfFetch<DnsRecord[]>(
    `/zones/${zoneId}/dns_records?name=${encodeURIComponent(normalizedDomainName)}&per_page=100`,
    apiToken,
    {},
    true
  )

  return data.result
    .filter((record) => isProvisionedEmailDnsRecord(record, normalizedDomainName))
    .map((record) => record.id)
}

// ---- Handlers ----

async function handleProvision(body: any, apiToken: string, emailWorkerName?: string): Promise<Response> {
  const startedAt = Date.now()
  const { zoneId, subdomain, rootDomain } = body
  if (typeof zoneId !== "string" || !zoneId.trim() || typeof rootDomain !== "string") {
    return Response.json({ error: "Missing zoneId, subdomain, or rootDomain" }, { status: 400 })
  }

  const normalizedZoneId = zoneId.trim()
  const normalizedRootDomain = normalizeDomainName(rootDomain)
  if (!normalizedRootDomain) {
    return Response.json({ error: "Missing zoneId, subdomain, or rootDomain" }, { status: 400 })
  }

  const subdomainValidation = validateSubdomainPrefix(subdomain, normalizedRootDomain)
  if (!subdomainValidation.success) {
    return Response.json({ error: subdomainValidation.error }, { status: 400 })
  }

  const fullDomain = subdomainValidation.fullDomain
  const mxRecordIds: string[] = []
  let txtRecordId: string | null = null
  let emailRoutingEnabled = false
  let catchAllSet = false

  try {
    // The mailbox service is receive-only, so SPF is unnecessary. Provision
    // all three MX records in one Cloudflare transaction while the zone-level
    // routing setup runs alongside it.
    const [createdMxRecordIds, routingSetup] = await Promise.all([
      createEmailMxRecords(normalizedZoneId, apiToken, fullDomain),
      ensureEmailRouting(normalizedZoneId, apiToken, emailWorkerName),
    ])
    mxRecordIds.push(...createdMxRecordIds)
    emailRoutingEnabled = routingSetup.emailRoutingEnabled
    catchAllSet = routingSetup.catchAllSet

    if (!emailRoutingEnabled) {
      console.warn("Email Routing enable warning", {
        domain: fullDomain,
        zoneId: normalizedZoneId,
        error: routingSetup.enableError,
      })
    }

    if (emailWorkerName) {
      if (!catchAllSet) {
        console.warn("Catch-all rule warning", {
          domain: fullDomain,
          zoneId: normalizedZoneId,
          emailWorkerName,
          error: routingSetup.catchAllError,
        })
      }
    } else {
      console.warn("EMAIL_WORKER_NAME not configured, skipping catch-all rule", {
        domain: fullDomain,
        zoneId: normalizedZoneId,
      })
    }

    console.log("DNS provision completed", {
      domain: fullDomain,
      zoneId: normalizedZoneId,
      mxRecordCount: mxRecordIds.length,
      hasTxtRecord: Boolean(txtRecordId),
      emailRoutingEnabled,
      catchAllSet,
      durationMs: Date.now() - startedAt,
    })

    return Response.json({
      success: true,
      domain: fullDomain,
      mxRecordIds,
      txtRecordId,
      emailRoutingEnabled,
      catchAllSet,
      durationMs: Date.now() - startedAt,
    })
  } catch (error) {
    let provisionedRecordIds = [...mxRecordIds, txtRecordId].filter((id): id is string => Boolean(id))
    try {
      const discoveredRecordIds = await findProvisionedEmailDnsRecordIds(
        normalizedZoneId,
        apiToken,
        fullDomain
      )
      provisionedRecordIds = Array.from(new Set([...provisionedRecordIds, ...discoveredRecordIds]))
    } catch (discoveryError) {
      console.warn("Failed to discover DNS records during provision rollback", {
        domain: fullDomain,
        zoneId: normalizedZoneId,
        error: describeError(discoveryError),
      })
    }
    const rollbackResults = await deleteDnsRecords(normalizedZoneId, apiToken, provisionedRecordIds)
    const rolledBack = rollbackResults.every((result) => result.success)

    console.error("DNS provision failed", {
      domain: fullDomain,
      zoneId: normalizedZoneId,
      mxRecordCount: mxRecordIds.length,
      hasTxtRecord: Boolean(txtRecordId),
      emailRoutingEnabled,
      catchAllSet,
      rollbackRecordCount: provisionedRecordIds.length,
      rolledBack,
      rollbackResults,
      durationMs: Date.now() - startedAt,
      error: describeError(error),
    })

    return Response.json({
      success: false,
      domain: fullDomain,
      mxRecordIds,
      txtRecordId,
      emailRoutingEnabled,
      catchAllSet,
      rolledBack,
      rollbackResults,
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    }, { status: 502 })
  }
}

async function handleDeprovision(body: any, apiToken: string): Promise<Response> {
  const { zoneId, recordIds, domain } = body
  if (typeof zoneId !== "string" || !zoneId.trim() || !recordIds || !Array.isArray(recordIds)) {
    return Response.json({ error: "Missing zoneId or recordIds" }, { status: 400 })
  }
  const normalizedZoneId = zoneId.trim()

  console.log("DNS deprovision request received", {
    domain: typeof domain === "string" ? normalizeDomainName(domain) : null,
    zoneId: normalizedZoneId,
    recordCount: recordIds.length,
  })

  const results = await deleteDnsRecords(normalizedZoneId, apiToken, recordIds)
  const directSuccess = recordIds.length > 0 && results.every((r) => r.success)

  if (directSuccess) {
    console.log("DNS deprovision completed", {
      zoneId: normalizedZoneId,
      recordCount: recordIds.length,
      usedDomainFallback: false,
    })
  }

  if (!directSuccess && typeof domain === "string" && domain.trim()) {
    try {
      const fallbackRecordIds = await findProvisionedEmailDnsRecordIds(normalizedZoneId, apiToken, domain)
      const fallbackResults = await deleteDnsRecords(normalizedZoneId, apiToken, fallbackRecordIds)
      // No matching records is also a successful idempotent cleanup.
      const fallbackSuccess = fallbackResults.every((r) => r.success)

      if (fallbackSuccess) {
        console.log("DNS deprovision completed", {
          domain: normalizeDomainName(domain),
          zoneId: normalizedZoneId,
          recordCount: recordIds.length,
          fallbackRecordCount: fallbackRecordIds.length,
          usedDomainFallback: true,
        })
      } else {
        console.error("DNS deprovision fallback completed with failed records", {
          domain: normalizeDomainName(domain),
          zoneId: normalizedZoneId,
          recordCount: recordIds.length,
          fallbackRecordCount: fallbackRecordIds.length,
          failedResults: fallbackResults.filter((result) => !result.success),
        })
      }

      return Response.json({
        success: fallbackSuccess,
        results,
        fallbackRecordIds,
        fallbackResults,
        error: fallbackSuccess ? undefined : "DNS cleanup fallback failed",
      })
    } catch (error) {
      console.error("DNS deprovision fallback failed", {
        domain: normalizeDomainName(domain),
        zoneId: normalizedZoneId,
        recordCount: recordIds.length,
        error: describeError(error),
      })

      return Response.json({
        success: false,
        results,
        error: error instanceof Error ? error.message : String(error),
      }, { status: 502 })
    }
  }

  if (!directSuccess) {
    console.error("DNS deprovision completed with failed records", {
      zoneId: normalizedZoneId,
      recordCount: recordIds.length,
      failedResults: results.filter((result) => !result.success),
      hasDomainFallback: false,
    })
  }

  return Response.json({ success: directSuccess, results })
}

async function handleFindZone(body: any, apiToken: string): Promise<Response> {
  const { domain } = body
  if (typeof domain !== "string") {
    return Response.json({ error: "Missing domain" }, { status: 400 })
  }

  const normalizedDomain = normalizeDomainName(domain)
  if (!normalizedDomain) {
    return Response.json({ error: "Missing domain" }, { status: 400 })
  }

  const parts = normalizedDomain.split(".")
  for (let i = 0; i < parts.length - 1; i++) {
    const candidate = parts.slice(i).join(".")
    try {
      const data = await cfFetch<Array<{ id: string; name: string }>>(
        `/zones?name=${encodeURIComponent(candidate)}&status=active`,
        apiToken
      )
      if (Array.isArray(data.result) && data.result.length > 0) {
        return Response.json({ zoneId: data.result[0].id, zoneName: data.result[0].name })
      }
    } catch {
      // Try next level
    }
  }

  return Response.json({ error: `Zone not found for ${normalizedDomain}` }, { status: 404 })
}

// ---- Main Worker ----

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const requestContext = getRequestLogContext(request)

    // CORS
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
        },
      })
    }

    // Auth check
    const authHeader = request.headers.get("Authorization")
    const expectedToken = `Bearer ${env.DNS_WORKER_SECRET}`
    if (!authHeader || authHeader !== expectedToken) {
      console.warn("DNS worker unauthorized request", requestContext)
      return Response.json({ error: "Unauthorized" }, { status: 401 })
    }

    if (request.method !== "POST") {
      console.warn("DNS worker method not allowed", requestContext)
      return Response.json({ error: "Method not allowed" }, { status: 405 })
    }

    const url = new URL(request.url)
    const path = url.pathname

    try {
      const body = await request.json()
      const apiToken = env.CLOUDFLARE_API_TOKEN

      if (!apiToken) {
        console.error("DNS worker missing Cloudflare API token", requestContext)
        return Response.json({ error: "CLOUDFLARE_API_TOKEN not configured" }, { status: 500 })
      }

      console.log("DNS worker request accepted", requestContext)

      switch (path) {
        case "/provision":
          return handleProvision(body, apiToken, env.EMAIL_WORKER_NAME)
        case "/deprovision":
          return handleDeprovision(body, apiToken)
        case "/find-zone":
          return handleFindZone(body, apiToken)
        default:
          console.warn("DNS worker route not found", requestContext)
          return Response.json({ error: "Not found" }, { status: 404 })
      }
    } catch (error) {
      console.error("DNS worker request failed", {
        ...requestContext,
        error: describeError(error),
      })

      return Response.json(
        { error: error instanceof Error ? error.message : "Internal error" },
        { status: 500 }
      )
    }
  },
}
