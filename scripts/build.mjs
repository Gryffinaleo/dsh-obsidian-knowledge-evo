import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, openSync, closeSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, relative, dirname } from 'node:path'
import { tmpdir } from 'node:os'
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

/**
 * Syntax-check one source file.
 *
 * `node --check` needs a real file path (stdin + `--input-type` is not a legal
 * combination), so each source is copied to a temp `.mjs` first. stderr goes to
 * a temp FILE rather than a pipe: sandboxed environments can block piped stdio
 * for `child_process`, and that must not look like a syntax error.
 */
const checkDir = mkdtempSync(join(tmpdir(), 'oke-build-check-'))
function syntaxErrorOf(file) {
  const temp = join(checkDir, file.replace(/[/\\]/g, '_') + '.mjs')
  writeFileSync(temp, readFileSync(join(srcRoot, file)))
  const errFile = join(checkDir, file.replace(/[/\\]/g, '_') + '.stderr')
  const errFd = openSync(errFile, 'w')
  let result
  try {
    result = spawnSync(process.execPath, ['--check', temp], { stdio: ['ignore', 'ignore', errFd] })
  } finally {
    closeSync(errFd)
  }
  if (result.status === 0) return ''
  const detail = readFileSync(errFile, 'utf8').trim()
  return detail || ('node --check failed (status ' + String(result.status) + ')')
}

try {
  // This bundle intentionally uses JavaScript syntax in .ts source files.
  // Reject unsupported syntax before publishing any output.
  for (const file of outputs) {
    const detail = syntaxErrorOf(file)
    if (detail) throw new Error(file + ': ' + detail)
  }

  for (const file of outputs) {
    const target = join(root, 'dist', file.replace(/\.ts$/, '.js'))
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, readFileSync(join(srcRoot, file)))
  }
} finally {
  rmSync(checkDir, { recursive: true, force: true })
}

console.log('Built ' + files.length + ' modules from src' + (hasClient ? ' + client.js' : ''))
