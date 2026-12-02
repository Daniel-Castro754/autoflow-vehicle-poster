import type { DatabaseSync } from 'node:sqlite'
import { confirmPublishedHash, markPublishedHashRemoved } from './duplicate-checker.ts'
import { publishWithRandomDelay } from './publication-service.ts'

export function canonicalMarketplaceListing(value: unknown) {
  const raw = String(value || '')
    .trim()
    .slice(0, 1000)
  if (!raw) return { externalListingId: '', canonicalUrl: '' }
  try {
    const url = new URL(raw)
    const host = url.hostname.toLowerCase().replace(/^www\./, '')
    if (host !== 'facebook.com' && host !== 'm.facebook.com')
      return { externalListingId: '', canonicalUrl: '' }
    const match = url.pathname.match(/\/marketplace\/item\/([A-Za-z0-9_-]+)/)
    if (!match) return { externalListingId: '', canonicalUrl: '' }
    return {
      externalListingId: match[1].slice(0, 200),
      canonicalUrl: 'https://www.facebook.com/marketplace/item/' + match[1],
    }
  } catch {
    return { externalListingId: '', canonicalUrl: '' }
  }
}

export function recordConfirmedListing(
  db: DatabaseSync,
  input: {
    organizationId: number
    vehicleId: number
    publicationJobId: number
    socialAccountId: number | null
    resultUrl?: unknown
  },
) {
  const listing = canonicalMarketplaceListing(input.resultUrl)
  // A successful publish without a trustworthy listing URL is still evidence
  // for this job/vehicle, but must not participate in the cross-job external-ID unique key.
  const storedExternalId = listing.externalListingId || null
  const existingByExternalId = storedExternalId
    ? (db
        .prepare(
          `SELECT publication_job_id jobId,vehicle_id vehicleId,status FROM publication_listing_ledger
         WHERE organization_id=? AND platform='facebook_marketplace' AND external_listing_id=?`,
        )
        .get(input.organizationId, storedExternalId) as
        { jobId: number; vehicleId: number; status: string } | undefined)
    : undefined
  if (existingByExternalId && existingByExternalId.jobId !== input.publicationJobId) {
    // An external ID can only identify one listing. Preserve the first provenance and
    // let duplicate policy surface it instead of overwriting evidence from another job.
    return listing
  }
  db.prepare(
    `INSERT INTO publication_listing_ledger
      (organization_id,vehicle_id,publication_job_id,social_account_id,external_listing_id,canonical_url,status)
      VALUES (?,?,?,?,?,?,'active')
      ON CONFLICT(organization_id,publication_job_id) DO UPDATE SET
        social_account_id=excluded.social_account_id,
        external_listing_id=CASE WHEN excluded.external_listing_id!='' THEN excluded.external_listing_id ELSE publication_listing_ledger.external_listing_id END,
        canonical_url=CASE WHEN excluded.canonical_url!='' THEN excluded.canonical_url ELSE publication_listing_ledger.canonical_url END,
        status='active',last_confirmed_at=CURRENT_TIMESTAMP,removed_at=NULL`,
  ).run(
    input.organizationId,
    input.vehicleId,
    input.publicationJobId,
    input.socialAccountId,
    storedExternalId,
    listing.canonicalUrl,
  )
  // Confirmation is idempotent: only the first confirmed transition starts a
  // new cooldown. Never reject a confirmed external result because of a timer.
  if (confirmPublishedHash(db, input.organizationId, input.publicationJobId)) {
    // Automated publication gets an extra randomized cooldown. Manual-assisted
    // workflows continue to obey their regular per-profile capacity policy.
    const settings = db
      .prepare('SELECT auto_publish autoPublish FROM organization_settings WHERE organization_id=?')
      .get(input.organizationId) as { autoPublish?: number } | undefined
    let centralFullAuto = false
    if (input.socialAccountId != null) {
      try {
        const central = db
          .prepare(
            `SELECT p.central_managed managed,p.enabled,COALESCE(ap.mode,'disabled') mode
             FROM autonomy_policies p
             LEFT JOIN autonomy_profile_policies ap ON ap.organization_id=p.organization_id AND ap.account_id=?
             WHERE p.organization_id=?`,
          )
          .get(input.socialAccountId, input.organizationId) as
          { managed: number; enabled: number; mode: string } | undefined
        centralFullAuto = Boolean(
          central && central.managed === 1 && central.enabled === 1 && central.mode === 'full',
        )
      } catch {
        centralFullAuto = false
      }
    }
    if ((settings?.autoPublish || centralFullAuto) && input.socialAccountId != null) {
      try {
        publishWithRandomDelay(db, input.organizationId, input.socialAccountId)
      } catch {
        // Preserve the confirmed listing even if the account was deleted.
      }
    }
  }
  return listing
}

export function markListingRemoved(
  db: DatabaseSync,
  organizationId: number,
  publicationJobId: number,
) {
  db.prepare(
    `UPDATE publication_listing_ledger
      SET status='removed',removed_at=CURRENT_TIMESTAMP,last_confirmed_at=CURRENT_TIMESTAMP
      WHERE organization_id=? AND publication_job_id=?`,
  ).run(organizationId, publicationJobId)
  markPublishedHashRemoved(db, organizationId, publicationJobId)
}

export function activeListingEvidence(
  db: DatabaseSync,
  organizationId: number,
  vehicleId: number,
  excludeJobId = 0,
  socialAccountId?: number | null,
) {
  if (typeof socialAccountId === 'number' && Number.isInteger(socialAccountId)) {
    return db
      .prepare(
        `SELECT ledger.publication_job_id jobId,ledger.external_listing_id externalListingId,
        ledger.canonical_url canonicalUrl,ledger.last_confirmed_at lastConfirmedAt,
        COALESCE(account.label,'Perfil não definido') accountLabel
      FROM publication_listing_ledger ledger
      LEFT JOIN social_accounts account ON account.id=ledger.social_account_id
      WHERE ledger.organization_id=? AND ledger.vehicle_id=? AND ledger.social_account_id=?
        AND ledger.publication_job_id!=? AND ledger.status='active'
      ORDER BY datetime(ledger.last_confirmed_at) DESC,ledger.id DESC LIMIT 1`,
      )
      .get(organizationId, vehicleId, socialAccountId, excludeJobId) as
      Record<string, unknown> | undefined
  }
  return db
    .prepare(
      `SELECT ledger.publication_job_id jobId,ledger.external_listing_id externalListingId,
      ledger.canonical_url canonicalUrl,ledger.last_confirmed_at lastConfirmedAt,
      COALESCE(account.label,'Perfil não definido') accountLabel
    FROM publication_listing_ledger ledger
    LEFT JOIN social_accounts account ON account.id=ledger.social_account_id
    WHERE ledger.organization_id=? AND ledger.vehicle_id=? AND ledger.publication_job_id!=?
      AND ledger.status='active'
    ORDER BY datetime(ledger.last_confirmed_at) DESC,ledger.id DESC LIMIT 1`,
    )
    .get(organizationId, vehicleId, excludeJobId) as Record<string, unknown> | undefined
}
