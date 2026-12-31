#!/usr/bin/env node
/**
 * Pre-download local ASR models with fixed SHA256 verification and mirror fallback.
 * Usage:
 *   node scripts/prefetch-models.mjs                 # zh streaming + Silero VAD (default)
 *   node scripts/prefetch-models.mjs --mirror        # prefer hf-mirror.com
 *   node scripts/prefetch-models.mjs --sense         # also download SenseVoice (final punctuation/ITN)
 *   node scripts/prefetch-models.mjs --en            # also download English Kroko streaming model
 */
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const cacheDir = join(root, 'models')
const args = new Set(process.argv.slice(2))
const mirror = args.has('--mirror')

const mod = await import('../dist/scripts/model-download.mjs')
const keys = ['zh', 'vad']
if (args.has('--sense') || args.has('--all')) keys.push('sense')
if (args.has('--en') || args.has('--all')) keys.push('en')

console.log(`Model cache directory: ${cacheDir}`)
console.log(`Preferred host: ${mirror ? mod.HOST_FALLBACK : mod.HOST_PRIMARY} (automatic fallback enabled)`)

let lastPct = -10
for (const key of keys) {
  console.log(`\n[${key}] Ensuring model...`)
  lastPct = -10
  const paths = await mod.ensureModel(key, {
    cacheDir,
    preferredHost: mirror ? mod.HOST_FALLBACK : mod.HOST_PRIMARY,
    onProgress: ({ file, percent, receivedBytes, totalBytes }) => {
      if (percent >= lastPct + 10 || percent === 100) {
        lastPct = percent
        const mb = (n) => (n / 1024 / 1024).toFixed(1)
        console.log(`  ${file}: ${percent.toFixed(1)}% (${mb(receivedBytes)} / ${totalBytes ? mb(totalBytes) : '?'} MB)`)
      }
    },
  })
  console.log(`  Ready: ${paths.repoDir}`)
}

console.log('\nAll requested models verified (SHA256 OK).')
