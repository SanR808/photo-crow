// Vite SSR fixture. No Electron APIs or path from the user environment.
import { join } from 'node:path'
import { openCoreVault } from '../../packages/storage/src/vault'
import { upgradeVaultCopy } from '../../packages/storage/src/migration'
import { restoreSnapshotToCopy } from '../../packages/storage/src/backup'

export async function seedLegacy(root: string, file: string) {
  const vault = openCoreVault(root, { initialSchema: 1 })
  try {
    const id = (await vault.importFiles([file])).items[0].assetId!
    vault.createSnapshot()
    return { id, vaultId: vault.vaultId }
  } finally { vault.close() }
}

export async function seedUpgrade(work: string, files: string[]) {
  const root = join(work, 'legacy')
  const v = openCoreVault(root, { initialSchema: 1 })
  const vaultId = v.vaultId
  let tagId: string, folderId: string, pending: string, ids: string[]
  try {
    if (v.snapshot(0).schema !== 1) throw Error('Expected legacy vault')
    ids = (await v.importFiles(files)).items.map(row => row.assetId!)
    const active = ids.slice(0, 2)
    tagId = v.addTagByNameToAssets(active, 'Отбор').id
    folderId = v.createFolder({ name: 'В печать' }).id
    v.setAssetsFolder(active, folderId, true)
    for (const id of active) {
      v.updateAssetMeta(id, { notes: 'Проба', rating: 5 })
      v.addAssetSource(id, { url: 'https://art.example.test/picture' })
    }
    v.trashAssets([ids[3]])
    pending = v.stagePurge([ids[3]])[0].pendingRel
  } finally {
    v.close()
  }
  const run = upgradeVaultCopy({ root, vaultId, destDir: join(work, 'profile', 'Vault') })
  restoreSnapshotToCopy({ ...run.backup, destDir: join(work, 'rollback', 'Vault') })
  return { ids, tagId, folderId, pending, vaultId }
}
