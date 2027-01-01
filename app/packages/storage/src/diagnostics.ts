import type Database from 'better-sqlite3'
import type { FtsCheckResult, MaintenanceResult } from '@photo-crow/shared-types'
import { rebuildAllFts, verifyFtsConsistency } from './fts'

function checkFtsDetails(db: Database.Database): FtsCheckResult {
  const assetsCount = Number(db.prepare('SELECT count(*) FROM assets').pluck().get() ?? 0)
  const ftsCount = Number(db.prepare('SELECT count(*) FROM assets_fts').pluck().get() ?? 0)
  const trigramCount = Number(db.prepare('SELECT count(*) FROM assets_trigram_fts').pluck().get() ?? 0)
  const missingInFts = Number(
    db
      .prepare('SELECT count(*) FROM assets a WHERE NOT EXISTS (SELECT 1 FROM assets_fts f WHERE f.rowid = a.docid)')
      .pluck()
      .get() ?? 0,
  )
  const extraInFts = Number(
    db
      .prepare('SELECT count(*) FROM assets_fts f WHERE NOT EXISTS (SELECT 1 FROM assets a WHERE a.docid = f.rowid)')
      .pluck()
      .get() ?? 0,
  )
  const missingInTrigram = Number(
    db
      .prepare(
        'SELECT count(*) FROM assets a WHERE NOT EXISTS (SELECT 1 FROM assets_trigram_fts t WHERE t.rowid = a.docid)',
      )
      .pluck()
      .get() ?? 0,
  )
  const extraInTrigram = Number(
    db
      .prepare(
        'SELECT count(*) FROM assets_trigram_fts t WHERE NOT EXISTS (SELECT 1 FROM assets a WHERE a.docid = t.rowid)',
      )
      .pluck()
      .get() ?? 0,
  )
  const consistency = verifyFtsConsistency(db)

  return {
    ok:
      consistency.ok &&
      missingInFts === 0 &&
      extraInFts === 0 &&
      missingInTrigram === 0 &&
      extraInTrigram === 0,
    assetsCount,
    ftsCount,
    trigramCount,
    missingInFts,
    extraInFts,
    missingInTrigram,
    extraInTrigram,
  }
}

export function runMaintenance(
  db: Database.Database,
  opts: { rebuildFts?: boolean; vacuum?: boolean },
): MaintenanceResult {
  if (opts.rebuildFts) {
    rebuildAllFts(db)
  }

  let vacuumed = false
  if (opts.vacuum) {
    if (db.inTransaction) {
      throw new Error('Cannot VACUUM inside SQL transaction')
    }
    db.exec('VACUUM')
    vacuumed = true
  }

  const integrityRows = db.pragma('integrity_check') as Array<{ integrity_check?: string }>
  const integrityOk = integrityRows.length === 1 && integrityRows[0]?.integrity_check === 'ok'

  const fkRows = db.pragma('foreign_key_check') as unknown[]
  const foreignKeysOk = fkRows.length === 0

  const fts = checkFtsDetails(db)

  return {
    integrityOk,
    foreignKeysOk,
    fts,
    vacuumed,
  }
}
