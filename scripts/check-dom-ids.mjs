#!/usr/bin/env node
/**
 * Static consistency check: every DOM id referenced via qs/setVal/getVal/setCheck/getCheck in client/main.ts
 * must exist as id="..." in client/index.html (and duplicate ids are disallowed).
 */
import { readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const html = readFileSync(join(root, 'client/index.html'), 'utf8')
const ts = readFileSync(join(root, 'client/main.ts'), 'utf8')

const idList = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1])
const ids = new Set(idList)
const refs = new Set([...ts.matchAll(/(?:qs|setVal|getVal|setCheck|getCheck)(?:<[^>]+>)?\('([^']+)'/g)].map(m => m[1]))

const missing = [...refs].filter(r => !ids.has(r))
const duplicates = idList.filter((id, i) => idList.indexOf(id) !== i)

if (missing.length || duplicates.length) {
  console.error('DOM id check FAILED')
  if (missing.length) console.error('  Missing in index.html:', missing.join(', '))
  if (duplicates.length) console.error('  Duplicate ids in index.html:', [...new Set(duplicates)].join(', '))
  process.exit(1)
}
console.log(`DOM id check OK (${refs.size} referenced ids verified, ${ids.size} total ids, no duplicates)`)
