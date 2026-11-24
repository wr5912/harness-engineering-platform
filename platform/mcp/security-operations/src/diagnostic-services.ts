type Model = { provider: string; model: string; reasoningEffort?: string }

/** 经平台原生LLM服务完成一次受控选择；不执行模型输出中的工具。 */
export function diagnosticProposalService(llm: any, defaultModel: () => Model, prompt: string) {
 return async (input: any, signal: AbortSignal) => {
  const route=defaultModel()
  if(!route?.provider || !route.model) throw new Error('平台诊断提议模型未配置')
  const prepared=await llm.prepareCall(route,signal)
  let text='',finished=false
  for await (const chunk of prepared.stream({...prepared.config,system:prompt,messages:[{role:'user',content:[{type:'text',text:JSON.stringify(input)}]}],signal})) {
   if(chunk.type==='text-delta') text+=chunk.text
   if(chunk.type==='finish') {if(chunk.reason?.kind!=='stop'){const f=chunk.reason?.failure;throw new Error(`诊断提议模型未正常完成${f?.code?`（${f.code}）`:''}${f?.message?`：${String(f.message).slice(0,240)}`:''}`)}finished=true}
  }
  if(!finished) throw new Error('诊断提议执行未知；不自动重发')
  return {proposal:JSON.parse(text),model:route}
 }
}
