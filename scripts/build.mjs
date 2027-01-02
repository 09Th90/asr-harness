import { build } from 'esbuild'
import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'dist')
const tempDir = join(root, '.dist-build-tmp')

await rm(tempDir, { recursive: true, force: true })
await mkdir(join(tempDir, 'asr'), { recursive: true })
await mkdir(join(tempDir, 'scripts'), { recursive: true })
await mkdir(join(tempDir, 'client'), { recursive: true })

const nodeCommon = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: false,
  logLevel: 'info',
}

await Promise.all([
  build({ ...nodeCommon, entryPoints: [join(root, 'src', 'index.ts')], outfile: join(tempDir, 'index.js'), packages: 'external' }),
  build({ ...nodeCommon, entryPoints: [join(root, 'src', 'asr', 'local-child.ts')], outfile: join(tempDir, 'asr', 'local-child.mjs'), external: ['sherpa-onnx'] }),
  build({ ...nodeCommon, entryPoints: [join(root, 'src', 'asr', 'sense-worker.ts')], outfile: join(tempDir, 'asr', 'sense-worker.mjs'), external: ['sherpa-onnx'] }),
  build({ ...nodeCommon, entryPoints: [join(root, 'src', 'asr', 'model-download.ts')], outfile: join(tempDir, 'scripts', 'model-download.mjs') }),
  build({ ...nodeCommon, entryPoints: [join(root, 'src', 'asr', 'sentences.ts')], outfile: join(tempDir, 'asr', 'sentences.mjs') }),
  build({ ...nodeCommon, entryPoints: [join(root, 'src', 'asr', 'chunks.ts')], outfile: join(tempDir, 'asr', 'chunks.mjs') }),
  build({
    bundle: true,
    platform: 'browser',
    target: 'chrome120',
    format: 'iife',
    logLevel: 'info',
    entryPoints: [join(root, 'client', 'main.ts')],
    outfile: join(tempDir, 'client', 'app.js'),
  }),
])

await Promise.all([
  copyFile(join(root, 'client', 'index.html'), join(tempDir, 'client', 'index.html')),
  copyFile(join(root, 'client', 'styles.css'), join(tempDir, 'client', 'styles.css')),
  copyFile(join(root, 'client', 'capture-worklet.js'), join(tempDir, 'client', 'capture-worklet.js')),
])

// Atomically swap dist to avoid half-written bundles on Windows file locks.
const backup = join(root, '.dist-build-old')
await rm(backup, { recursive: true, force: true })
try {
  await rename(dist, backup)
} catch {
  // dist did not exist yet
}
await rename(tempDir, dist)
await rm(backup, { recursive: true, force: true })
console.log('Built dist/index.js, dist/asr/{local-child,sense-worker,sentences,chunks}.mjs, dist/client/*')
