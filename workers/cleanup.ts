import {
  describeError,
  parseJsonForLog,
  summarizeUrlForLog,
  truncateForLog,
} from "./logging"

interface Env {
  DB: D1Database
  SITE_CONFIG: KVNamespace
  DNS_WORKER_URL?: string
  DNS_WORKER_SECRET?: string
}

interface DomainRow {
  id: string
  name: string
  status: string
  zoneId: string
  mxRecordIds: string | null
  txtRecordId: string | null
  cleanupAfter: number | null
  cleanupAttempts: number
  cleanupNextAttemptAt: number | null
  cleanupStartedAt: number | null
}

export const CLEANUP_CONFIG = {
  // Whether to delete expired emails
  DELETE_EXPIRED_EMAILS: true,

  // Whether to delete auto-created subdomains after their emails expire
  DELETE_AUTO_DOMAINS: true,

  // Batch processing size
  BATCH_SIZE: 100,
  FRESH_DOMAIN_BATCH_SIZE: 40,
  RETRY_DOMAIN_BATCH_SIZE: 10,
  DOMAIN_CONCURRENCY: 5,
  PENDING_STALE_MS: 10 * 60 * 1000,
  DNS_TIMEOUT_MS: 20 * 1000,
} as const

const AUTO_DOMAIN_CLEANUP_GRACE_MS = 5 * 60 * 1000
const PERMANENT_EXPIRY_YEAR = 9999
const CLEANUP_ERROR_MAX_LENGTH = 2000
const RETRY_DELAYS_MS = [
  60 * 1000,
  5 * 60 * 1000,
  15 * 60 * 1000,
  60 * 60 * 1000,
  6 * 60 * 60 * 1000,
] as const

interface ActiveEmailSummary {
  count: number
  latestExpiresAt: number | null
}

interface DnsWorkerResult {
  success?: boolean
  error?: string
  results?: Array<{ id: string; success: boolean; error?: string }>
}

type CleanupOutcome = "cleaned" | "active" | "failed" | "skipped"

export function getCleanupRetryDelayMs(attempt: number): number {
  const normalizedAttempt = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1
  return RETRY_DELAYS_MS[Math.min(normalizedAttempt - 1, RETRY_DELAYS_MS.length - 1)]
}

export async function mapWithConcurrencySettled<T, R>(
  items: T[],
  concurrency: number,
  callback: (item: T) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length)
  const safeConcurrency = Number.isFinite(concurrency)
    ? Math.max(1, Math.floor(concurrency))
    : 1
  let nextIndex = 0

  const run = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex
      nextIndex += 1
      try {
        results[index] = { status: "fulfilled", value: await callback(items[index]) }
      } catch (reason) {
        results[index] = { status: "rejected", reason }
      }
    }
  }

  await Promise.allSettled(
    Array.from({ length: Math.min(safeConcurrency, items.length) }, run)
  )
  return results
}

function normalizeDomainName(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "")
}

function parseRecordIds(domain: DomainRow): string[] {
  const recordIds: string[] = []

  if (domain.mxRecordIds) {
    try {
      recordIds.push(...(JSON.parse(domain.mxRecordIds) as string[]))
    } catch (error) {
      console.warn("Invalid MX record IDs", {
        domain: domain.name,
        domainId: domain.id,
        error: describeError(error),
      })
    }
  }

  if (domain.txtRecordId) {
    recordIds.push(domain.txtRecordId)
  }

  return recordIds.filter(Boolean)
}

async function clearDomainRecordIds(env: Env, domainId: string) {
  await env.DB
    .prepare("UPDATE domain SET mx_record_ids = NULL, txt_record_id = NULL WHERE id = ?")
    .bind(domainId)
    .run()
}

function getCleanupAfterFromExpiry(expiresAt: number | null): number | null {
  if (!expiresAt) {
    return null
  }

  if (new Date(expiresAt).getUTCFullYear() >= PERMANENT_EXPIRY_YEAR) {
    return null
  }

  return expiresAt + AUTO_DOMAIN_CLEANUP_GRACE_MS
}

async function setDomainActive(
  env: Env,
  domainId: string,
  cleanupAfter: number | null,
  claimStartedAt: number
): Promise<boolean> {
  const result = await env.DB
    .prepare(`
      UPDATE domain
      SET status = 'active',
          cleanup_after = ?,
          cleanup_attempts = 0,
          cleanup_next_attempt_at = NULL,
          cleanup_started_at = NULL,
          cleanup_last_error = NULL
      WHERE id = ?
        AND cleanup_policy = 'auto'
        AND status = 'cleanup_pending'
        AND cleanup_started_at = ?
    `)
    .bind(cleanupAfter, domainId, claimStartedAt)
    .run()

  return (result.meta?.changes ?? 0) > 0
}

async function setDomainCleanupFailed(
  env: Env,
  domain: DomainRow,
  now: number,
  error: unknown
) {
  const nextAttempt = Math.max(0, Number(domain.cleanupAttempts) || 0) + 1
  const nextAttemptAt = now + getCleanupRetryDelayMs(nextAttempt)
  const errorMessage = describeError(error).message.slice(0, CLEANUP_ERROR_MAX_LENGTH)

  const result = await env.DB
    .prepare(`
      UPDATE domain
      SET status = 'cleanup_failed',
          cleanup_attempts = ?,
          cleanup_next_attempt_at = ?,
          cleanup_started_at = NULL,
          cleanup_last_error = ?
      WHERE id = ?
        AND cleanup_policy = 'auto'
        AND status = 'cleanup_pending'
        AND cleanup_started_at = ?
    `)
    .bind(nextAttempt, nextAttemptAt, errorMessage, domain.id, now)
    .run()

  return {
    persisted: (result.meta?.changes ?? 0) > 0,
    nextAttempt,
    nextAttemptAt,
    errorMessage,
  }
}

async function getActiveEmailSummary(env: Env, domainName: string, now: number): Promise<ActiveEmailSummary> {
  const result = await env.DB
    .prepare(`
      SELECT
        COUNT(*) AS count,
        MAX(expires_at) AS latestExpiresAt
      FROM email
      WHERE address LIKE ?
        AND expires_at >= ?
    `)
    .bind(`%@${domainName}`, now)
    .first<{ count: number; latestExpiresAt: number | null }>()

  return {
    count: Number(result?.count ?? 0),
    latestExpiresAt: result?.latestExpiresAt == null ? null : Number(result.latestExpiresAt),
  }
}

async function deleteExpiredEmailsForDomain(env: Env, domainName: string, now: number): Promise<number> {
  const result = await env.DB
    .prepare(`
      DELETE FROM email
      WHERE address LIKE ?
        AND expires_at < ?
    `)
    .bind(`%@${domainName}`, now)
    .run()

  return result.meta?.changes ?? 0
}

async function deprovisionDomainDns(env: Env, domain: DomainRow, recordIds: string[]) {
  if (!env.DNS_WORKER_URL || !env.DNS_WORKER_SECRET) {
    throw new Error("DNS Worker is not configured")
  }

  const dnsWorkerUrl = env.DNS_WORKER_URL.replace(/\/$/, "")
  const requestUrl = `${dnsWorkerUrl}/deprovision`
  const endpoint = summarizeUrlForLog(requestUrl)

  console.log("DNS deprovision request", {
    domain: domain.name,
    domainId: domain.id,
    zoneId: domain.zoneId,
    recordCount: recordIds.length,
    endpoint,
  })

  const response = await fetch(requestUrl, {
    method: "POST",
    signal: AbortSignal.timeout(CLEANUP_CONFIG.DNS_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.DNS_WORKER_SECRET}`,
    },
    body: JSON.stringify({
      zoneId: domain.zoneId,
      recordIds,
      domain: domain.name,
    }),
  })

  const responseBody = await response.text().catch((error) => {
    console.error("Failed to read DNS deprovision response body", {
      domain: domain.name,
      domainId: domain.id,
      endpoint,
      error: describeError(error),
    })
    return ""
  })
  const result = parseJsonForLog<DnsWorkerResult>(responseBody)

  if (!response.ok || !result?.success) {
    console.error("DNS deprovision response failed", {
      domain: domain.name,
      domainId: domain.id,
      zoneId: domain.zoneId,
      recordCount: recordIds.length,
      endpoint,
      status: response.status,
      statusText: response.statusText,
      contentType: response.headers.get("content-type"),
      cfRay: response.headers.get("cf-ray"),
      responseBody: truncateForLog(responseBody),
      parsedResult: result
        ? {
            success: result.success,
            error: result.error ? truncateForLog(result.error, 500) : undefined,
            resultCount: result.results?.length ?? 0,
            failedResultCount: result.results?.filter((item) => !item.success).length ?? 0,
          }
        : null,
    })
    throw new Error(result?.error || `DNS cleanup failed with status ${response.status}`)
  }

  console.log("DNS deprovision response succeeded", {
    domain: domain.name,
    domainId: domain.id,
    zoneId: domain.zoneId,
    recordCount: recordIds.length,
    endpoint,
    status: response.status,
    cfRay: response.headers.get("cf-ray"),
  })
}

async function removeDomainFromKv(env: Env, domainName: string) {
  await withKvMutationLock(async () => {
    const currentDomains = await env.SITE_CONFIG.get("EMAIL_DOMAINS")
    if (!currentDomains) return

    const normalizedDomainName = normalizeDomainName(domainName)
    const domainList = currentDomains
      .split(",")
      .map((domain) => normalizeDomainName(domain))
      .filter((domain) => domain && domain !== normalizedDomainName)

    await env.SITE_CONFIG.put("EMAIL_DOMAINS", domainList.join(","))
  })
}

let kvMutationTail: Promise<void> = Promise.resolve()

async function withKvMutationLock<T>(callback: () => Promise<T>): Promise<T> {
  const previous = kvMutationTail.catch(() => undefined)
  let release!: () => void
  kvMutationTail = new Promise<void>((resolve) => {
    release = resolve
  })

  await previous
  try {
    return await callback()
  } finally {
    release()
  }
}

async function loadCleanupCandidates(env: Env, now: number): Promise<DomainRow[]> {
  const staleBefore = now - CLEANUP_CONFIG.PENDING_STALE_MS
  const [freshCandidates, retryCandidates] = await Promise.all([
    env.DB
      .prepare(`
        SELECT
          id,
          name,
          status,
          zone_id AS zoneId,
          mx_record_ids AS mxRecordIds,
          txt_record_id AS txtRecordId,
          cleanup_after AS cleanupAfter,
          cleanup_attempts AS cleanupAttempts,
          cleanup_next_attempt_at AS cleanupNextAttemptAt,
          cleanup_started_at AS cleanupStartedAt
        FROM domain
        WHERE cleanup_policy = 'auto'
          AND cleanup_after IS NOT NULL
          AND cleanup_after <= ?
          AND status IN ('provisioning', 'active')
        ORDER BY cleanup_after ASC
        LIMIT ?
      `)
      .bind(now, CLEANUP_CONFIG.FRESH_DOMAIN_BATCH_SIZE)
      .all<DomainRow>(),
    env.DB
      .prepare(`
        SELECT
          id,
          name,
          status,
          zone_id AS zoneId,
          mx_record_ids AS mxRecordIds,
          txt_record_id AS txtRecordId,
          cleanup_after AS cleanupAfter,
          cleanup_attempts AS cleanupAttempts,
          cleanup_next_attempt_at AS cleanupNextAttemptAt,
          cleanup_started_at AS cleanupStartedAt
        FROM domain
        WHERE cleanup_policy = 'auto'
          AND cleanup_after IS NOT NULL
          AND cleanup_after <= ?
          AND (
            (
              status = 'cleanup_failed'
              AND (cleanup_next_attempt_at IS NULL OR cleanup_next_attempt_at <= ?)
            )
            OR (
              status = 'cleanup_pending'
              AND (cleanup_started_at IS NULL OR cleanup_started_at <= ?)
            )
          )
        ORDER BY CASE
          WHEN status = 'cleanup_failed'
            THEN COALESCE(cleanup_next_attempt_at, cleanup_after)
          ELSE COALESCE(cleanup_started_at, cleanup_after)
        END ASC
        LIMIT ?
      `)
      .bind(now, now, staleBefore, CLEANUP_CONFIG.RETRY_DOMAIN_BATCH_SIZE)
      .all<DomainRow>(),
  ])

  return [
    ...(freshCandidates.results ?? []),
    ...(retryCandidates.results ?? []),
  ]
}

async function claimDomainForCleanup(env: Env, domain: DomainRow, now: number): Promise<boolean> {
  let statement: D1PreparedStatement

  if (domain.status === "cleanup_pending") {
    if (domain.cleanupStartedAt == null) {
      statement = env.DB.prepare(`
        UPDATE domain
        SET cleanup_started_at = ?, cleanup_next_attempt_at = NULL
        WHERE id = ?
          AND cleanup_policy = 'auto'
          AND status = 'cleanup_pending'
          AND cleanup_started_at IS NULL
      `).bind(now, domain.id)
    } else {
      statement = env.DB.prepare(`
        UPDATE domain
        SET cleanup_started_at = ?, cleanup_next_attempt_at = NULL
        WHERE id = ?
          AND cleanup_policy = 'auto'
          AND status = 'cleanup_pending'
          AND cleanup_started_at = ?
          AND cleanup_started_at <= ?
      `).bind(
        now,
        domain.id,
        domain.cleanupStartedAt,
        now - CLEANUP_CONFIG.PENDING_STALE_MS
      )
    }
  } else if (domain.status === "cleanup_failed") {
    statement = env.DB.prepare(`
      UPDATE domain
      SET status = 'cleanup_pending',
          cleanup_started_at = ?,
          cleanup_next_attempt_at = NULL
      WHERE id = ?
        AND cleanup_policy = 'auto'
        AND status = 'cleanup_failed'
        AND (cleanup_next_attempt_at IS NULL OR cleanup_next_attempt_at <= ?)
    `).bind(now, domain.id, now)
  } else {
    statement = env.DB.prepare(`
      UPDATE domain
      SET status = 'cleanup_pending',
          cleanup_started_at = ?,
          cleanup_next_attempt_at = NULL
      WHERE id = ?
        AND cleanup_policy = 'auto'
        AND status = ?
        AND cleanup_after IS NOT NULL
        AND cleanup_after <= ?
    `).bind(now, domain.id, domain.status, now)
  }

  const result = await statement.run()
  return (result.meta?.changes ?? 0) > 0
}

async function cleanupAutoDomain(env: Env, domain: DomainRow, now: number): Promise<CleanupOutcome> {
  let claimed = false
  let dnsCleaned = false
  let recordCount = 0

  try {
    claimed = await claimDomainForCleanup(env, domain, now)
    if (!claimed) {
      return "skipped"
    }

    const activeEmails = await getActiveEmailSummary(env, domain.name, now)
    if (activeEmails.count > 0) {
      const restored = await setDomainActive(
        env,
        domain.id,
        getCleanupAfterFromExpiry(activeEmails.latestExpiresAt),
        now
      )
      if (!restored) {
        console.warn("Skipped restoring auto domain after cleanup ownership changed", {
          domain: domain.name,
          domainId: domain.id,
        })
        return "skipped"
      }
      console.log("Skipped auto domain cleanup because active emails remain", {
        domain: domain.name,
        domainId: domain.id,
        activeEmailCount: activeEmails.count,
        latestExpiresAt: activeEmails.latestExpiresAt
          ? new Date(activeEmails.latestExpiresAt).toISOString()
          : null,
      })
      return "active"
    }

    const recordIds = parseRecordIds(domain)
    recordCount = recordIds.length
    await deprovisionDomainDns(env, domain, recordIds)
    dnsCleaned = true
    await clearDomainRecordIds(env, domain.id)
    const deletedEmails = await deleteExpiredEmailsForDomain(env, domain.name, now)
    // Keep the D1 row as a retry anchor until the shared KV list is consistent.
    // Otherwise a transient KV failure can expose a domain whose DNS is gone.
    await removeDomainFromKv(env, domain.name)

    const deleteResult = await env.DB
      .prepare(`
        DELETE FROM domain
        WHERE id = ?
          AND cleanup_policy = 'auto'
          AND status = 'cleanup_pending'
          AND cleanup_started_at = ?
      `)
      .bind(domain.id, now)
      .run()

    if ((deleteResult.meta?.changes ?? 0) === 0) {
      throw new Error("Domain cleanup finalization lost ownership")
    }

    console.log("Cleaned auto domain", {
      domain: domain.name,
      domainId: domain.id,
      deletedEmails,
      recordCount,
    })
    return "cleaned"
  } catch (error) {
    console.error("Failed to cleanup auto domain", {
      domain: domain.name,
      domainId: domain.id,
      previousStatus: domain.status,
      claimed,
      recordCount,
      error: describeError(error),
    })

    if (!claimed) {
      return "failed"
    }

    if (dnsCleaned) {
      try {
        await clearDomainRecordIds(env, domain.id)
      } catch (clearError) {
        console.error("Failed to clear DNS record IDs", {
          domain: domain.name,
          domainId: domain.id,
          error: describeError(clearError),
        })
      }
    }

    try {
      const failure = await setDomainCleanupFailed(env, domain, now, error)
      if (failure.persisted) {
        console.warn("Scheduled auto domain cleanup retry", {
          domain: domain.name,
          domainId: domain.id,
          attempt: failure.nextAttempt,
          nextAttemptAt: new Date(failure.nextAttemptAt).toISOString(),
          error: failure.errorMessage,
        })
      } else {
        console.warn("Skipped auto domain cleanup failure update after ownership changed", {
          domain: domain.name,
          domainId: domain.id,
        })
      }
    } catch (stateError) {
      console.error("Failed to persist auto domain cleanup failure", {
        domain: domain.name,
        domainId: domain.id,
        error: describeError(stateError),
      })
    }

    return "failed"
  }
}

async function cleanupAutoDomains(env: Env, now: number) {
  if (!CLEANUP_CONFIG.DELETE_AUTO_DOMAINS) {
    console.log("Auto domain cleanup is disabled")
    return
  }

  const domains = await loadCleanupCandidates(env, now)
  const freshCount = domains.filter((domain) =>
    domain.status === "active" || domain.status === "provisioning"
  ).length
  const retryCount = domains.length - freshCount
  const oldestCleanupAfter = domains.reduce<number | null>((oldest, domain) => {
    if (domain.cleanupAfter == null) return oldest
    return oldest == null ? domain.cleanupAfter : Math.min(oldest, domain.cleanupAfter)
  }, null)

  console.log("Auto domain cleanup candidates loaded", {
    count: domains.length,
    freshCount,
    retryCount,
    freshLimit: CLEANUP_CONFIG.FRESH_DOMAIN_BATCH_SIZE,
    retryLimit: CLEANUP_CONFIG.RETRY_DOMAIN_BATCH_SIZE,
    concurrency: CLEANUP_CONFIG.DOMAIN_CONCURRENCY,
    now: new Date(now).toISOString(),
    oldestDueAgeMs: oldestCleanupAfter == null ? null : Math.max(0, now - oldestCleanupAfter),
  })

  const settled = await mapWithConcurrencySettled(
    domains,
    CLEANUP_CONFIG.DOMAIN_CONCURRENCY,
    (domain) => cleanupAutoDomain(env, domain, now)
  )
  const outcomes = settled
    .filter((result): result is PromiseFulfilledResult<CleanupOutcome> => result.status === "fulfilled")
    .map((result) => result.value)
  const unexpectedFailures = settled.filter(
    (result): result is PromiseRejectedResult => result.status === "rejected"
  )

  for (const failure of unexpectedFailures) {
    console.error("Unexpected auto domain cleanup task rejection", {
      error: describeError(failure.reason),
    })
  }

  console.log("Auto domain cleanup batch completed", {
    candidateCount: domains.length,
    cleanedCount: outcomes.filter((outcome) => outcome === "cleaned").length,
    activeCount: outcomes.filter((outcome) => outcome === "active").length,
    failedCount: outcomes.filter((outcome) => outcome === "failed").length,
    skippedCount: outcomes.filter((outcome) => outcome === "skipped").length,
    unexpectedFailureCount: unexpectedFailures.length,
  })
}

const main = {
  async scheduled(event: ScheduledEvent, env: Env) {
    const now = Date.now()
    const stageErrors: unknown[] = []

    console.log("Cleanup scheduled run started", {
      scheduledTime: new Date(event.scheduledTime).toISOString(),
      now: new Date(now).toISOString(),
      deleteExpiredEmails: CLEANUP_CONFIG.DELETE_EXPIRED_EMAILS,
      deleteAutoDomains: CLEANUP_CONFIG.DELETE_AUTO_DOMAINS,
    })

    if (CLEANUP_CONFIG.DELETE_EXPIRED_EMAILS) {
      try {
        const result = await env.DB
          .prepare(`
            DELETE FROM email
            WHERE expires_at < ?
            LIMIT ?
          `)
          .bind(now, CLEANUP_CONFIG.BATCH_SIZE)
          .run()

        if (result.success) {
          console.log(`Deleted ${result?.meta?.changes ?? 0} expired emails and their associated messages`)
        } else {
          throw new Error("Expired email deletion returned an unsuccessful result")
        }
      } catch (error) {
        stageErrors.push(error)
        console.error("Failed to delete expired emails", {
          error: describeError(error),
        })
      }
    } else {
      console.log("Expired email deletion is disabled")
    }

    try {
      await cleanupAutoDomains(env, now)
    } catch (error) {
      stageErrors.push(error)
      console.error("Failed to run auto domain cleanup", {
        error: describeError(error),
      })
    }

    console.log("Cleanup scheduled run completed", {
      scheduledTime: new Date(event.scheduledTime).toISOString(),
      now: new Date(Date.now()).toISOString(),
      stageErrorCount: stageErrors.length,
    })

    if (stageErrors.length > 0) {
      throw stageErrors[0]
    }
  }
}

export default main
