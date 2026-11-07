import { existsSync, readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync, openSync, closeSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'

const root = fileURLToPath(new URL('../', import.meta.url))

function walk(dir, suffix) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full, suffix))
    else if (entry.name.endsWith(suffix)) out.push(relative(root, full).replace(/\\/g, '/'))
  }
  return out.sort()
}

/**
 * `node --check` needs a file path; stderr goes to a temp file (piped stdio can
 * be blocked in sandboxed environments). Returns '' when the file is valid.
 */
const checkDir = mkdtempSync(join(tmpdir(), 'oke-check-'))
function syntaxErrorOf(name, source) {
  const safe = name.replace(/[/\\]/g, '_')
  const temp = join(checkDir, safe + '.mjs')
  writeFileSync(temp, source)
  const errFile = join(checkDir, safe + '.stderr')
  const errFd = openSync(errFile, 'w')
  let result
  try {
    result = spawnSync(process.execPath, ['--check', temp], { stdio: ['ignore', 'ignore', errFd] })
  } finally {
    closeSync(errFd)
  }
  if (result.status === 0) return ''
  return readFileSync(errFile, 'utf8').trim() || ('node --check failed (status ' + String(result.status) + ')')
}

try {
  const sources = walk(join(root, 'src'), '.ts')
  const built = walk(join(root, 'dist'), '.js')
  // The browser half is a plain .js file copied verbatim by scripts/build.mjs.
  const clientSource = 'src/client.js'
  const hasClient = existsSync(join(root, clientSource))
  const expected = sources.map((f) => f.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js'))
  if (hasClient) expected.push('dist/client.js')
  assert.deepEqual(built, expected.sort(), 'dist/ must mirror src/')

  for (const file of sources) {
    const source = readFileSync(join(root, file))
    const target = readFileSync(join(root, file.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js')))
    assert.ok(source.equals(target), 'src/dist mismatch: ' + file)
    const detail = syntaxErrorOf(file, source)
    assert.equal(detail, '', file + ': ' + detail)
  }

  if (hasClient) {
    const source = readFileSync(join(root, clientSource))
    const target = readFileSync(join(root, 'dist', 'client.js'))
    assert.ok(source.equals(target), 'src/dist mismatch: ' + clientSource)
    const detail = syntaxErrorOf(clientSource, source)
    assert.equal(detail, '', clientSource + ': ' + detail)
  }

  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.ok(readFileSync(join(root, 'src/index.ts'), 'utf8').includes("BUILD='" + pkg.version + "-desktop'"), 'BUILD must carry the package version')

  const skillPath = join(root, '../../skills/dsh-obsidian-knowledge-evo/SKILL.md')
  if (existsSync(skillPath)) {
    assert.ok(readFileSync(skillPath, 'utf8').includes('version: "' + pkg.version + '"'), 'Installed governance SKILL version mismatch')
    console.log('Installed governance SKILL version: OK (' + pkg.version + ')')
  }

  console.log('Syntax, src/dist and BUILD consistency: OK (' + sources.length + ' modules' + (hasClient ? ' + client.js' : '') + ')')
} finally {
  rmSync(checkDir, { recursive: true, force: true })
}
