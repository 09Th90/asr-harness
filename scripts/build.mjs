import { build } from 'esbuild'
import { copyFile, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'dist')
const tempDir = join(root, '.dist-build-tmp')

await rm(tempDir, { recursive: true, force: true })
await Promise.all([
  mkdir(join(tempDir, 'asr'), { recursive: true }),
  mkdir(join(tempDir, 'tts'), { recursive: true }),
  mkdir(join(tempDir, 'scripts'), { recursive: true }),
  mkdir(join(tempDir, 'client'), { recursive: true }),
])

const nodeCommon = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: false,
  logLevel: 'info',
}
const sherpaExternal = ['sherpa-onnx']

await Promise.all([
  build({ ...nodeCommon, entryPoints: [join(root, 'src', 'index.ts')], outfile: join(tempDir, 'index.js'), packages: 'external' }),
  build({ ...nodeCommon, entryPoints: [join(root, 'src', 'asr', 'local-child.ts')], outfile: join(tempDir, 'asr', 'local-child.mjs'), external: sherpaExternal }),
  build({ ...nodeCommon, entryPoints: [join(root, 'src', 'asr', 'sense-worker.ts')], outfile: join(tempDir, 'asr', 'sense-worker.mjs'), external: sherpaExternal }),
  build({ ...nodeCommon, entryPoints: [join(root, 'src', 'tts', 'local-child.ts')], outfile: join(tempDir, 'tts', 'local-child.mjs'), external: sherpaExternal }),
  build({ ...nodeCommon, entryPoints: [join(root, 'src', 'models.ts')], outfile: join(tempDir, 'scripts', 'models.mjs'), packages: 'external' }),
  build({ ...nodeCommon, entryPoints: [join(root, 'src', 'asr', 'sentences.ts')], outfile: join(tempDir, 'asr', 'sentences.mjs') }),
  build({ ...nodeCommon, entryPoints: [join(root, 'src', 'asr', 'audio.ts')], outfile: join(tempDir, 'asr', 'audio.mjs') }),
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

const backup = join(root, '.dist-build-old')
await rm(backup, { recursive: true, force: true })
try {
  await rename(dist, backup)
} catch {
}
await rename(tempDir, dist)
await rm(backup, { recursive: true, force: true })
console.log('Built dist')
