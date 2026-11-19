import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readText } from './utils.js'

const EXTRACTION = ['SKILL.md','references/knowledge-model.md','references/ingestion-rules.md','references/evidence-validation.md']
const RELATION = ['SKILL.md','references/knowledge-model.md','references/retrieval-rules.md','references/semantic-relation.md','references/update-permissions.md','references/evidence-validation.md']
const PLAN = ['SKILL.md','references/knowledge-model.md','references/semantic-relation.md','references/update-permissions.md','references/evidence-validation.md','references/knowledge-rewrite.md','references/conflict-handling.md']
const VALIDATION = ['SKILL.md','references/semantic-relation.md','references/update-permissions.md','references/evidence-validation.md','references/knowledge-rewrite.md','references/conflict-handling.md']
const HEALTH = ['SKILL.md','references/knowledge-model.md','references/evidence-validation.md','references/conflict-handling.md','references/health-check.md']

function load(paths, files, label) {
  if (!existsSync(paths.SKILL)) throw new Error(`Skill 目录不存在: ${paths.SKILL}`)
  return files.map(file => {
    const full = join(paths.SKILL, ...file.split('/'))
    if (!existsSync(full)) throw new Error(`${label} 所需 Skill 文件缺失: ${file}`)
    return `===== ${file} =====\n${readText(full).trim()}`
  }).join('\n\n')
}
export function loadGovernance(paths) {
  return Object.freeze({
    extraction: load(paths, EXTRACTION, '候选抽取'),
    relation: load(paths, RELATION, '语义关系判断'),
    plan: load(paths, PLAN, 'Change Plan'),
    validation: load(paths, VALIDATION, '第二次校验'),
    health: load(paths, HEALTH, '知识库健康检查'),
  })
}
