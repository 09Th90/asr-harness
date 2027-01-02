#!/usr/bin/env node
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const cacheDir = join(root, 'models')
const argv = process.argv.slice(2)
const args = new Set(argv)
const mirror = args.has('--mirror')
const mod = await import('../dist/scripts/models.mjs')

const keys = []
if (args.has('--all')) {
  keys.push('zh', 'en', 'vad', 'sense', 'whisper-base', 'vits', 'kokoro-int8')
} else {
  if (!argv.some(a => a.startsWith('--') && a !== '--mirror')) keys.push('zh', 'vad')
  if (args.has('--sense')) keys.push('sense')
  if (args.has('--en')) keys.push('en')
  if (args.has('--vits')) keys.push('vits')
  if (args.has('--kokoro')) keys.push(args.has('--fp32') ? 'kokoro-fp32' : 'kokoro-int8')
  if (args.has('--whisper')) {
    const idx = argv.indexOf('--whisper')
    const model = argv[idx + 1] && !argv[idx + 1].startsWith('--') ? argv[idx + 1] : 'base'
    keys.push(`whisper-${model}`)
  }
}

const uniqueKeys = [...new Set(keys)]
console.log(`Model cache directory: ${cacheDir}`)
console.log(`Preferred host: ${mirror ? mod.HOST_FALLBACK : mod.HOST_PRIMARY}`)

for (const key of uniqueKeys) {
  if (!(key in mod.MODEL_SPECS)) {
    console.error(`Unknown model key: ${key}`)
    process.exit(2)
  }
  console.log(`\n[${key}] Ensuring model...`)
  let lastPct = -10
  const paths = await mod.ensureModel(key, {
    cacheDir,
    preferredHost: mirror ? mod.HOST_FALLBACK : mod.HOST_PRIMARY,
    onProgress: ({ file, percent, receivedBytes, totalBytes }) => {
      if (percent >= lastPct + 10 || percent === 100) {
        lastPct = percent
        const mb = n => (n / 1024 / 1024).toFixed(1)
        console.log(`  ${file}: ${percent.toFixed(1)}% (${mb(receivedBytes)} / ${totalBytes ? mb(totalBytes) : '?'} MB)`)
      }
    },
  })
  console.log(`  Ready: ${paths.repoDir}`)
}

console.log('\nAll requested models verified (SHA256 OK).')
