// Server only. No storage, streaming, paid fallback or automatic retries.
export const MODEL = 'gpt-6-luna';
const endpoint = 'https://api.openai.com/v1/responses';
const str = {type:'string'};
const object = properties => ({type:'object',additionalProperties:false,properties,required:Object.keys(properties)});
const list = (items,n) => ({type:'array',items,minItems:n,maxItems:n});
const item = object({t:str,b:str});
export function schemaFor(name) {
  if (name === 'saju') return object({verdict:str,sum:str,good:list(item,2),clash:list(item,1),tips:list(str,3)});
  const section = list(item,name === 'reading' ? 3 : 5);
  return object({...(name === 'reading' ? {q:str} : {}),a:section,bR:section,common:str,diff:str,acts:list(str,3)});
}

// Token accounting: the provider's output_tokens already includes reasoning.
function generation(usage,inputLimit,outputLimit) {
  const promptTokens=usage.input_tokens, thoughtTokens=usage.output_tokens_details?.reasoning_tokens || 0;
  const outputTokens=usage.output_tokens-thoughtTokens;
  const reserve=(i,o)=>Math.round((i*0.10+o*0.50)*2000*1.1/1000)/1000;
  return {model:MODEL,attempts:1,usage:[{model:MODEL,promptTokens,outputTokens,thoughtTokens}],
    costControl:{inputLimit,outputLimit,maxPaidCalls:1,reserveKrwPerUsd:2000,taxReserve:1.1,
      maxEstimatedKrw:reserve(inputLimit,outputLimit),estimatedKrw:reserve(promptTokens,usage.output_tokens),
      priceBasis:'USD standard input 0.10/M; output including reasoning 0.50/M'}};
}

export async function generate(res,name,input,schema,inputLimit,outputLimit) {
  const key=process.env.LOLO_OPENAI_API_KEY?.trim();
  res.setHeader('Cache-Control','private, no-store');
  const stop=(status,error,stage,code=0)=>{
    console.warn(JSON.stringify({event:'luna_failure',name,stage,status,code}));
    res.status(status).json({error}); return null;
  };
  if (!key) return stop(503,'paused','config');
  const req={model:MODEL,input,reasoning:{effort:'none'},
    text:{format:{type:'json_schema',name,strict:true,schema}}};
  const post=(suffix,body,ms)=>fetch(endpoint+suffix,{method:'POST',redirect:'error',
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
    body:JSON.stringify(body),signal:AbortSignal.timeout(ms)});
  let stage='count';
  try {
    const count=await post('/input_tokens',req,9500);
    if (!count.ok) return stop(count.status===429?429:503,count.status===429?'rate_limited':'cost_check_unavailable',stage,count.status);
    const n=(await count.json()).input_tokens;
    if (!Number.isInteger(n)||n<1) return stop(503,'cost_check_unavailable',stage);
    if (n>inputLimit) return stop(422,'cost_budget','input_limit');
    stage='generate';
    const r=await post('',{...req,store:false,max_output_tokens:outputLimit},42000);
    if (!r.ok) return r.status===429?stop(429,'rate_limited',stage,429):stop(502,'upstream',stage,r.status);
    const raw=await r.json();
    if (raw.status!=='completed') return stop(502,'quality_check','incomplete');
    const message=raw.output?.find(m=>m.type==='message' && m.role==='assistant');
    const parts=message?.content;
    if (!Array.isArray(parts)||!parts.length||parts.some(p=>p.type!=='output_text')) return stop(502,'refused','refusal');
    stage='parse';
    const data=JSON.parse(parts.map(p=>p.text).join(''));
    const u=raw.usage;
    if (!Number.isInteger(u?.input_tokens)||!Number.isInteger(u?.output_tokens)) return stop(502,'upstream','usage');
    return {data,generation:generation(u,inputLimit,outputLimit)};
  } catch(e) {
    return stage==='count'?stop(503,'cost_check_unavailable',stage):stop(502,'upstream',e?.name==='TimeoutError'?'timeout':stage);
  }
}
