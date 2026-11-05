import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, relative, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = fileURLToPath(new URL('../', import.meta.url))
const srcRoot = join(root, 'src')

/** Every `.ts` under src/, recursively, as `/`-separated relative paths. */
function walk(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    else if (entry.name.endsWith('.ts')) out.push(relative(srcRoot, full).replace(/\\/g, '/'))
  }
  return out.sort()
}

const files = walk(srcRoot)

// The browser half is a plain `.js` file: it ships in loader format (an IIFE
// installing `window.__ModuleLoader__`), not as an ES module, so it is copied
// verbatim instead of being compiled. It still has to pass the syntax check.
const clientFile = 'client.js'
const hasClient = existsSync(join(srcRoot, clientFile))
const outputs = hasClient ? files.concat([clientFile]) : files

// This bundle intentionally uses JavaScript syntax in .ts source files.
// Reject unsupported syntax before publishing any output.
for (const file of outputs) {
  const result = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: readFileSync(join(srcRoot, file)), encoding: 'utf8' })
  if (result.status !== 0) throw new Error(file + ': ' + result.stderr)
}

for (const file of outputs) {
  const target = join(root, 'dist', file.replace(/\.ts$/, '.js'))
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, readFileSync(join(srcRoot, file)))
}

console.log('Built ' + files.length + ' modules from src' + (hasClient ? ' + client.js' : ''))
