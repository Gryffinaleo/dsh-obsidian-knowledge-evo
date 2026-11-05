import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, relative } from 'node:path'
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
  const checked = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: source, encoding: 'utf8' })
  assert.equal(checked.status, 0, file + ': ' + checked.stderr)
}

if (hasClient) {
  const source = readFileSync(join(root, clientSource))
  const target = readFileSync(join(root, 'dist', 'client.js'))
  assert.ok(source.equals(target), 'src/dist mismatch: ' + clientSource)
  const checked = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: source, encoding: 'utf8' })
  assert.equal(checked.status, 0, clientSource + ': ' + checked.stderr)
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
assert.ok(readFileSync(join(root, 'src/index.ts'), 'utf8').includes("BUILD='" + pkg.version + "-desktop'"), 'BUILD must carry the package version')

const skillPath = join(root, '../../skills/dsh-obsidian-knowledge-evo/SKILL.md')
if (existsSync(skillPath)) {
  assert.ok(readFileSync(skillPath, 'utf8').includes('version: "' + pkg.version + '"'), 'Installed governance SKILL version mismatch')
  console.log('Installed governance SKILL version: OK (' + pkg.version + ')')
}

console.log('Syntax, src/dist and BUILD consistency: OK (' + sources.length + ' modules' + (hasClient ? ' + client.js' : '') + ')')
