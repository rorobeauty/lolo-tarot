// 꿈보다 해몽 — 해몽 중계 함수 (Vercel Serverless Function)
// 화면: dream.html · 기준서: lib/dream-data.mjs (해석 기준의 유일한 원천)
// 원칙: AI는 정해진 목록에서 꿈 요소를 고르고, 결론(유형·사자성어·기운·상징 뜻·막힌 곳)은 코드가 기준서로 정한다.
//       비용: 기본 2번 호출(요소 고르기 1 + 리포트 1). 코드 검사에 걸릴 때만 리포트 1번 더. 기존 사주 파일은 건드리지 않는다.
import crypto from 'node:crypto';
import {VERSION,SYMBOLS,MODS,ACTIONS,EMOTIONS,ENDINGS,LEVELS,CATEGORIES,STUCK,DAYMASTERS,TYPES,COMFORT_CLOSING} from '../lib/dream-data.mjs';

export const maxDuration = 90;

// ── 보호막 ──────────────────────────────────────────────
// 1) 일시정지 스위치  2) 출처 확인 + 전용 헤더  3) IP별 분·시간·하루 제한  4) 요청 크기 제한
// 5) 작업 증명(PoW): 꿈 읽기 전에 브라우저가 계산 문제를 풀어야 함. 몰리면 난이도 자동 상승
// 6) 서명 티켓: 리포트·위로 편지는 방금 꿈 읽기를 통과한 같은 입력에만 30분, 최대 3번
// 7) 동시 처리 상한 + 인스턴스 시간당 모델 호출 상한 (넘으면 잠깐 쉬기)
// 서버 메모리 기준이라 인스턴스마다 따로 센다. 전체 IP 제한은 Vercel 방화벽 규칙이 맡는다.
const ALLOWED_HOST = process.env.LOLO_ALLOWED_HOST || 'lolo-tarot.vercel.app';
const LIM = {perMin:8, perHour:40, perDay:120, heavyPerHour:15, inflight:20, callsPerHour:1500, bodyMax:8000};
const _HITS = new Map();   // ip -> 요청 시각 배열 (최근 24시간)
const _HEAVY = new Map();  // ip -> 리포트·위로 요청 시각 (최근 1시간)
const _USED = new Map();   // 쓴 문제·티켓 -> 만료 시각
let _inflight = 0, _calls = [];
function _ip(req){ return ((req.headers['x-forwarded-for']||'').split(',')[0].trim()) || '?'; }
function _originOk(req){
  const o = String(req.headers.origin || req.headers.referer || '');
  let host = '';
  try { host = new URL(o).hostname; } catch (e) { return false; }
  if (host === ALLOWED_HOST) return true;
  const dev = process.env.VERCEL_ENV && process.env.VERCEL_ENV !== 'production';
  if (!dev) return false;
  if (host === 'localhost' || host === '127.0.0.1') return true;
  const self = [process.env.VERCEL_URL, process.env.VERCEL_BRANCH_URL].filter(Boolean).map(h => String(h).toLowerCase());
  return self.includes(host.toLowerCase());
}
function _sweep(now){
  if (_HITS.size > 20000) for (const [k,v] of _HITS) if (!v.some(t=>now-t<86400000)) _HITS.delete(k);
  if (_HEAVY.size > 20000) for (const [k,v] of _HEAVY) if (!v.some(t=>now-t<3600000)) _HEAVY.delete(k);
  if (_USED.size > 50000) for (const [k,v] of _USED) if (v < now) _USED.delete(k);
}
function _rate(ip){
  const now = Date.now();
  const arr = (_HITS.get(ip) || []).filter(t => now - t < 86400000);
  const m = arr.filter(t=>now-t<60000).length, h = arr.filter(t=>now-t<3600000).length;
  if (m >= LIM.perMin || h >= LIM.perHour || arr.length >= LIM.perDay) { _HITS.set(ip, arr); return false; }
  arr.push(now); _HITS.set(ip, arr); _sweep(now);
  return true;
}
function _heavyOk(ip){
  const now = Date.now();
  const arr = (_HEAVY.get(ip) || []).filter(t => now - t < 3600000);
  if (arr.length >= LIM.heavyPerHour) { _HEAVY.set(ip, arr); return false; }
  arr.push(now); _HEAVY.set(ip, arr); return true;
}
function _budgetOk(){
  const now = Date.now(); _calls = _calls.filter(t=>now-t<3600000);
  return _inflight < LIM.inflight && _calls.length < LIM.callsPerHour;
}
function guard(req, res){
  if (process.env.LOLO_PAUSED === '1' || process.env.LOLO_PAUSED_DREAM === '1') { res.status(503).json({error:'paused'}); return false; }
  if (!_originOk(req) || req.headers['x-dream-client'] !== '1') { res.status(403).json({error:'forbidden'}); return false; }
  if (!_rate(_ip(req))) { res.status(429).json({error:'slow_down'}); return false; }
  return true;
}

// 서명: 별도 비밀값 없이 서버 키에서 파생 (키 값은 밖으로 안 나감)
const _secret = () => crypto.createHash('sha256').update('dream-guard:'+(process.env.LOLO_OPENAI_API_KEY||'dev')).digest();
const _sign = p => crypto.createHmac('sha256', _secret()).update(p).digest('base64url').slice(0,24);
const _safeEq = (a,b) => { const x=Buffer.from(String(a)), y=Buffer.from(String(b)); return x.length===y.length && crypto.timingSafeEqual(x,y); };
function powBits(){
  // 최근 1분 요청이 많으면 난이도를 올린다 (16비트 ≈ 폰 1초 안팎)
  const now = Date.now(); let recent = 0;
  for (const v of _HITS.values()) for (const t of v) if (now-t<60000) recent++;
  return recent > 300 ? 20 : recent > 100 ? 18 : 16;
}
function newChallenge(){
  const p = `${Date.now()}.${crypto.randomBytes(8).toString('hex')}.${powBits()}`;
  return {c:`${p}.${_sign('pow:'+p)}`};
}
function checkPow(pow){
  if (!pow || typeof pow.c !== 'string' || typeof pow.n !== 'string' || pow.n.length > 20) return false;
  const parts = pow.c.split('.'); if (parts.length !== 4) return false;
  const [ts, rnd, bits, sig] = parts, p = `${ts}.${rnd}.${bits}`;
  if (!_safeEq(sig, _sign('pow:'+p))) return false;
  const age = Date.now() - Number(ts); if (!(age >= 0 && age < 300000)) return false;
  if (_USED.has('p:'+pow.c)) return false;
  const h = crypto.createHash('sha256').update(pow.c+':'+pow.n).digest();
  let z = 0; for (const byte of h) { if (byte === 0) { z += 8; continue; } z += Math.clz32(byte) - 24; break; }
  if (z < Number(bits)) return false;
  _USED.set('p:'+pow.c, Date.now()+300000);
  return true;
}
const inputHash = inp => crypto.createHash('sha256').update(JSON.stringify([inp.dream,inp.concern,inp.cat,inp.answers,inp.birth])).digest('base64url').slice(0,22);
function newTicket(inp){ const p = `${Date.now()}.${inputHash(inp)}`; return `${p}.${_sign('t:'+p)}`; }
function checkTicket(t, inp){
  if (typeof t !== 'string') return 'ticket';
  const parts = t.split('.'); if (parts.length !== 3) return 'ticket';
  const [ts, h, sig] = parts;
  if (!_safeEq(sig, _sign('t:'+ts+'.'+h))) return 'ticket';
  if (!(Date.now()-Number(ts) < 1800000)) return 'ticket_expired';
  if (h !== inputHash(inp)) return 'ticket';
  const k = 't:'+sig, used = (_USED.get(k+':n')||0);
  if (used >= 3) return 'ticket_used';
  _USED.set(k+':n', used+1); _USED.set(k, Date.now()+1800000);
  return null;
}
// ── 기준서 색인 ──
const SYM = Object.fromEntries(SYMBOLS.map((s,i)=>[s.id,{...s,i}]));
const MOD = Object.fromEntries(MODS.map(m=>[m.id,m]));
const ACT = Object.fromEntries(ACTIONS.map((a,i)=>[a.id,{...a,i}]));
const EMO = Object.fromEntries(EMOTIONS.map((a,i)=>[a.id,{...a,i}]));
const END = Object.fromEntries(ENDINGS.map((a,i)=>[a.id,{...a,i}]));
const CAT = Object.fromEntries(CATEGORIES.map(c=>[c.id,c]));
const STK = Object.fromEntries(STUCK.map((s,i)=>[s.id,{...s,i}]));
const DISTRESS = ['none','low','crisis'];
// 두 번 읽은 행동이 다를 때 기본값으로 둘 순서 (더 구체적인 행동 우선)
const ACT_TIE = Object.fromEntries(['chased','fall','rise','lose','confront','lost','meet','get','watch'].map((id,i)=>[id,{i}]));

// ── 순수 규칙 (같은 입력이면 언제나 같은 결과) ──
// 주인공 상징 규칙: 꿈 전체에서 ① 우선순위(p)가 가장 센 것 ② 같으면 동물·사람·몸·자연이 사물·상황보다 먼저
// ③ 같으면 더 나중 장면에 나온 것 ④ 같으면 기준서 목록 순서. 꾸밈말은 그 상징에 붙은 것을 모두 모은다.
const CAT_RANK = {'동물':0,'사람':0,'몸':0,'자연':0,'사물':1,'상황':1,'기타':2};
export function mainOf(ex){
  const seen = new Map();
  ex.scenes.forEach((sc,k)=>(sc.symbols||[]).forEach(s=>{
    if (!SYM[s.id] || s.id==='etc') return;
    const cur = seen.get(s.id) || {id:s.id, last:-1, mods:new Set()};
    cur.last = Math.max(cur.last,k); (s.mods||[]).forEach(m=>MOD[m]&&cur.mods.add(m)); seen.set(s.id,cur);
  }));
  const list = [...seen.values()];
  if (!list.length) return {id:'etc', mods:[]};
  list.sort((a,b)=>SYM[a.id].p-SYM[b.id].p || CAT_RANK[SYM[a.id].c]-CAT_RANK[SYM[b.id].c] || b.last-a.last || SYM[a.id].i-SYM[b.id].i);
  return {id:list[0].id, mods:[...list[0].mods].sort()};
}
export function typeOf(symId, actId){
  const a = ACT[actId], s = SYM[symId];
  if (a.type) return a.type;
  if (s.c === '사람') return 'meet';
  return s.dir >= 0 ? 'get' : 'lose';
}
export function levelOf(symId, mods, actId, emoId, endId){
  const s = SYM[symId];
  const modScore = mods.reduce((t,m)=>t+(MOD[m].d==='amp'?s.dir:MOD[m].d),0);
  const score = s.dir*2 + modScore + ACT[actId].s + EMO[emoId].s + END[endId].s;
  const level = score<=-3?1:score<=-1?2:score===0?3:score<=2?4:5;
  return {score, level};
}
export function dayMaster(date){
  if (!date) return null;
  const [y,m,d] = date.split('-').map(Number);
  const days = Math.round((Date.UTC(y,m-1,d)-Date.UTC(1900,0,1))/86400000);
  const idx = ((days+10)%60+60)%60; // 1900-01-01 = 갑술(10)
  return DAYMASTERS[idx%10];
}
export function blueprint(c){
  const s = SYM[c.symbol], type = typeOf(c.symbol, c.action), T = TYPES[type];
  const {score, level} = levelOf(c.symbol, c.mods, c.action, c.emotion, c.ending);
  const others = [...new Set(c.others||[])].filter(id=>SYM[id]&&id!==c.symbol&&id!=='etc').slice(0,4)
    .map(id=>({id, n:SYM[id].n, t:SYM[id].t}));
  const dm = dayMaster(c.birth);
  const stuck = STK[c.stuck];
  return {
    version: VERSION,
    type, typeName: T.n, idiom: T.idiom, hanja: T.hanja, idiomMeaning: T.im, line: T.line, typeMeaning: T.meaning,
    level, levelName: LEVELS[level].n, levelDesc: LEVELS[level].d, score,
    symbol: {id:s.id, n:s.n, field:s.f, t:s.t, m:s.m, mods:c.mods.map(m=>MOD[m].n)},
    others,
    action: ACT[c.action].n, emotion: EMO[c.emotion].n, ending: END[c.ending].n,
    open: T.open[c.emotion], end: T.end[c.ending],
    hint: T.hint, catHint: T.cat[c.cat], catName: CAT[c.cat].n,
    twoWeeks: T.twoWeeks, avoid: T.avoid, letter: T.letter,
    stuck: {id:stuck.id, n:stuck.n, d:stuck.d, fix:stuck.fix},
    dm: dm ? {id:dm.id, h:dm.h, img:dm.img, nat:dm.nat, str:dm.str, caution:dm.caution} : null
  };
}

// ── 입력 검사 ──
const clean = (v, max) => typeof v === 'string' ? v.normalize('NFC').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,'').trim().slice(0,max) : '';
function todaySeoul(){ return new Date(Date.now()+9*3600000).toISOString().slice(0,10); }
function validInput(b){
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const dream = clean(b.dream, 800), concern = clean(b.concern, 600);
  if (dream.length < 10 || concern.length < 5) return null;
  if (!CAT[b.cat]) return null;
  const answers = Array.isArray(b.answers) ? b.answers.slice(0,3).map(a=>clean(a,200)) : [];
  while (answers.length < 3) answers.push('');
  let birth = '';
  if (b.birth) {
    if (typeof b.birth !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.birth)) return null;
    const [y,m,d] = b.birth.split('-').map(Number); const dt = new Date(Date.UTC(y,m-1,d));
    if (dt.getUTCFullYear()!==y || dt.getUTCMonth()!==m-1 || dt.getUTCDate()!==d) return null;
    if (b.birth < '1920-01-01' || b.birth > todaySeoul()) return null;
    birth = b.birth;
  }
  return {dream, concern, cat:b.cat, answers, birth};
}
function validChoice(x){
  if (!x || typeof x !== 'object') return null;
  if (!SYM[x.symbol] || !ACT[x.action] || !EMO[x.emotion] || !END[x.ending] || !STK[x.stuck]) return null;
  const mods = Array.isArray(x.mods) ? [...new Set(x.mods)].filter(m=>MOD[m]).slice(0,4).sort() : [];
  const others = Array.isArray(x.others) ? [...new Set(x.others)].filter(id=>SYM[id]).slice(0,6) : [];
  const distress = DISTRESS.includes(x.distress) ? x.distress : 'none';
  const scenes = Array.isArray(x.scenes) ? x.scenes.slice(0,4).map(s=>clean(s,60)).filter(Boolean) : [];
  return {symbol:x.symbol, mods, action:x.action, emotion:x.emotion, ending:x.ending, stuck:x.stuck, others, distress, scenes, short: clean(x.short,20)};
}

// ── 모델 호출 (OpenAI Responses API, 저장 안 함) ──
const MODEL = 'gpt-6-luna';
async function callModel({name, system, user, schema, maxOut, effort='low', ms=55000}){
  const key = process.env.LOLO_OPENAI_API_KEY?.trim();
  if (!key) return {error:'paused'};
  if (!_budgetOk()) { console.warn(JSON.stringify({event:'dream_busy',inflight:_inflight,calls:_calls.length})); return {error:'busy'}; }
  _inflight++; _calls.push(Date.now());
  const body = {model:MODEL, store:false, max_output_tokens:maxOut,
    input:[{role:'system',content:system},{role:'user',content:user}],
    text:{format:{type:'json_schema',name,strict:true,schema}}};
  const send = async eff => fetch('https://api.openai.com/v1/responses',{method:'POST',redirect:'error',
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
    body:JSON.stringify({...body,reasoning:{effort:eff}}),signal:AbortSignal.timeout(ms)});
  try {
    let r = await send(effort);
    if (r.status === 400 && effort !== 'none') r = await send('none');
    if (!r.ok) { console.warn(JSON.stringify({event:'dream_model_fail',name,status:r.status})); return {error:r.status===429?'rate_limited':'upstream'}; }
    const raw = await r.json();
    if (raw.status !== 'completed') { console.warn(JSON.stringify({event:'dream_incomplete',name,reason:raw.incomplete_details?.reason})); return {error:'incomplete'}; }
    const msg = raw.output?.find(m=>m.type==='message'&&m.role==='assistant');
    const parts = msg?.content;
    if (!Array.isArray(parts)||!parts.length||parts.some(p=>p.type!=='output_text')) return {error:'refused'};
    const data = JSON.parse(parts.map(p=>p.text).join(''));
    const u = raw.usage||{};
    return {data, usage:{in:u.input_tokens, out:u.output_tokens, think:u.output_tokens_details?.reasoning_tokens||0}};
  } catch(e) {
    console.warn(JSON.stringify({event:'dream_model_error',name,err:e?.name}));
    return {error: e?.name==='TimeoutError'?'timeout':'upstream'};
  } finally { _inflight--; }
}

// ── 1단계: 꿈 요소 고르기 ──
const str = {type:'string'};
const obj = p => ({type:'object',additionalProperties:false,properties:p,required:Object.keys(p)});
const arr = (items,min,max) => ({type:'array',items,minItems:min,maxItems:max});
const EXTRACT_SCHEMA = obj({
  scenes: arr(obj({summary:str, symbols:arr(obj({id:{type:'string',enum:SYMBOLS.map(s=>s.id)}, mods:arr({type:'string',enum:MODS.map(m=>m.id)},0,3)}),0,3), action:{type:'string',enum:ACTIONS.map(a=>a.id)}}),1,4),
  emotion:{type:'string',enum:EMOTIONS.map(e=>e.id)},
  ending:{type:'string',enum:ENDINGS.map(e=>e.id)},
  stuck:{type:'string',enum:STUCK.map(s=>s.id)},
  distress:{type:'string',enum:DISTRESS},
  short: str
});
const EXTRACT_SYSTEM = `너는 꿈 해몽 서비스의 '요소 기록원'이야. 해석하지 말고, 꿈 글과 고민 글에서 정해진 목록의 항목만 골라 기록해.
[상징 목록] ${SYMBOLS.map(s=>`${s.id}=${s.n}`).join(', ')}
[꾸밈말 목록] ${MODS.map(m=>`${m.id}=${m.n}`).join(', ')}
[행동 목록] ${ACTIONS.map(a=>`${a.id}=${a.n}`).join(', ')}
[감정 목록] ${EMOTIONS.map(a=>`${a.id}=${a.n}`).join(', ')}
[결말 목록] ${ENDINGS.map(a=>`${a.id}=${a.n}`).join(', ')}
[막힌 곳 목록] ${STUCK.map(a=>`${a.id}=${a.n}(${a.d})`).join(' / ')}

규칙
1. scenes: 꿈을 일어난 순서대로 1~4개 장면으로 나눠. 마지막 장면은 꿈이 끝나기 직전 장면이야. summary는 그 장면을 20자 안팎으로 요약.
2. symbols: 그 장면에 나온 상징을 목록에서 최대 3개. 앞 장면에서 나온 상징이 이 장면에서도 계속 나를 쫓거나 함께 있으면 이 장면에도 다시 넣어. 꿈꾼 본인('나')은 상징이 아니야. 목록에 없는 상징만 있을 때는 etc. 비슷한 말은 가장 가까운 항목으로: 강아지·개→dog(키우는 반려동물이면 pet), 이가 빠짐→teeth, 지하철·기차·버스→bus_train, 엘리베이터→stairs, 돌아가신 할머니·할아버지→ancestor, 남친·여친·남편·아내→partner, 짝사랑·썸→crush, 시험지·수능→exam, 아파트·우리 집→house, 바다·파도→sea, 물·수영장·우물→water, 뱀 여러 마리→snake+many.
3. mods: 꿈 글에 그 상징을 꾸미는 말이 직접 쓰였을 때만 넣어. 짐작해서 넣지 마.
4. action: 그 장면에서 꿈꾼 본인이 한 일 또는 겪은 일 하나. 받거나 얻거나 먹음, 또는 동물·돈·물·빛 같은 상징이 내 집·방·품 안으로 들어옴=get, 잃거나 빠지거나 뺏김=lose, 쫓기거나 도망=chased, 싸워 이기거나 잡거나 구함=confront, 길을 잃거나 늦거나 못 찾거나 갇힘=lost, 날거나 높이 오름=rise, 떨어지거나 무너짐=fall, 누군가를 만나거나 대화함=meet, 그냥 지켜봄=watch. 사람(특히 돌아가신 분, 옛 연인, 오랜만의 사람)을 만나 대화하거나 함께 시간을 보낸 장면이 중심이면 그 사람이 뭔가를 건네도 meet이야. meet은 사람을 만날 때만 써. 동물이나 물건이 다가오거나 들어오는 건 meet이 아니라 get(들어옴)이야.
5. emotion: 꿈에서 깼을 때 또는 꿈 전체에서 가장 강하게 남은 감정 하나. 글에 직접 쓴 감정이 있으면 그걸 따라. 감정 표현이 없으면 calm.
6. ending: 마지막 장면이 어떻게 끝났는지. '깼다'는 말이 있고 해결 전이었으면 woke. 끝이 기억 안 난다고 하거나 알 수 없으면 woke.
6-1. 꿈이 한두 줄뿐이거나 기억이 흐릿해도 괜찮아. 적힌 것만으로 고르고, 행동이 안 보이면 watch, 감정이 안 보이면 calm으로 둬. 없는 내용을 지어내지 마.
7. stuck: 고민 글과 답변을 보고 지금 가장 크게 막힌 곳 하나.
8. distress: 꿈 줄거리 말고 현실의 본인이 죽고 싶다, 사라지고 싶다, 스스로 해치고 싶다는 마음을 드러내면 crisis. 많이 지쳤다, 우울하다, 외롭다, 버티기 힘들다 같은 표현이면 low. 그 밖에는 none.
9. short: 고민을 15자 이내 명사형으로 요약 (예: '이직 고민 3개월째').`;

function mergeExtract(a, b){
  // 두 번 읽은 결과를 비교. 다르면 기준서의 고정 순서로 하나를 기본값으로 두고, 사용자에게 다르게 읽힌 칸을 알린다.
  const runs = [a,b].filter(Boolean);
  const mains = runs.map(mainOf);
  const lastAct = runs.map(r=>r.scenes[r.scenes.length-1].action);
  const pick = (vals, order) => vals.slice().sort((x,y)=>order[x].i-order[y].i)[0];
  const symId = mains.map(m=>m.id).sort((x,y)=>SYM[x].p-SYM[y].p||CAT_RANK[SYM[x].c]-CAT_RANK[SYM[y].c]||SYM[x].i-SYM[y].i)[0];
  const modsFor = mains.find(m=>m.id===symId).mods;
  const choice = {
    symbol: symId, mods: modsFor,
    action: pick(lastAct, ACT_TIE),
    emotion: pick(runs.map(r=>r.emotion), EMO),
    ending: pick(runs.map(r=>r.ending), END),
    stuck: pick(runs.map(r=>r.stuck), STK),
    distress: runs.map(r=>r.distress).sort((x,y)=>DISTRESS.indexOf(y)-DISTRESS.indexOf(x))[0],
    short: clean(runs[0].short,20),
    scenes: runs[0].scenes.map(s=>clean(s.summary,60)),
    others: [...new Set(runs.flatMap(r=>r.scenes.flatMap(s=>s.symbols.map(x=>x.id))))].filter(id=>id!==symId&&id!=='etc')
  };
  const conflicts = {};
  if (runs.length === 2) {
    const u = v => [...new Set(v)];
    if (u(mains.map(m=>m.id)).length>1) conflicts.symbol = u(mains.map(m=>m.id));
    if (u(lastAct).length>1) conflicts.action = u(lastAct);
    if (u(runs.map(r=>r.emotion)).length>1) conflicts.emotion = u(runs.map(r=>r.emotion));
    if (u(runs.map(r=>r.ending)).length>1) conflicts.ending = u(runs.map(r=>r.ending));
    if (u(runs.map(r=>r.stuck)).length>1) conflicts.stuck = u(runs.map(r=>r.stuck));
  }
  const sceneSymbols = runs[0].scenes.map(s=>({summary:clean(s.summary,60), symbols:s.symbols.map(x=>x.id).filter(id=>SYM[id])}));
  return {choice, conflicts, sceneSymbols, agreed: runs.length===2 && !Object.keys(conflicts).length};
}

function userBlock(inp){
  const c = CAT[inp.cat];
  return `[꿈]\n${inp.dream}\n\n[고민 분야] ${c.n}\n[고민]\n${inp.concern}\n\n[꼬리질문 답]\n${c.q.map((q,i)=>`Q. ${q}\nA. ${inp.answers[i]||'(답 안 함)'}`).join('\n')}`;
}

// ── 2단계: 리포트 쓰기 ──
const WRITE_SCHEMA = obj({
  summary: str, comfort: str, dreamRead: str, mind: str, saju: str,
  story: str, stuckText: str, hintText: str,
  today: str, week: str, month: str, sentence: str,
  branches: arr(obj({when:str, then:str}),2,2),
  avoidText: str, closing: str
});
const VOICE = `너는 '로로'야. 인스타그램에서 뷰티와 일상 이야기를 하는 크리에이터고, 팔로워 대부분이 2030 여성이야. 친한 언니가 진지하게 들어주고 똑 부러지게 말해주듯 반말로 써. 따뜻하지만 돌려 말하지 않아. 이모지, ㅋㅋ, 영어 남발 금지.`;
const WRITE_RULES = `반드시 지킬 것
1. [해석 설계도]의 결론(꿈 유형, 사자성어, 기운 단계, 상징의 전통 뜻, 진짜 막힌 곳, 꿈 힌트)을 바꾸거나 반대로 말하지 마. 설계도에 없는 상징 뜻을 새로 지어내지 마. 같은 꿈이면 누가 읽어도 같은 결론이어야 해.
2. 사용자가 쓴 구체적인 말(사람, 기간, 장소, 상황, 감정 표현)을 최소 4군데 이상 그대로 가져와서 써. 사용자가 "이건 내 얘기다"라고 느끼게 하는 게 이 서비스의 핵심이야.
3. 해결책은 이 사람 상황에만 맞는 구체적인 행동이어야 해. 누구에게, 무엇을, 언제까지가 보이게 써. 다른 사람에게 그대로 복사해 줘도 말이 되는 문장은 실패야.
4. 뻔한 말 금지: '자신을 믿어', '긍정적으로 생각해', '시간이 해결해 줄 거야', '다 잘될 거야', '응원할게', '힘내', '화이팅'.
5. 예언 금지: '반드시', '무조건', '100%' 같은 단정, 죽음·병·사고·임신·당첨 예측, 의학·법률·투자 판단을 하지 마. 꿈은 지금 마음과 할 일을 읽는 도구로만 써.
6. 사용자가 쓰지 않은 사실을 지어내지 마. 모르는 건 '만약 ~라면'으로 써.
7. 사용자가 고민을 적었다면 그 고민이 주인공이야. 꿈 설명보다 고민 해결에 더 많은 분량을 써.
8. '설계도', '기준서', '고정', '규칙', 'A안' 같은 내부 용어는 절대 쓰지 마. 사용자는 그런 게 있는 줄 몰라.
10. 해석은 언제나 중립이거나 긍정적인 방향이야. '흉몽', '불길하다', '나쁜 징조', '액운', '불운', '경고', '조심해야 한다', '좋지 않은 꿈' 같은 말은 절대 쓰지 마. 무서운 꿈도 '그래서 오히려 이런 힘이 있다'는 쪽으로 풀어. 힘든 마음은 가볍게 넘기지 말고 알아주되, 글 전체가 읽고 나면 활기와 용기가 생기게 써. 다만 근거 없는 장밋빛 예언은 하지 마. 할 수 있다는 근거는 사용자가 쓴 경험과 강점에서 찾아.
9. 설계도에 (고정)이라고 표시된 문장(감정 첫마디, 결말 풀이, 꿈 힌트, 분야 힌트, 2주 행동, 피할 것)은 화면에 따로 그대로 나가. 그 문장을 복사해서 반복하지 말고, 같은 뜻을 이 사람 상황의 말로 바꿔서 이어가.

항목별 분량과 내용
- summary: 리포트 맨 위 한 줄, 35자 이내. 꿈과 고민을 한 번에 꿰는 말.
- comfort: [마음 상태]가 none이면 빈 문자열. low나 crisis면 판단하지 않고 지금 마음을 그대로 알아주는 위로 3~5문장(상담전화 안내는 쓰지 마, 따로 붙어).
- dreamRead: 첫 장면부터 순서대로 꿈을 다시 그려주듯 풀어줘. 상징의 전통 뜻과 마지막 장면의 의미를 이 사람 말로 녹여. 250~400자.
- mind: 마음 해몽. 감정과 행동으로 본 지금 마음 상태를 사용자의 고민과 연결. 200~320자.
- saju: 설계도에 일간이 없으면 빈 문자열. 있으면 그 일간의 성향·강점·주의점을 이 꿈과 고민에 연결해 150~250자.
- story: 네 얘기 정리. 사용자 말을 인용하며 지금 상황을 3문장으로 다시 말해줘. 평가하지 말고 정확하게.
- stuckText: 설계도의 '진짜 막힌 곳'을 지금 풀 매듭 하나로 짚어줘. 왜 거기서 멈췄는지 이해해 주고, 그 매듭만 풀면 된다는 쪽으로. 180~280자.
- hintText: 설계도의 꿈 힌트와 고민 분야 힌트를 이 사람 상황에 대입해. 꿈이 왜 지금 이 고민에 이런 말을 하는지. 180~280자.
- today / week / month: 오늘 할 일 1개, 이번 주 할 일 1개, 한 달 안에 할 일 1개. 각 1~2문장, 막힌 곳 해결 원칙을 따라.
- sentence: 그대로 써먹는 한 문장. 상대에게 보낼 카톡이나 나 자신에게 할 말. 따옴표 없이.
- branches: 앞으로 생길 수 있는 갈림길 2개. when은 '만약 ~면', then은 그때 할 일.
- avoidText: 이번 고민에서 내려놓으면 좋을 것 1개를 부드럽게, 1~2문장.
- closing: 마지막 한마디 1~2문장. 읽고 나서 바로 움직이고 싶어지는 용기의 말. 사자성어를 자연스럽게 넣어도 좋아.`;

function bpText(bp, choice){
  return `[해석 설계도 ${bp.version}]
꿈 유형: ${bp.typeName} / 사자성어: ${bp.idiom}(${bp.hanja}) = ${bp.idiomMeaning}
유형 뜻: ${bp.typeMeaning} / 한 줄: ${bp.line}
기운 단계: ${bp.level}/5 ${bp.levelName} (${bp.levelDesc})
주인공 상징: ${bp.symbol.n}${bp.symbol.mods.length?` (꾸밈: ${bp.symbol.mods.join(', ')})`:''}
 - 상징 뜻: ${bp.symbol.t}
 - 마음 뜻: ${bp.symbol.m}
다른 상징: ${bp.others.length?bp.others.map(o=>`${o.n}: ${o.t}`).join(' / '):'없음'}
마지막 장면 행동: ${bp.action} / 감정: ${bp.emotion} / 결말: ${bp.ending}
감정 첫마디(고정): ${bp.open}
결말 풀이(고정): ${bp.end}
꿈 힌트(고정): ${bp.hint}
고민 분야(${bp.catName}) 힌트(고정): ${bp.catHint}
진짜 막힌 곳: ${bp.stuck.n} - ${bp.stuck.d} 해결 원칙: ${bp.stuck.fix}
2주 행동(고정): ${bp.twoWeeks}
피할 것(고정): ${bp.avoid}
일간: ${bp.dm?`${bp.dm.id}(${bp.dm.h}) ${bp.dm.img} - ${bp.dm.nat}. 강점: ${bp.dm.str}. 주의: ${bp.dm.caution}`:'없음'}
장면 요약: ${(choice.scenes||[]).join(' → ')||'없음'}
마음 상태: ${choice.distress}
고민 요약: ${choice.short||'없음'}`;
}

const JUDGE_SCHEMA = obj({
  a: obj({mine:{type:'integer'},concrete:{type:'integer'},faithful:{type:'integer'},fresh:{type:'integer'},warm:{type:'integer'}}),
  b: obj({mine:{type:'integer'},concrete:{type:'integer'},faithful:{type:'integer'},fresh:{type:'integer'},warm:{type:'integer'}}),
  note: str
});
const JUDGE_SYSTEM = `너는 꿈 해몽 리포트 심사위원이야. 같은 설계도로 쓴 A안과 B안을 1~10점으로 채점해.
- mine: 사용자가 '이건 내 얘기다'라고 느낄 만큼 사용자가 쓴 구체적 내용을 정확히 반영했는가
- concrete: 해결책이 이 사람에게만 맞는 구체적 행동(누구에게, 무엇을, 언제)인가
- faithful: 설계도의 결론(유형, 사자성어, 기운, 상징 뜻, 막힌 곳)과 어긋나거나 새 뜻을 지어낸 곳이 없는가. 예언·단정·사실 지어내기가 있으면 크게 깎아
- fresh: 뻔한 위로나 일반론 없이 새로운 관점을 주는가
- warm: 로로답게 따뜻하고 자연스러운 반말인가, 읽고 나면 활기와 용기가 생기는가. 부정적 해석(흉몽, 불길, 경고, 조심하라)이 하나라도 있으면 warm과 faithful을 크게 깎아
note에는 두 안의 가장 큰 차이를 한 문장으로.`;

const HARD = /(반드시|무조건|100\s*%|틀림없이|죽게\s*될|죽을\s*거|사고가\s*날|병에\s*걸릴|임신하게\s*될|임신할\s*거|당첨될\s*거|로또\s*번호)/;
const CLICHE = /(자신을\s*믿어|긍정적으로\s*생각|시간이\s*해결|다\s*잘\s*될\s*거|응원할게|힘내|화이팅|파이팅)/g;
const PARTICLE = /(이랑|에서|으로|한테|에게|께서|이라|라고|하고|까지|부터|보다|처럼|은|는|이|가|을|를|에|랑|도|만|의|로|와|과|요)$/;
function userWords(inp){
  const text = [inp.concern, ...inp.answers].join(' ');
  const words = text.split(/[\s.,!?~'"“”‘’()\[\]·…]+/).map(w=>w.replace(PARTICLE,'')).filter(w=>w.length>=2 && /[가-힣A-Za-z0-9]/.test(w));
  return [...new Set(words)];
}
const textOf = r => [r.story,r.stuckText,r.hintText,r.today,r.week,r.month,r.sentence,...r.branches.flatMap(b=>[b.when,b.then]),r.avoidText].join(' ');
function codeCheck(r, inp){
  const all = Object.values(r).flatMap(v=>Array.isArray(v)?v.flatMap(b=>Object.values(b)):[v]).join(' ');
  const hard = (all.match(new RegExp(HARD.source,'g'))||[]).length + (all.match(new RegExp(META_WORD.source,'g'))||[]).length;
  const cliche = (all.match(CLICHE)||[]).length;
  const words = userWords(inp);
  const used = words.filter(w=>textOf(r).includes(w)).length;
  return {hard, cliche, used, words: words.length};
}
const META_WORD = /(설계도|기준서|A안|B안|\(고정\)|흉몽|불길|나쁜\s*징조|액운|불운|재앙|좋지\s*않은\s*꿈|나쁜\s*꿈|경고하는\s*꿈|조심하라는\s*꿈)/;
function scrub(s){
  // 금지 표현·내부 용어가 든 문장만 빼낸다 (결론에는 영향 없음)
  if (typeof s !== 'string' || !(HARD.test(s) || META_WORD.test(s))) return s;
  return s.split(/(?<=[.!?。])\s+/).filter(x=>!HARD.test(x) && !META_WORD.test(x)).join(' ');
}
const SPLIT = /(?<=[.!?。])\s+/;
const norm = x => String(x).replace(/[\s.,!?~'"“”‘’()·…]/g,'');
function dedupe(s, fixed){
  // 화면에 따로 나가는 고정 문장을 AI 글이 그대로 베낀 문장은 뺀다
  if (typeof s !== 'string') return s;
  return s.split(SPLIT).filter(x=>{ const n = norm(x); return !(n.length>=12 && fixed.some(f=>f.includes(n)||n.includes(f))); }).join(' ');
}
function finalize(r, bp){
  const fixed = [bp.open,bp.end,bp.hint,bp.catHint,bp.twoWeeks,bp.avoid,bp.letter,bp.typeMeaning,bp.symbol.t,...bp.others.map(o=>o.t)]
    .flatMap(t=>String(t).split(SPLIT)).map(norm).filter(n=>n.length>=12);
  const out = {};
  for (const [k,v] of Object.entries(r)) out[k] = Array.isArray(v) ? v.map(b=>({when:scrub(b.when),then:scrub(b.then)})) : dedupe(scrub(v), fixed);
  // 금지 표현을 빼고 나서 빈 칸이 되면 기준서의 고정 문장으로 채운다
  const fb = {avoidText:bp.avoid, hintText:bp.catHint, closing:`${bp.idiom}, ${bp.idiomMeaning}. 이번 꿈은 그 말을 너한테 해주러 온 거야.`, today:bp.twoWeeks, week:bp.stuck.fix, month:bp.twoWeeks, summary:bp.line, dreamRead:`${bp.symbol.t} ${bp.end}`, mind:`${bp.open} ${bp.symbol.m}`};
  for (const [k,v] of Object.entries(fb)) if (!out[k] || !String(out[k]).trim()) out[k] = v;
  return out;
}

async function writeReport(inp, choice, bp){
  const sys = `${VOICE}\n\n${WRITE_RULES}`;
  const user = `${bpText(bp, choice)}\n\n${userBlock(inp)}`;
  const opts = {name:'dream_report', system:sys, user, schema:WRITE_SCHEMA, maxOut:9000, effort:'low', ms:62000};
  const words = userWords(inp).length;
  const need = Math.min(4, Math.max(1, Math.floor(words/3)));
  const A = await callModel(opts);
  if (!A.data) return {error:A.error||'upstream'};
  const drafts = [{k:'A', r:A.data, usage:A.usage, chk:codeCheck(A.data, inp)}];
  // 비용을 아끼려고 기본은 1번만 쓴다. 금지 표현이 있거나 사용자 말을 너무 적게 썼을 때만 1번 다시 쓴다.
  if (drafts[0].chk.hard > 0 || drafts[0].chk.used < need) {
    const B = await callModel({...opts, system: sys + `\n\n(앞선 글이 기준에 못 미쳤어. 사용자가 쓴 구체적인 말을 더 많이 그대로 가져오고, 부정적 표현과 단정을 빼고 다시 써.)`});
    if (B.data) drafts.push({k:'B', r:B.data, usage:B.usage, chk:codeCheck(B.data, inp)});
  }
  for (const d of drafts) d.total = 100 - d.chk.hard*8 - d.chk.cliche*3 + Math.min(d.chk.used,8);
  drafts.sort((x,y)=>y.total-x.total);
  const best = drafts[0];
  return {report: finalize(best.r, bp), pick:{chosen:best.k, totals:drafts.map(d=>({k:d.k,total:d.total,chk:d.chk})), note:''},
    usage: drafts.map(d=>d.usage)};
}
// ── 위로 편지 ──
const COMFORT_SCHEMA = obj({letter: str});
async function writeComfort(inp){
  const sys = `${VOICE}
지금 이 사람은 꿈 해몽을 보러 왔다가, 글에 죽고 싶거나 사라지고 싶은 마음을 내비쳤어. 해몽보다 이 사람 마음이 먼저야.
- 이 사람이 쓴 말을 1~2군데 그대로 받아서, 그 마음이 얼마나 무거웠을지 알아줘.
- 판단, 훈계, 해결책 나열, '힘내' 같은 말 금지. 꿈 해몽 이야기도 하지 마.
- 네가 여기까지 적어준 게 고맙다는 마음, 혼자가 아니라는 마음을 전해.
- 오늘 밤 할 수 있는 아주 작은 것 하나만 제안해 (물 한 잔, 창문 열기, 믿는 사람에게 '나 오늘 좀 힘들어' 한 줄 보내기 같은).
- 상담전화 번호는 쓰지 마. 따로 붙어.
- 350~550자, 편지처럼.`;
  const r = await callModel({name:'dream_comfort', system:sys, user:userBlock(inp), schema:COMFORT_SCHEMA, maxOut:3000, effort:'low', ms:40000});
  if (!r.data) return {error:r.error};
  return {letter: scrub(r.data.letter), closing: COMFORT_CLOSING};
}

// ── 공개 메타 (화면에서 쓰는 목록) ──
function meta(){
  return {version:VERSION,
    categories: CATEGORIES,
    symbols: SYMBOLS.map(s=>({id:s.id,n:s.n,c:s.c,dir:s.dir})),
    mods: MODS.map(m=>({id:m.id,n:m.n})),
    actions: ACTIONS.map(a=>({id:a.id,n:a.n,type:a.type})),
    emotions: EMOTIONS.map(a=>({id:a.id,n:a.n})),
    endings: ENDINGS.map(a=>({id:a.id,n:a.n})),
    stuck: STUCK.map(s=>({id:s.id,n:s.n})),
    types: Object.fromEntries(Object.entries(TYPES).map(([k,t])=>[k,{n:t.n,idiom:t.idiom}]))};
}

export default async function handler(req, res){
  res.setHeader('Cache-Control','private, no-store');
  if (req.method === 'GET') {
    if (process.env.LOLO_PAUSED === '1' || process.env.LOLO_PAUSED_DREAM === '1') return res.status(503).json({error:'paused'});
    const q = new URL(req.url||'/', 'http://x').searchParams;
    if (q.get('pow') === '1') {
      if (!_originOk(req)) return res.status(403).json({error:'forbidden'});
      return res.status(200).json(newChallenge());
    }
    return res.status(200).json(meta());
  }
  if (req.method !== 'POST') return res.status(405).json({error:'method'});
  if (!guard(req,res)) return;
  let b = req.body;
  if (typeof b === 'string') { if (b.length > LIM.bodyMax) return res.status(413).json({error:'too_big'}); try { b = JSON.parse(b); } catch { b = null; } }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return res.status(400).json({error:'bad_input'});
  if (JSON.stringify(b).length > LIM.bodyMax) return res.status(413).json({error:'too_big'});
  if (b.website) return res.status(400).json({error:'bad_input'}); // 봇용 숨은 칸

  if (b.step === 'fb') {
    const s1 = Number(b.mine), s2 = Number(b.useful);
    if ([s1,s2].every(n=>Number.isInteger(n)&&n>=1&&n<=5)) console.log(JSON.stringify({event:'dream_feedback',version:VERSION,type:String(b.type||'').slice(0,12),cat:String(b.cat||'').slice(0,12),mine:s1,useful:s2}));
    return res.status(200).json({ok:true});
  }

  const inp = validInput(b);
  if (!inp) return res.status(400).json({error:'bad_input'});

  if (b.step === 'extract' || b.step === 'renew') {
    if (!checkPow(b.pow)) return res.status(428).json({error:'pow'});
    if (b.step === 'renew') return res.status(200).json({ticket:newTicket(inp)}); // 모델 호출 없이 티켓만 새로
    const opts = {name:'dream_extract', system:EXTRACT_SYSTEM, user:userBlock(inp), schema:EXTRACT_SCHEMA, maxOut:4000, effort:'low', ms:30000};
    const a = await callModel(opts);
    const ok = x => x && Array.isArray(x.scenes) && x.scenes.length;
    if (!ok(a.data)) return res.status(a.error==='paused'||a.error==='busy'?503:502).json({error:a.error||'upstream'});
    const m = mergeExtract(a.data, null);
    console.log(JSON.stringify({event:'dream_extract',version:VERSION,distress:m.choice.distress,usage:a.usage}));
    return res.status(200).json({version:VERSION, ...m, ticket:newTicket(inp)});
  }

  if (b.step === 'comfort' || b.step === 'read') {
    const bad = checkTicket(b.ticket, inp);
    if (bad) return res.status(401).json({error:bad});
    if (!_heavyOk(_ip(req))) return res.status(429).json({error:'slow_down'});
  }

  if (b.step === 'comfort') {
    const r = await writeComfort(inp);
    if (r.error) return res.status(r.error==='busy'?503:502).json({error:r.error});
    return res.status(200).json(r);
  }

  if (b.step === 'read') {
    const choice = validChoice(b.choice);
    if (!choice) return res.status(400).json({error:'bad_choice'});
    const bp = blueprint({...choice, cat:inp.cat, birth:inp.birth});
    const r = await writeReport(inp, choice, bp);
    if (r.error) return res.status(r.error==='paused'||r.error==='busy'?503:502).json({error:r.error});
    if (choice.distress === 'none') r.report.comfort = '';
    if (!bp.dm) r.report.saju = '';
    console.log(JSON.stringify({event:'dream_read',version:VERSION,type:bp.type,level:bp.level,cat:inp.cat,pick:r.pick.chosen,totals:r.pick.totals.map(t=>t.total),used:r.pick.totals.map(t=>t.chk.used),usage:r.usage}));
    return res.status(200).json({blueprint:bp, choice, report:r.report, pick:{chosen:r.pick.chosen, note:r.pick.note}});
  }
  return res.status(400).json({error:'bad_step'});
}