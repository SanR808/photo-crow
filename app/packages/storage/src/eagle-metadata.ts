import type { EagleItem } from './eagle-reader'

// Only these display fields and Vault IDs may enter file_ops. The source path,
// scan stamp and all Eagle IDs stay in memory for one confirmed import.
export type EagleMetadata = Pick<EagleItem, 'title' | 'notes' | 'rating' | 'tags' | 'sourceUrl'> & {
  folderIds: string[]
}
