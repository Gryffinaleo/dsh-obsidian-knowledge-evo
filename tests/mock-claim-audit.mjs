// Test harnesses simulate a validator that supplied a full claim audit.
// The semantic truth of the mock verdict is controlled by each test case.
export function withMockClaimAudit(name,payload,prompt){
  if(name!=='knowledge_validation_submit')return payload
  const units=JSON.parse(prompt.split('【断言单元】\n')[1].split('\n')[0])
  const sources=JSON.parse(prompt.split('【可用原始资料】\n')[1].split('\n')[0])
  const source=sources[0]
  return {...payload,risk_flags:payload.verdict==='pass'?payload.risk_flags:(payload.risk_flags?.length?payload.risk_flags:['模拟校验发现具体断言尚不能确定']),semantic_alignment:{verdict:payload.verdict==='pass'?'agree':'uncertain',reason:'模拟独立校验检查目标页和本次动作是否符合候选语义关系'},internal_consistency:{verdict:'agree',reason:'模拟整页一致性核查确认步骤时序与章节表述自洽'},claim_checks:units.map(unit=>({
    claim_id:unit.id,status:'supported',reason:'模拟独立校验认为原始引句支持完整断言',
    evidence:[{source_log:source.source_log,quote:source.text.trim().slice(0,Math.min(32,source.text.trim().length))}],
  }))}
}
