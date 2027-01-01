import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import tailwind from '@tailwindcss/vite'

const source = (path: string) => resolve('apps/desktop/src', path)
const output = { format: 'cjs' as const, entryFileNames: '[name].js' }
const define = { __PHOTO_CROW_PORTABLE__: 'false' }

export default defineConfig({
  main: {
    define,
    build: {
      rollupOptions: {
        input: { index: source('main/index.ts'), data: source('main/data.ts') },
        output
      }
    }
  },
  preload: {
    build: {
      externalizeDeps: false,
      rollupOptions: { input: { index: source('preload/index.ts'), standalone: source('preload/standalone.ts') }, output }
    }
  },
  renderer: {
    define,
    root: source('renderer'),
    plugins: [tailwind()],
    build: { rollupOptions: { input: { index: source('renderer/index.html'), standalone: source('renderer/standalone.html') } } }
  }
})
