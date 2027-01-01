import type { AppLocale } from '@photo-crow/shared-types'

export type ViewerSaveResult = boolean | 'duplicate'

export type StandaloneFrame = {
  id: string
  locale: AppLocale
  bytes: Uint8Array
  mime: string
  canSave: boolean
}

export type StandaloneState = Pick<StandaloneFrame, 'locale' | 'canSave'> & {
  src: string
  save: 'idle' | 'saving' | 'saved' | 'duplicate' | 'failed'
}

export interface StandaloneAPI {
  listen(show: (state: StandaloneState) => void): void
  close(): void
}
