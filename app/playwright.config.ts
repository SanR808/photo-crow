import { defineConfig } from '@playwright/test'
export default defineConfig({
  preserveOutput: process.env.PHOTO_CROW_KEEP_EVIDENCE === '1' ? 'always' : 'failures-only',
  testDir: './tests', workers: 1, timeout: 60_000,
  outputDir: '.scratch/playwright', reporter: 'list'
})
