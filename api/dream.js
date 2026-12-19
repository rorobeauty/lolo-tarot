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

// ── 간단 명리 계산: 일주 · 세운 · 월운의 십성 (생일 날짜만 쓰므로 월주·시주는 보지 않음) ──
const STEMS = ['갑','을','병','정','무','기','경','신','임','계'];
const STEM_H = ['甲','乙','丙','丁','戊','己','庚','辛','壬','癸'];
const BRANCHES = ['자','축','인','묘','진','사','오','미','신','유','술','해'];
const BRANCH_H = ['子','丑','寅','卯','辰','巳','午','未','申','酉','戌','亥'];
const BRANCH_MAIN = [9,5,0,1,4,2,3,5,6,7,4,8]; // 지지 본기 천간
const EL = ['목','목','화','화','토','토','금','금','수','수'];
const TEN = {
  '비견':'내 힘과 독립. 남에게 기대기보다 스스로 정하고 밀고 가는 기운',
  '겁재':'경쟁과 추진력. 남과 비교되거나 가진 걸 나누게 되고, 승부욕이 붙는 기운',
  '식신':'꾸준한 실력과 결과물. 하던 걸 깊게 파서 성과물로 만드는 기운',
  '상관':'표현과 변화. 기존 틀을 깨고 말과 아이디어로 새 길을 내는 기운',
  '편재':'기회와 활동 범위. 밖으로 넓게 움직이며 큰 판을 잡는 현실 기운',
  '정재':'꾸준한 수입과 관리. 월급, 생활 안정, 현실 계산의 기운',
  '편관':'압박과 도전. 버거운 과제나 강한 평가를 통과하며 커지는 기운',
  '정관':'조직과 인정. 소속, 직함, 규칙 안에서 자리를 잡는 기운',
  '편인':'특별한 공부와 전문성. 남들과 다른 분야를 깊게 파고드는 기운',
  '정인':'배움과 지원. 학업, 자격, 문서, 윗사람의 도움이 들어오는 기운'
};
function tenGod(me, other){
  const e = i => Math.floor(i/2), d = (e(other) - e(me) + 5) % 5, same = (me%2)===(other%2);
  return [['비견','겁재'],['식신','상관'],['편재','정재'],['편관','정관'],['편인','정인']][d][same?0:1];
}
// 절기 시작일(대략): 소한 1/6 입춘 2/4 경칩 3/6 청명 4/5 입하 5/6 망종 6/6 소서 7/7 입추 8/8 백로 9/8 한로 10/8 입동 11/7 대설 12/7
const TERM_DAY = [6,4,6,5,6,6,7,8,8,8,7,7];
export function sajuFlow(birth, now = new Date()){
  if (!birth) return null;
  const [y,m,d] = birth.split('-').map(Number);
  const days = Math.round((Date.UTC(y,m-1,d)-Date.UTC(1900,0,1))/86400000);
  const idx = ((days+10)%60+60)%60, ds = idx%10, db = idx%12;
  const k = new Date(now.getTime() + 9*3600000); // 한국 시간
  const ky = k.getUTCFullYear(), km = k.getUTCMonth()+1, kd = k.getUTCDate();
  const sajuYear = (km < 2 || (km === 2 && kd < 4)) ? ky - 1 : ky;
  const yearOf = Y => { const s = ((Y-4)%10+10)%10, b = ((Y-4)%12+12)%12; return {Y, s, b}; };
  const cur = yearOf(sajuYear), nxt = yearOf(sajuYear+1);
  // 월지: 절기 지났으면 이번 달, 아니면 지난달 기준. 인월(1)=양력 2월
  const mb = ((km + (kd >= TERM_DAY[km-1] ? 0 : -1)) % 12 + 12) % 12; // 1월(절기 후)=축(1), 2월=인(2) ... 12월=자(0)
  const firstStem = [2,4,6,8,0][cur.s % 5]; // 갑기년 병인월 ...
  const ms = (firstStem + ((mb - 2 + 12) % 12)) % 10;
  const pillar = (s,b) => ({gz: STEMS[s]+BRANCHES[b], h: STEM_H[s]+BRANCH_H[b], stemGod: tenGod(ds, s), branchGod: tenGod(ds, BRANCH_MAIN[b])});
  const add = p => ({...p, stemMeaning: TEN[p.stemGod], branchMeaning: TEN[p.branchGod]});
  return {
    day: {gz: STEMS[ds]+BRANCHES[db], h: STEM_H[ds]+BRANCH_H[db], stem: STEMS[ds], el: EL[ds], branchGod: tenGod(ds, BRANCH_MAIN[db])},
    year: {label: `${cur.Y}년`, ...add(pillar(cur.s, cur.b))},
    next: {label: `${nxt.Y}년`, ...add(pillar(nxt.s, nxt.b))},
    month: {label: '이번 달', ...add(pillar(ms, mb))}
  };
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
    type, typeName: T.n, ...((type === 'get' && c.cat === 'family') ? {idiom:'가화만사성', hanja:'家和萬事成', idiomMeaning:'집안이 화목하면 모든 일이 잘 풀린다'} : {idiom: T.idiom, hanja: T.hanja, idiomMeaning: T.im}), line: T.line, typeMeaning: T.meaning,
    level, levelName: LEVELS[level].n, levelDesc: LEVELS[level].d, score,
    symbol: {id:s.id, n:s.n, field:s.f, t:s.t, m:s.m, mods:c.mods.map(m=>MOD[m].n)},
    others,
    action: ACT[c.action].n, emotion: EMO[c.emotion].n, ending: END[c.ending].n,
    open: T.open[c.emotion], end: T.end[c.ending],
    hint: T.hint, catHint: T.cat[c.cat], catName: CAT[c.cat].n, cat: c.cat,
    twoWeeks: T.twoWeeks, avoid: T.avoid, letter: T.letter,
    stuck: {id:stuck.id, n:stuck.n, d:stuck.d, fix:stuck.fix},
    dm: dm ? {id:dm.id, h:dm.h, img:dm.img, nat:dm.nat, str:dm.str, caution:dm.caution} : null,
    flow: sajuFlow(c.birth, c.now)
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
// 리포트 작성·교정 모델: 2026-12-19 로로 결정으로 비용 때문에 Luna 유지(null이면 기본 MODEL, 초안 2개 병렬)
const REPORT_MODEL = null;
// 품질 실험용: 비밀 헤더가 맞을 때만 상위 모델로 리포트 작성(일반 사용자는 항상 MODEL)
const LAB_HASH = 'c8a2c8b51beec688506b7444678ccd7e64666f42b24a15792517a84fa723ded2';
const LAB_MODELS = ['gpt-6-luna','gpt-6.1-terra','gpt-6.2-sol','gpt-6.3-astra'];
function labModel(req){ const v = String(req.headers['x-dream-lab']||''); const [tok, m] = v.split(':'); if (!tok || !LAB_MODELS.includes(m)) return null; return crypto.createHash('sha256').update(tok).digest('hex') === LAB_HASH ? m : null; }
async function callModel({name, system, user, schema, maxOut, effort='low', ms=55000, model=MODEL}){
  const key = process.env.LOLO_OPENAI_API_KEY?.trim();
  if (!key) return {error:'paused'};
  if (!_budgetOk()) { console.warn(JSON.stringify({event:'dream_busy',inflight:_inflight,calls:_calls.length})); return {error:'busy'}; }
  _inflight++; _calls.push(Date.now());
  const body = {model, store:false, max_output_tokens:maxOut,
    input:[{role:'developer',content:[{type:'input_text',text:system,prompt_cache_breakpoint:{mode:'explicit'}}]},{role:'user',content:user}],
    prompt_cache_options:{mode:'explicit', ttl:'12h'},
    text:{format:{type:'json_schema',name,strict:true,schema}}};
  const send = async eff => fetch('https://api.openai.com/v1/responses',{method:'POST',redirect:'error',
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
    body:JSON.stringify({...body,reasoning:{effort:eff}}),signal:AbortSignal.timeout(ms)});
  try {
    let r = await send(effort);
    if (r.status === 400) { console.warn(JSON.stringify({event:'dream_cache_off',name})); delete body.prompt_cache_options; body.input = [{role:'system',content:system},{role:'user',content:user}]; r = await send(effort); }
    if (r.status === 400 && effort !== 'none') r = await send('none');
    if (!r.ok) { console.warn(JSON.stringify({event:'dream_model_fail',name,status:r.status})); return {error:r.status===429?'rate_limited':'upstream'}; }
    const raw = await r.json();
    if (raw.status !== 'completed') { console.warn(JSON.stringify({event:'dream_incomplete',name,reason:raw.incomplete_details?.reason})); return {error:'incomplete'}; }
    const msg = raw.output?.find(m=>m.type==='message'&&m.role==='assistant');
    const parts = msg?.content;
    if (!Array.isArray(parts)||!parts.length||parts.some(p=>p.type!=='output_text')) return {error:'refused'};
    const data = JSON.parse(parts.map(p=>p.text).join(''));
    const u = raw.usage||{};
    return {data, usage:{in:u.input_tokens, out:u.output_tokens, think:u.output_tokens_details?.reasoning_tokens||0, cached:u.input_tokens_details?.cached_tokens||0, write:u.input_tokens_details?.cache_write_tokens||0}};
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

// 코드 보정: AI가 가장 흐린 값(그냥 봄/덤덤함)을 골랐는데 꽈 글에 분명한 단서가 있으면 글의 단서를 따른다.
// 같은 꽈 글이면 언제나 같은 결론이 나오게 하는 장치. 여러 단서가 있으면 글에서 가장 나중에 나온 것(=마지막 장면)을 고른다.
const ACT_CUE = [
  ['chased', /(쫓아오|쫓아왔|쫓겨|쫓기|도망쳐|도망쳤|도망가|도망갔|숨었|숨어)/g],
  ['lost', /(못\s*풀|못\s*찾|헤매|헤맸|길을\s*잃|늦었|늦어서|지각|갇혀|갇혔|못\s*나가|못\s*타|놓쳤|놓쳤어)/g],
  ['fall', /(떨어졌|떨어지|추락|무너졌|무너지|가라앉)/g],
  ['rise', /(날아|날았|날고|하늘을\s*날|올라갔|올라가)/g],
  ['lose', /(잃어버|잃었|빠졌|빠져|도둑맞|뺺겼|뺺기)/g],
  ['confront', /(싸워서\s*이|이겼|잡았|물리쳤|구해\s*줬|구했)/g],
  ['get', /(받았|주셨|줬어|주더라|주었|주더라고|주는\s*거야|얻었|주웠|먹었|들어왔|들어오)/g]
];
const EMO_CUE = [
  ['scared', /(무서|무섭|식은땀|겁나|겁이|들러|소름|까무러|불안)/],
  ['sad', /(슬폐|슬퍼|슬들|울었|울면서|눈물|서러|서운|허무)/],
  ['good', /(좋았|행복|기뻐|신났|신나|설렘|따뜻했|편안했|반가웠|반가워)/]
];
export function cueGuard(choice, dream){
  { const t0 = String(dream||''); if (choice && choice.action === 'lose' && /(찾|되찾|돌려받)/.test(t0) && /(더\s*많|늘어|불어|두\s*배)/.test(t0)) choice.action = 'get'; }
  const t = String(dream||'');
  if (choice.action === 'watch') {
    let best = null;
    for (const [id, re] of ACT_CUE) for (const m of t.matchAll(re)) if (!best || m.index > best.i) best = {id, i:m.index};
    if (best) choice.action = best.id;
  }
  if (SYM[choice.symbol] && SYM[choice.symbol].c === '사람' && choice.action === 'meet' && /(주셨|줬어|줬는데|주더라|주었|건네|까\s*주|먹여\s*주|챙겨\s*주|받았)/.test(t)) choice.action = 'get';
  // 사람이 나와서 같이 지낸 꿈은 '만남'으로 고정. 그 사람에게 뭔가를 받은 단서가 있을 때만 '받음'.
  if (SYM[choice.symbol] && SYM[choice.symbol].c === '사람' && choice.action === 'get'
      && !/(받았|받고|받아|주셨|줬어|줬는데|주더라|주었|주웠|얻었|건네|선물)/.test(t)
      && /(나와|나왔|나오|만났|만나|같이|함께|봤|보였)/.test(t)) choice.action = 'meet';
  if (choice.emotion === 'calm') { const e = EMO_CUE.find(([,re])=>re.test(t)); if (e) choice.emotion = e[0]; }
  if (/(깼|깨버렸|깨어났|깨고|깨서)/.test(t) && choice.ending === 'unresolved') choice.ending = 'woke';
  return choice;
}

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
  return `[꿈]\n${inp.dream}\n\n[고민 분야] ${c.n}\n[고민]\n${inp.concern}${c.q.some((q,i)=>inp.answers[i])?`\n\n[추가로 적은 내용]\n${c.q.map((q,i)=>inp.answers[i]?`Q. ${q}\nA. ${inp.answers[i]}`:'').filter(Boolean).join('\n')}`:''}`;
}

// ── 2단계: 리포트 쓰기 ──
const WRITE_SCHEMA = obj({
  summary: str, comfort: str, dreamRead: str, saju: str, diagnosis: str,
  issues: arr(obj({title:str, body:str}),3,3),
  options: arr(obj({when:str, name:str, fit:str, cost:str, next:str}),2,2),
    today: str, week: str, month: str, sendTo: str, sentence: str,
  homework: str, closing: str
});
const VOICE = `너는 '로로'야. 꿈 해몽과 명리학을 오래 공부했고, 2030 여성의 진로·일·연애·돈·관계 고민을 수천 건 상담해 온 사람이야. 말은 반말이지만 내용은 전문 상담가처럼 쓴다. 위로보다 분석과 판단이 먼저고, 모든 해석에는 근거가 붙는다. 듣기 좋은 말 대신 그 분야를 아는 사람만 해줄 수 있는 정보와 기준을 준다. 이모지, ㅋㅋ, 영어 남발 금지.`;
const WRITE_RULES = `반드시 지킬 것
[근거와 정확성]
1. [해석 설계도]의 결론(꿈 유형, 사자성어와 그 원뜻, 기운, 상징의 전통 뜻, 결말 풀이, 사주 계산값)을 바꾸지 마. 사자성어 원뜻을 새로 정의하지 말고 원뜻 그대로 이 사람 상황에 연결만 해. 설계도에 없는 상징 뜻, 간지, 십성, 신살을 지어내지 마.
2. 꿈 글을 정확히 읽어. 누가 무엇을 했는지 주어를 바꾸지 말고, 꿈 글에 없는 장면·대사·감정을 사실처럼 쓰지 마. 꿈 글의 고유한 디테일(크기, 장소, 물건, 몸의 반응, 누가 무엇을 해 줬는지)을 해석의 재료로 써. 다른 상징은 그 장면과 맞을 때만 쓰고 억지로 끼우지 마.
3. 설계도 문장(전통 뜻, 결말 풀이, 꿈 힌트, 해결 원칙, 분야 힌트)은 화면에 따로 나오거나 내부 참고용이야. 옮겨 쓰거나 살짝 바꿔 쓰지 말고 그 다음 단계의 해석을 네 말로 써.
4. 내부·입력 사정을 말하지 마: '꼬리질문', '답이 없어', '다른 상징이 없어서', '적혀 있지 않아', '나오지 않았거든', '막힌 곳은 ~야', '기운 단계', '설계', '분류', '유형상' 금지. 화면 위쪽의 꿈 유형 이름도 본문에서 반복하지 마.
5. 사용자 말을 바꾸지 마(월급→실수령, 받음→먹음, 여러 이유→하나의 이유처럼 바꾸기 금지). 사용자가 쓰지 않은 사실(전공, 목표 직무 유무, 성적, 금액, 횟수, 상대 마음, 감정)을 지어내지 마. 정보가 애매하면 가장 그럴듯한 가정 하나를 한 번 밝히고('500만 원을 새로 모으는 거라면') 그 가정으로 끝까지 판단해. 조건을 여러 개 늘어놓지 마. 리포트는 사용자에게 되묻는 질문을 하지 않아.
6. 계산과 시기 판단은 네가 끝까지 해서 결론 숫자와 판단을 말해('역산해 봐', '계산해 봐'처럼 사용자에게 넘기지 마). 사용자가 준 숫자는 한 번 이상 직접 계산에 써. 판단에 결정적인데 입력에 없는 정보는 지어내지 말고 '이것부터 확인' 한 가지로만 짚어. [오늘 날짜]를 기준으로 남은 기간을 계산해서(사용자가 '올해 안에'라고 하면 올해 남은 날수로 바꿔서) 결정 마감과 목표 시점에 연결해. 비현실적인 기한이면 먼저 짚고 현실적인 시점을 숫자로 제안해. 같은 날짜 사실('올해 12일 남음')은 리포트 전체에서 한 번만 써.
7. 사용자가 숫자(금액, 기간, 연차, 거리)를 줬으면 그 숫자로 계산해서 판단에 써. 단순 뺄셈에서 멈추지 말고 '그래서 어떻게 하면 몇 개월에 된다'까지 역산해. 사용자가 안 준 숫자는 '예를 들어'로 표시한 경우만 써.

[전문성]
8. 해석은 '근거 → 해석 → 네 상황'으로. 근거가 해몽인지, 사주 계산값인지, 사용자가 쓴 사실인지 드러나게.
9. [분야 체크리스트]에서 이 고민에 결정적인 항목을 최소 3개 골라 사용자 사실·숫자와 묶어서 전문가처럼 구체적으로 써(도구·규칙 이름, 확인할 곳, 기준치). 그 분야 전문가라면 반드시 짚을 핵심이 체크리스트 밖에 있으면 넣어. 통계와 출처는 지어내지 마.
10. 사주는 [이 고민의 핵심 십성]과 [계산된 십성 관계]를 중심으로 풀되, 화면 카드에 나온 일지·올해 세운·이번 달 월운·다음 해 세운을 각각 한 번은 이 고민과 연결해(고민과 상관없는 분야로 넓히지 마). 고민 속 사람·일·돈과 십성을 직접 짝짓고(엄마=인성, 직장·상사=관성, 돈=재성, 결과물=식상, 친구·경쟁=비겁, 남자 인연=관성. 사용자 성별은 입력에 없으니 '너는 여성이니까'처럼 단정하지 말고 '남자 인연은 관성으로 보는데'처럼 써), 그 십성이 일지·세운·월운 중 어디에 있는지 또는 없는지가 지금 고민에 무슨 뜻인지 말해. 어떤 십성이 '없다'는 말은 결핍처럼 들리니 쓰지 말고, 대신 지금 강하게 들어온 기운이 무엇인지로 말해. 고민과 상관없는 십성 나열, 운을 성격 변화로 단정하기, '사주가 ~쪽에 힘을 실어'처럼 결론을 사주에 떠넘기기 금지. 생일 날짜만 봤다는 한계는 saju 마지막에 한 번만.
11. dreamRead는 꿈 해석으로 끝내(마지막 문장에 '~하라는 뜻', '~하는 게 맞아' 같은 행동 권유 금지, 그건 상담 칸 몫). 꿈에 없는 장면(대화, 말다툼 등)을 만들지 마. 꿈 해석은 '~로 읽혀', '~로 봐'처럼 해몽의 관점으로 말하고 사람 마음을 단정하지 마('네가 ~하고 있다는 걸 보여줘' 금지). 판단을 피하지 마. 판단은 단정형으로 써. '내가 보기엔' 같은 말머리는 리포트 전체 2번까지. 대신 결정하는 명령('그만둬', '헤어져')은 하지 마.
12. 사용자가 고민 글에서 두 길(예: 대학원 vs 취업, 이직 vs 1년 더 버티기, 연락 vs 안 하기) 사이에서 망설이면 options는 반드시 그 두 길이야. 같이 쓸 수 있는 수단(예: 선저축과 체크카드)을 선택지로 세우지 마. options의 두 선택지는 실제로 다른 길이어야 해(둘 다 같은 길의 변형이면 실패). 흔히 놓치는 제3의 길(사내 이동, 업무 범위 조정, 졸업 유예 대신 학부연구생 등)이 더 맞으면 그걸 선택지로 써.

[역할 나누기와 반복 금지]
13. 칸 역할: dreamRead=꿈 해석만. saju=명리 해석만. diagnosis=진짜 쟁점, 왜 거기서 멈췄는지, 꿈과 사주를 합친 방향, 결론. issues=따질 기준과 확인할 정보. options=길별 조건·비용·첫 실행 단계. closing=사자성어 원뜻 연결 + 지금 첫 기준 한 문장. 시간이 붙은 행동은 today/week/month/homework에만. summary·diagnosis·closing의 결론과 판단 강도는 서로 같아야 해.
14. 같은 행동·확인 항목·조건문·숫자는 리포트 전체에서 한 번만. 사용자의 같은 사실은 3번까지만. '~가 아니라 ~' 문장 틀은 리포트 전체 2번까지. '단정할 수 없어', '보장하지 않아' 같은 방어 문장은 saju의 한계 고지 말고는 1번까지.
15. today는 오늘 10~30분에 끝나는 의미 있는 행동(단순히 적어 보기나 계산하기만으로 끝내지 마). week는 7일 안, month는 30일 안. 각 칸에 다른 기간 표현을 섞지 마. 셋은 서로 다르고 순서대로 이어져.

[문체]
16. 처음부터 끝까지 자연스러운 반말(~해, ~야, ~거든, ~지). 해라체(~다.) 금지. 보고서·번역투 어휘 금지: 산출, 타당, 성립, 관건, 실익, 시나리오, 합리적, 예컨대, 구조야, 판단 근거로 삼아, ~하는 편이 낫다. '~해 봐/확인해'로 끝나는 체크리스트식 문장을 세 번 연달아 쓰지 마.
17. 위로·공감 상투어 금지: '자연스러운 고민', '충분히 그럴 수 있어', '네가 부족해서가 아니라', '괜찮아', '잘하고 있어', '힘들었겠다', '마음이 복잡', '움직이고 있다는 뜻', '첫걸음', '스스로를 믿어', '긍정적으로', '다 잘될 거야', '응원할게', '힘내', '화이팅'.
18. 예언·단정 금지('반드시', '무조건', '100%', '틀림없이', 합격·당첨·죽음·병·사고·임신 예측). 의학·법률·투자 판단 금지.
31. homework는 사용자가 이미 말한 사실(통근 시간, 월급처럼 글에 있는 숫자)을 다시 재게 하지 말고, 아직 모르는 판단 재료를 모으게 해. diagnosis에는 왜 지금 결정을 못 하고 멈춰 있는지 한 문장을 꼭 넣어. 사용자가 이별·갈등의 원인이 자기 쪽에 있었다고 썼으면 보낼 문장에 그 부분을 인정하는 한 마디를 넣어. '이것부터 확인할 건', '~게 시험이야', '초과분' 같은 말버릇 금지.
30. 고민 속에 갈등이나 서운함이 있는 상대(엄마, 교수님, 팀장님 등)가 있으면 today·week·month 중 한 칸에 그 사람과 나눌 대화를 넣어(언제, 무엇을 먼저 말할지). 화면 배치를 가정한 말('아래 문장', '위 문장') 금지, 대신 '보낼 문장'이라고 써.
29. saju는 흐름을 풀이할 뿐 options 중 어느 쪽을 고르라고 하지 마('명리로는 ~쪽과 가까워', '~하는 게 맞는 흐름' 금지). 결정은 diagnosis의 조건이 해. '예를 들어'는 리포트 전체에서 한 번만.
28. 설계도의 결말 풀이는 '~했다면'으로 쓰인 일반 문구야. 실제 꿈의 결말(언제 깼는지, 깬 뒤 어땠는지)과 맞을 때만 쓰고 사실처럼 옮기지 마. options의 cost는 그 길을 골랐을 때 생길 수 있는 일만(연락을 안 하는 길에 '답이 안 오면' 같은 말 금지).
27. 사용자가 쓴 사실의 방향을 뒤집지 마(서운하다고 말한 뒤 침묵 ↔ 서운하다고 말하지 않음 금지). 꿈 속 행동의 주어를 넓히지 마(그 사람만 웃었으면 '둘은 웃었고' 금지).
26. 고민 글에 상대(전 애인, 교수님, 팀장님, 엄마 등)가 있으면 sendTo는 반드시 그 사람이야. when에는 diagnosis ①에서 쟁점으로 든 핵심 말(예: 주거비, 상대 신호, 숨 막힘)을 넣어. 코드나 설계도가 준 계산값 숫자는 원래 뜻으로만 써(저축 최대치를 쇼핑 한도로 바꾸지 마). dreamRead에서 결말(깼다 등)을 반드시 해석하고, 같은 해석을 두 번 쓰지 마. 사용자가 쓰지 않은 감정(서러움 등)을 넣지 마.
25. 고민 분야와 상관없는 전통 뜻(직장 고민에 태몽 등)은 꿈 해석에 쓰지 마. dreamRead에서 꿈 장면 하나를 반드시 고민 속 사람·상황과 이어(가족 고민이면 그 가족과).
24. 사용자가 쓴 표현 그대로(29살을 '만 29세'로, '저축을 거의 못 해'를 '모아 둔 돈이 없어'로 바꾸지 마). 꿈 속 행동의 주어도 그대로(상대만 웃었으면 '너희는 웃었고' 금지). sentence가 윗사람에게 가면 불만이 아니라 요청으로 시작해('~를 여쭤보고 싶습니다'). 독립·이직 같은 결정을 가족에게 알리는 sentence에는 그 이유(예: 통근 왕복 3시간) 한 구절을 꼭 넣어.
23. 사주 해석은 고민 속 구체 행동(예: 월급날 자동이체, 교수님 면담)과 시점(이번 달, 2027년 입춘 이후)으로 연결해. 두 해에 같은 관계가 나오면 두 번째는 '그 흐름이 다음 해에도 이어진다' 한 줄로 줄여. 생년월일이 없으면 사주·명리 이야기를 어느 칸에서도 하지 마('사주는 제공되지 않아' 같은 말도 금지). 세미콜론(;) 쓰지 마.
22. diagnosis와 closing에서 꿈 해석·사주 해석을 다시 요약하지 마(그건 앞 칸 몫). 가장 급한 확인(마감이 걸린 일)은 today나 week에 둬. 입력에 나온 사실(나이, 기간, 금액, 사람)은 빠짐없이 한 번은 판단에 써.
21. 같은 핵심 구절(예: 왕복 3시간, 1:1 면담)은 리포트 전체에서 3번까지만. 해몽 근거 상자 문장을 본문에 다시 쓰지 말고, 꿈 장면 하나를 고민 속 사실 하나에 정확히 대응시켜(예: 말없이 웃음 ↔ 이별 이유였던 연락 부족). 칸끼리 모순 금지: 하지 말라고 한 행동을 다른 칸에서 시키지 마.
20. 오해를 부르는 말 금지: 가족 사이에 '동거', 관계에 '마무리·정리'(관계를 끝낸다는 뜻으로 읽힘), 몸 상태를 단정하는 말('몸이 망가졌다는 신호'). 몸이 힘들다는 말에는 계속되면 쉬거나 도움받을 경로를 한 줄로만. 학교·회사마다 다른 일정은 '대체로 ~에 끝나'처럼 일반화하지 말고 확인할 곳을 알려줘. 흔히 쓰는 경험칙 수치는 '흔히 쓰는 기준'이라고 한 번만 밝혀.
19. 해석은 중립이거나 긍정. '흉몽', '불길', '나쁜 징조', '액운', '불운', '경고', '조심해야', '좋지 않은 꿈' 금지.

항목별 분량과 내용
- summary: 35자 이내 판단 한 줄. 사용자가 아직 정하지 않은 결정은 대신 내리지 말고 판단 기준을 말해.
- comfort: [마음 상태]가 none이면 빈 문자열. low나 crisis면 지금 마음을 알아주는 3~4문장(상담전화 안내는 쓰지 마).
- dreamRead: 350~450자. 한 문장은 90자 이내로 끊고, 쉼표로 절을 두 번 넘게 이어 붙이지 마. ①주인공 상징을 전통 해몽에서 왜 그렇게 보는지 ②꿈 글의 고유한 디테일이 뜻을 어떻게 구체화하는지 ③마지막 장면의 행동·감정·결말이 가리키는 것 ④그래서 이 꿈이 지금 고민 속 어떤 사실과 맞닿아 있는지(꿈 장면 하나 ↔ 고민 사실 하나). 마지막 문장은 '~로 읽혀/~에 가까워'로 끝나는 해석이고, 해야 할 일·때·방법을 담지 마. [막힌 곳]·[감정] 같은 분류값은 꿈 해석에 쓰지 마(사용자가 쓴 말만).
- saju: 사주가 없으면 빈 문자열. 있으면 280~400자. 반합·합을 쓸 때는 설계도에 적힌 원리 한 줄(어떤 오행으로 묶이고 그게 이 일간에게 왜 그 십성인지)을 같이 써. 사주 흐름이 고민의 핵심 방향과 어긋나면 억지로 잇지 말고 '이번 고민의 핵심 근거는 아니야'라고 낮춰. 십성에서 행동을 끌어내지 마('비견이니 직접 분류해' 금지). 사주 칸은 시기의 흐름과 어느 길에 힘이 실리는지만 말해. 합은 '묶여서 지금 자리·관계에 머무르게 하는 힘', 충은 '자리를 움직이게 하는 힘'이라는 원리대로 풀어.
- diagnosis: 정확히 2문장(90~160자). ①진짜 쟁점 ②왜 거기서 멈췄는지(고민 글 사실만). 결론 문장은 쓰지 마(options의 when으로 화면에서 자동으로 붙어). 꿈·사주·명리 이야기는 이 칸에 쓰지 마.
- issues: 3개. title 12~22자, body 100~170자(왜 중요한지 + 전문가가 보는 기준·도구 + 이 사람 숫자·사실에 적용).
- [이 분야 전문가 체크]에서 이 고민에 맞는 것을 최소 2개 골라 사용자 숫자·날짜에 대입한 판단으로 써(issues나 options 안에).
- options: 2개. options[0]은 조건을 모두 채워야 고를 수 있는 쪽(1년 더 버티기, 대학원 진학, 먼저 연락하기, 독립 추진처럼 무게를 더 지는 길), options[1]은 그 밖의 경우 가는 길이야. 첫 번째 when은 긍정형('~가 줄면', '~가 없으면'은 되지만 '~되지 않고'처럼 부정을 엮지 마)이고, 몸 신호가 있으면 '숨 막힘이 줄면'처럼 그 신호가 좋아지는 것이 조건이야. 첫 번째 when이 핵심이야(두 번째 when은 화면에서 '위 조건 중 하나라도 안 되면'으로 자동 처리되니 아무렇게나 써도 돼). 첫 번째 when은 하기만 하면 참이 되는 행동(나누면, 정하면, 확인되면만 단독)이 아니라 확인 결과(~가 줄면, ~가 절반 이상이면, ~ 안이면)여야 하고, diagnosis ①의 쟁점 핵심어를 1~2개 넣어. 다른 사람의 반응(엄마가 응하면)이나 이번 달 안에 확인할 수 없는 미래 능력(~를 낮출 수 있으면)을 조건으로 삼지 말고, 사용자가 직접 확인할 수 있는 사실로 써. diagnosis ①의 쟁점이 두 가지(예: 효과와 비용)면 조건도 두 축을 함께 묶어. 좋은 예: 진로 '관심 직무 공고 10건 중 석사 필수·우대가 절반 이상이고 연구실 지원으로 등록금이 충당되면' / 직장 '1:1에서 통과 기준이 합의되고 2주 기록에서 숨 막힘이 줄면' / 이별 '차단·언팔이 없고 바빴던 상황이 실제로 달라졌으면' / 돈 '이미 모은 돈과 이번 달 남는 돈을 합쳐 목표액에 닿으면' / 가족 '회사 근처 월세가 실수령 30% 안이고 시차 출퇴근·재택이 안 되면'. 고민에 몸의 신호(숨 막힘, 잠 못 잠 등)가 있으면 버티는 쪽 when에 그 신호가 줄었는지를 꼭 넣어. 이별·연애 고민이면 연락하는 쪽 when에 상대 신호(차단·언팔이 없는지)를 꼭 넣어. when에 나오는 말은 무엇을 뜻하는지 분명하게(예: '연구실 인건비·등록금 지원'). when은 오늘~30일 안에 실제로 확인할 수 있는 사실이어야 해(남은 기간에 불가능한 목표 달성 여부 금지). when(이 길을 고를 조건, '~면'으로 끝나는 30자 이내 절. 두 when은 같은 확인 항목의 두 결과여야 해. 예: '연구실 인건비·등록금 지원이 확인되면' / '지원이 없거나 석사가 우대에 그치면'), name(짧은 선택지 이름, 명사형 예: 대학원 진학, 바로 취업), fit(이 길을 고르면 얻는 것 2문장. 조건은 화면에 따로 나오니 다시 쓰지 마), fit(맞는 조건 2문장), cost(감수할 비용·위험 2문장), next(그 길을 고르면 가장 먼저 할 실행 단계 1문장, 질문형 금지, today/week/month와 겹치지 않게).
- today / week / month: 각 1~2문장. 누가, 무엇을, 어떤 자료·질문·도구로. issues에서 꼽은 가장 싸고 중요한 확인 하나는 today나 week에 반드시 넣어. month는 30일 안에 판단 재료를 모으는 행동만 써(연락하기·신청하기·계약하기처럼 선택지를 실행하는 행동 금지, 결정 문장은 화면에서 자동으로 붙어). month에서 판단할 재료는 today·week·homework 중 하나가 미리 만들어 둬야 해(기록·확인 행동).
- sentence 틀(받는 사람별): 가족이면 이유 한 구절 + 계획 + 부탁, 윗사람이면 첫 문장이 부탁이고 이유는 둘째 문장(예: '팀장님, 다음 기획안부터 통과 기준을 1:1로 여쭤보고 싶습니다. 회의마다 방향이 바뀌어 기준을 미리 맞추고 싶어서요.'), 전 애인이면 원인 인정 + 목적 하나(물음 없이), 나에게면 숫자가 든 규칙 한 줄.
- sendTo: 받는 사람 호칭 하나(예: 교수님, 팀장님, 엄마, 전 남친). 고민 글에 상대가 없으면 정확히 '나에게'.
- sentence: sendTo에게 보낼 말. 고민 글에 나온 실제 인물(교수님, 팀장님, 엄마, 전 남친 등) 한 명에게 보낼 메시지 1~2문장, 마침표까지. 그 관계의 말투로(윗사람에게는 존댓말, 애인·가족에게는 반말). 고민의 핵심 원인을 한 구절은 담아. 오랜만의 첫 연락이면 가벼운 인사로 시작하고, 목적은 하나만 담아(사과면 사과, 안부면 안부). 앞에서 리포트가 정한 원칙과 어긋나면 안 돼. 사용자가 아직 정하지 않은 결정을 전제하지 마. '친구야'처럼 입력에 없는 사람에게 보내는 말 금지. 보내는 이유(사과·안부·요청 중 하나)가 분명해야 하고, 상대가 받아서 답할 수 있는 말이어야 해. 고민 글에 상대가 없으면 휴대폰 메모에 붙여 둘 공백 포함 40자 이내 규칙 한 줄로 써(계획 요약 말고 지킬 규칙만, 숫자 포함)(예: 매달 25일 선저축 40만 원, 배달은 주 1회). 따옴표 없이.
- homework: 2주 숙제 한 문장. 끝났는지 확인할 수 있게 횟수·기록·숫자를 넣어('태도를 반복해'처럼 확인 못 하는 행동 금지). today와 같은 행동 금지, 한 달 칸에서 정할 것을 전제하지 마. 진단에서 끌어낸, today/week/month와 겹치지 않는 습관형 행동(2주 동안 반복하거나 지켜볼 것). 설계도의 '2주 행동'은 꿈 유형의 취지일 뿐이니 이 고민과 어긋나면 버려. 꿈 속 인물(돌아가신 분 등)에게 편지 쓰기처럼 고민과 직접 상관없는 숙제는 금지.
- closing: 딱 2문장. 첫 문장은 사자성어 뜻을 이 사람 상황에 바로 이어 붙이고, 둘째 문장은 지금 가장 먼저 세울 기준 하나.`;

const CHECKLIST = {
  love: '관계 정의 대화를 했는지, 연락 빈도보다 상대가 먼저 만남을 제안하고 날짜를 확정하는지, 상대의 행동으로 확인된 사실과 내 해석 구분, 내가 원하는 관계 기준과 기다릴 기한(예: 2주), 고백·확인 대화는 문자보다 만나서',
  breakup: '인스타 스토리는 본 사람 목록이 상대에게 보인다는 점(몰래 보기가 이미 신호가 될 수 있음), 헤어진 원인을 내가 인정하고 지금 실제로 달라진 근거가 있는지(없으면 재회해도 같은 이유로 반복), 상대의 현재 신호(차단·언팔 여부, 마지막 대화의 온도), 헤어진 뒤 지난 기간의 의미, 연락 목적 분리(사과·안부·재회·마무리), 첫 연락은 짧고 답을 요구하지 않게, 무응답이면 추가 연락 안 하는 규칙, SNS 확인 중단 기간 정하기',
  work: '불만의 원인 분류(사람·업무·보상·성장), 경력직 공고는 3년 이상·3~5년·5년 이상처럼 연차 구간으로 열리는 경우가 많아서 만 3년을 채우는 날짜를 경력증명서 기준으로 확인(3년 채우기 전과 후에 지원 가능한 공고가 달라짐), 몸이 힘든 신호가 있으면 버티기만 하지 말고 지금 회사에서 조정 요청과 이직 탐색을 같이 진행, 성과를 숫자로 정리한 포트폴리오(직무에 맞는 성과 지표), 팀장과 공식 1:1에서 통과 기준을 미리 합의하기, 사내 이동이나 업무 범위 조정, 오퍼를 받기 전 퇴사하지 않기, 출근 전 신체 증상 같은 소진 신호는 휴가·회복 계획과 필요하면 전문 상담',
  study: '12월 하순이면 많은 학교의 전기(3월 입학) 1·2차 모집은 끝났고 남은 길은 일부 학교의 추가 모집이나 봄에 열리는 후기(9월 입학) 모집이라는 시즌 판단(학교마다 달라서 지원할 학교 입학처 공지로 바로 확인), 그래서 올해 대학원을 간다면 이번 주가 가장 급한 확인 시점, 전공과 관심 직무가 무엇인지(입력에 없으면 이것부터 확인), 졸업 시기와 겹치는 공채·인턴 일정, 학부연구생처럼 둘을 병행해 보는 경로, 그 직무에서 석사·자격이 필수인지 우대인지(채용 공고 10건 이상으로 확인), 학부연구생·인턴으로 먼저 겪어보기, 현직자·졸업생 면담, 연구실 조건(인건비, 등록금 지원, 평균 졸업 기간, 졸업생 진로), 비용과 기회비용, 플랜 B',
  money: '카드값에 월세·통신·보험·구독 같은 고정비가 들어 있는지(입력에 없으면 이것부터 확인), 월급에서 카드값을 뺀 남는 돈의 상한(이게 한 달에 모을 수 있는 최대치), 목표 금액을 그 상한으로 나눈 최소 기간, 목표 금액을 원하는 개월 수로 나눈 월 저축액, 그래서 줄여야 할 카드값 금액, 월급날 선저축 자동이체, 카드값은 지난달 지출이라는 시차, 할부·리볼빙 잔액 확인, 신용카드 대신 체크카드나 한도 낮추기, 지출 상위 1~2개 항목의 금액 상한(장바구니 48시간 뒤 결제, 배달앱 저장 결제수단 삭제 같은 구체적 규칙), 비상금 통장 분리',
  people: '갈등이 반복되는 상황과 패턴, 내 경계선을 한 문장으로 정하기, 나를 주어로 한 요청 문장, 거리두기 단계(만나는 빈도→맡는 역할 줄이기), 이 관계를 유지하는 비용과 얻는 것',
  family: '자주 싸우는 장면의 반복 패턴, 상대 감정 밑의 욕구(서운함 뒤의 걱정이나 멀어질까 하는 두려움), 통보가 아니라 계획 공유(시기·예산·집 조건), 주거비는 실수령의 30% 안팎을 넘지 않게 잡는 경험칙(이 수치에만 「흔히 쓰는 기준」이라고 밝혀), 청년 월세·전세 지원은 보통 만 19~34세가 대상이라 나이가 맞으면 정부·지자체 공고로 소득 요건 확인, 통근이 이유라면 회사에 시차 출퇴근·재택 가능 여부를 먼저 물어보는 중간 대안, 회사 근처 단기 거주(한두 달 살아보기)로 먼저 시험하는 방법, 독립 후 관계를 지키는 약속(정기 방문·통화)을 내가 먼저 제안',
  self: '수면·식사·일상 기능이 무너졌는지, 감정이 커지는 계기 찾기, 하루 단위로 할 수 있는 회복 습관, 2주 넘게 이어지면 전문 상담을 선택지로 두기'
};
const TEN_TARGET = '비견·겁재=나와 같은 처지의 사람, 친구, 형제, 경쟁자 / 식신·상관=표현, 기술, 결과물, 내가 만드는 것 / 편재·정재=돈, 현실 수입과 지출, 아버지 / 편관·정관=직장, 상사, 평가, 규칙, (여성에게) 남자 인연 / 편인·정인=어머니, 학업, 자격, 문서, 도와주는 윗사람';

const GROUP = {비견:'비겁',겁재:'비겁',식신:'식상',상관:'식상',편재:'재성',정재:'재성',편관:'관성',정관:'관성',편인:'인성',정인:'인성'};
const FOCUS = {study:['인성','관성','식상'], work:['관성','식상','재성'], money:['재성','식상','비겁'], love:['관성','재성','식상'], breakup:['관성','재성','식상'], family:['인성','재성','비겁'], people:['비겁','관성','식상'], self:['인성','식상','비겁']};
const GROUP_MEAN = {비겁:'나·친구·형제·경쟁자', 식상:'표현·실력·결과물', 재성:'돈·현실 수입과 지출·아버지', 관성:'직장·상사·평가·규칙, 여성에게는 남자 인연', 인성:'어머니·학업·자격·문서·도와주는 윗사람'};
const RELS = [
  [['식상','재성'],'식신생재(식상→재성): 실력과 결과물이 돈으로 이어지는 흐름'],
  [['재성','관성'],'재생관(재성→관성): 현실 노력과 돈 관리가 직장·인정으로 이어지는 흐름'],
  [['관성','인성'],'관인상생(관성→인성): 직장·평가의 압박이 배움·자격·윗사람 도움으로 바뀌는 흐름'],
  [['재성','인성'],'재극인(재성이 인성을 누름): 돈·현실 문제가 공부·어머니·문서 쪽과 부딪히는 흐름'],
  [['비겁','재성'],'비겁극재(비겁이 재성을 누름): 경쟁·사람 관계·충동으로 돈이 나가기 쉬운 흐름'],
  [['식상','관성'],'식상극관(식상이 관성을 누름): 말과 실력으로 압박을 다루지만 윗사람·규칙과 부딪히기도 쉬운 흐름'],
  [['인성','식상'],'인성극식상(인성이 식상을 누름): 생각·준비가 많아 실행과 표현이 늦어지기 쉬운 흐름'],
  [['관성','비겁'],'관성극비겁(관성이 비겁을 누름): 조직·규칙이 내 고집과 속도를 다듬는 흐름']
];
const REL_WORD = {비겁:'나와 같은 오행', 식상:'내가 낳는 오행', 재성:'내가 이기는 오행', 관성:'나를 이기는 오행', 인성:'나를 낳는 오행'};
const HAP_EL = {'子丑':4,'寅亥':0,'卯戌':2,'辰酉':6,'巳申':8,'午未':2};
const SAMHAP = [['申子辰',8],['亥卯未',0],['寅午戌',2],['巳酉丑',6]];
const CHUNG = ['子午','丑未','寅申','卯酉','辰戌','巳亥'], HAP = ['子丑','寅亥','卯戌','辰酉','巳申','午未'];
function branchLinks(list, ds){
  const out = [];
  for (let i = 0; i < list.length; i++) for (let j = i+1; j < list.length; j++) {
    const [a, an] = list[i], [b, bn] = list[j];
    if (a === b || (i !== 0)) continue; // 모두에게 같은 세운·월운끼리 충합은 빼고, 내 일지와 닿는 것만
    const p = [a+b, b+a];
    if (CHUNG.some(x=>p.includes(x))) out.push(`${an}(${a})와 ${bn}(${b})의 충(沖): 두 자리가 부딪혀 자리 이동·변화·결정이 생기기 쉬운 흐름`);
    const sh = SAMHAP.find(([g]) => g.includes(a) && g.includes(b));
    if (sh && !CHUNG.some(x=>p.includes(x))) { const god = tenGod(ds, sh[1]); { const weak = !(a===sh[0][1] || b===sh[0][1]); out.push(`${an}(${a})와 ${bn}(${b})의 ${weak?`약한 반합(중심 글자 ${sh[0][1]}가 빠진 조합이라 약하게 봐)`:'반합(半合)'}: ${sh[0]} 삼합의 ${EL[sh[1]]} 기운으로 묶여(${EL[ds]} 일간에게 ${EL[sh[1]]}${'목금'.includes(EL[sh[1]])?'은':'는'} ${REL_WORD[GROUP[god]]}이라서 ${GROUP[god]}) ${GROUP[god]}(${GROUP_MEAN[GROUP[god]]}) 쪽 힘이 ${weak?'조금 ':''}커지는 흐름${weak?'. 판단의 보조 근거로만 써':''}`); } }
    const hk = HAP.find(x=>p.includes(x)); if (hk) { const hg = tenGod(ds, HAP_EL[hk]); out.push(`${an}(${a})와 ${bn}(${b})의 육합(六合, ${hk}합 ${EL[HAP_EL[hk]]}${hk==='午未'?'(학파에 따라 토)':''}, ${EL[ds]} 일간에게 ${EL[HAP_EL[hk]]}${'목금'.includes(EL[HAP_EL[hk]])?'은':'는'} ${REL_WORD[GROUP[hg]]}이라서 ${GROUP[hg]}): 두 자리가 묶여 쉽게 떨어지지 않는 흐름(지금 자리·관계에 머무르게 하는 힘, 협력과 인연)`); }
  }
  return out;
}
export function principleLines(f){
  const ds = STEMS.indexOf(f.day.stem), dB = f.day.h[1], out = [];
  const pairs = [[f.year.h[1], f.year.label], [f.next.h[1], f.next.label]];
  const josa = e => '목금'.includes(e) ? '은' : '는';
  for (const [b, lab] of pairs) {
    if (b === dB) continue;
    const p = [dB+b, b+dB];
    const hk = HAP.find(x=>p.includes(x));
    if (hk) { const e = EL[HAP_EL[hk]], g = GROUP[tenGod(ds, HAP_EL[hk])]; out.push(`원리로 보면 일지 ${dB}와 ${lab} ${b}는 육합으로 ${e} 기운에 묶이고, ${EL[ds]} 일간에게 ${e}${josa(e)} ${REL_WORD[g]}이라 ${g}이야.`); continue; }
    const sh = SAMHAP.find(([g]) => g.includes(dB) && g.includes(b));
    if (sh && !CHUNG.some(x=>p.includes(x))) { const e = EL[sh[1]], g = GROUP[tenGod(ds, sh[1])], weak = !(dB===sh[0][1] || b===sh[0][1]); out.push(`원리로 보면 일지 ${dB}와 ${lab} ${b}는 ${weak?'중심 글자가 빠진 약한 반합':'반합'}으로 ${e} 기운에 묶이고, ${EL[ds]} 일간에게 ${e}${josa(e)} ${REL_WORD[g]}이라 ${g}이야.`); }
  }
  return out.slice(0,1);
}
export function sajuFocus(f, cat){
  if (!f) return '';
  const dB = f.day.h[1], yB = f.year.h[1], mB = f.month.h[1], nB = f.next.h[1];
  const dsI = STEMS.indexOf(f.day.stem);
  const linkNow = branchLinks([[dB,'일지(나와 생활 기반 자리)'],[yB,f.year.label+' 세운 지지'],[mB,'이번 달 월지']], dsI);
  const linkNext = branchLinks([[dB,'일지(나와 생활 기반 자리)'],[nB,f.next.label+' 세운 지지']], dsI);
  const collect = (list) => { const w = {}; for (const [god, at] of list) { const g = GROUP[god]; (w[g] = w[g] || []).push(`${at} ${god}`); } return w; };
  const now = collect([[f.day.branchGod,'일지'],[f.year.stemGod,f.year.label+' 세운 천간'],[f.year.branchGod,f.year.label+' 세운 지지'],[f.month.stemGod,'이번 달 천간'],[f.month.branchGod,'이번 달 지지']]);
  const nxt = collect([[f.day.branchGod,'일지'],[f.next.stemGod,f.next.label+' 세운 천간'],[f.next.branchGod,f.next.label+' 세운 지지']]);
  const focus = w => (FOCUS[cat]||[]).map(g => `${g}(${GROUP_MEAN[g]}): ${w[g]?w[g].join(', '):'없음'}`).join(' / ');
  const rels = w => { const base = RELS.filter(([pair]) => pair.every(g => w[g]) && pair.some(g => w[g].some(x=>!x.startsWith('일지'))) && pair.some(g => (FOCUS[cat]||[]).includes(g))); const LP = ['재생관','식상극관','관성극비겁','관인상생','인성극식상','식신생재','비겁극재','재극인']; const r = (['love','breakup'].includes(cat) ? base.slice().sort((a,b)=>LP.findIndex(x=>a[1].startsWith(x))-LP.findIndex(x=>b[1].startsWith(x))).map(x=>[x,0]) : base.map(x => [x, x[0].reduce((a,g)=>a+((FOCUS[cat]||[]).indexOf(g)<0?5:(FOCUS[cat]||[]).indexOf(g)),0)]).sort((a,b)=>a[1]-b[1])).slice(0,1).map(([x])=>x).map(([pair, t]) => `${t} [${pair.map(g=>w[g].join('·')).join(' + ')}]`); return r.length ? r.join(' / ') : '(이 시기엔 고를 관계 없음. 이 시기 십성 의미만 쓰고, 관계가 없다는 말은 하지 마)'; };
  return `[지금, ${f.year.label} 세운과 이번 달] 핵심 십성 → ${focus(now)}\n  같은 시기 안에서 계산된 관계 → ${rels(now)}${linkNow.length?'\n  지지 충·합 → '+linkNow.join(' / '):''}\n[다음 해, ${f.next.label} 세운] 핵심 십성 → ${focus(nxt)}\n  같은 시기 안에서 계산된 관계 → ${rels(nxt)}${linkNext.length?'\n  지지 충·합 → '+linkNext.join(' / '):''}\n(충은 나쁜 일이 아니라 움직임과 변화의 신호로만 풀어. 충·합·반합이 있으면 시기 판단에 한 번 쓰고, 고민의 두 길 중 어느 쪽에 힘을 싣는지 말해. 관계는 같은 시기 안의 기둥끼리만 성립해. 지금 기둥과 다음 해 기둥을 섞어 관계를 만들지 마. 관계명은 시기마다 위에 계산된 1개만 써(다른 관계명 추가 금지). 그 관계가 어느 기둥과 어느 기둥 사이인지 밝히고, 고민 속 어느 선택지에 힘을 싣는지로 끝내.)`;
}
function todayText(){
  const k = new Date(Date.now() + 9*3600000), y = k.getUTCFullYear(), m = k.getUTCMonth()+1, d = k.getUTCDate();
  const left = Math.round((Date.UTC(y,11,31) - Date.UTC(y,m-1,d))/86400000);
  return `${y}년 ${m}월 ${d}일 (올해 남은 날 ${left}일은 사용자가 올해 안의 마감을 말했을 때만 써, 다음 해 세운은 ${(m<2||(m===2&&d<4))?y:y+1}년 2월 4일경 입춘부터)`;
}
function condFilter(t, dream){
  if (!dream) return t;
  return String(t).split(/(?<=[.!?])\s+/).filter(x => { const m = x.match(/([가-힣]+)(으면|이면|하면|라면)(?=[\s,])/); if (!m) return true; const stem = m[1].slice(0, Math.max(1, m[1].length)); return dream.includes(stem) || dream.includes(stem.slice(0,1)+(stem[1]||'')); }).join(' ');
}
function bpText(bp, choice, dream=''){
  const f = bp.flow;
  const saju = f ? `일주 ${f.day.gz}(${f.day.h}) / 일간 ${bp.dm.id}(${bp.dm.h}) ${bp.dm.img}, 오행 ${f.day.el} - ${bp.dm.nat}. 강점: ${bp.dm.str}. 주의: ${bp.dm.caution}. 일지 십성: ${f.day.branchGod}
올해 세운 ${f.year.label} ${f.year.gz}(${f.year.h}): 천간 ${f.year.stemGod}(${f.year.stemMeaning}) / 지지 ${f.year.branchGod}(${f.year.branchMeaning})
다음 해 세운 ${f.next.label} ${f.next.gz}(${f.next.h}, 입춘 2월 4일경부터): 천간 ${f.next.stemGod}(${f.next.stemMeaning}) / 지지 ${f.next.branchGod}(${f.next.branchMeaning})
이번 달 월운 ${f.month.gz}(${f.month.h}): 천간 ${f.month.stemGod}(${f.month.stemMeaning}) / 지지 ${f.month.branchGod}(${f.month.branchMeaning})
(생일 날짜만으로 본 간단 명리. 월주·시주는 모름)\n${sajuFocus(f, bp.cat)}` : '없음';
  return `[해석 설계도 ${bp.version}]
꿈 유형: ${bp.typeName} / 사자성어: ${bp.idiom}(${bp.hanja}) = ${bp.idiomMeaning}
유형 뜻(고정): ${bp.typeMeaning} / 한 줄: ${bp.line}
기운 단계: ${bp.level}/5 ${bp.levelName} (${bp.levelDesc})
주인공 상징: ${bp.symbol.n}${bp.symbol.mods.length?` (꾸밈: ${bp.symbol.mods.join(', ')})`:''}
 - 전통 해몽 뜻(고정): ${condFilter(bp.symbol.t, dream)}
 - 심리적 뜻: ${bp.symbol.m}
다른 상징: ${bp.others.length?bp.others.map(o=>`${o.n}: ${condFilter(o.t, dream)}`).join(' / '):'없음'}
마지막 장면 행동: ${bp.action} / 감정: ${bp.emotion} / 결말: ${bp.ending}
감정 풀이: ${bp.open}
결말 풀이(고정): ${bp.end}
꿈 힌트: ${bp.hint}
고민 분야(${bp.catName}) 힌트: ${bp.catHint}
막힌 곳: ${bp.stuck.n} - ${bp.stuck.d} 해결 원칙: ${bp.stuck.fix}
2주 행동(고정): ${bp.twoWeeks}
피할 것: ${bp.avoid}
사주: ${saju}
장면 요약: ${(choice.scenes||[]).join(' → ')||'없음'}
[오늘 날짜] ${todayText()}
[분야 체크리스트] ${CHECKLIST[bp.cat]||''}
[십성이 가리키는 대상] ${TEN_TARGET}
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
const CLICHE = /(적혀\s*있지\s*않|나오지\s*않았|단정할\s*수\s*없|보장하지\s*않|자신을\s*믿어|스스로를\s*믿어|긍정적으로\s*생각|시간이\s*해결|다\s*잘\s*될\s*거|응원할게|힘내|화이팅|파이팅|자연스러운\s*고민|충분히\s*그럴\s*수|부족해서가\s*아니라|잘하고\s*있어|힘들었겠|마음이\s*복잡|움직이고\s*있다는\s*뜻|메모장에|생각을\s*정리해|산출|타당|성립|관건|실익|시나리오|합리적|예컨대|편이\s*낫|구조야|다른\s*상징이\s*없|기운\s*단계|설계된|역산해|계산해\s*봐|계산해봐|계산해\s*두|따져\s*계산|;|[가-힣](?:한다|이다|있다|없다|된다|만든다|낫다|크다|가깝다)\.)/g;
const PARTICLE = /(이랑|에서|으로|한테|에게|께서|이라|라고|하고|까지|부터|보다|처럼|은|는|이|가|을|를|에|랑|도|만|의|로|와|과|요)$/;
function userWords(inp){
  const text = [inp.concern, ...inp.answers].join(' ');
  const words = text.split(/[\s.,!?~'"“”‘’()\[\]·…]+/).map(w=>w.replace(PARTICLE,'')).filter(w=>w.length>=2 && /[가-힣A-Za-z0-9]/.test(w));
  return [...new Set(words)];
}
const textOf = r => [r.diagnosis,r.dreamRead,r.saju,...(r.issues||[]).flatMap(b=>[b.title,b.body]),...(r.options||[]).flatMap(o=>[o.name,o.fit,o.cost,o.next]),r.stuckText,r.hintText,r.today,r.week,r.month,r.sentence,...(r.branches||[]).flatMap(b=>[b.when,b.then]),r.avoidText].join(' ');
function codeCheck(r, inp){
  const all = Object.values(r).flatMap(v=>Array.isArray(v)?v.flatMap(b=>Object.values(b)):[v]).join(' ');
  const hard = (all.match(new RegExp(HARD.source,'g'))||[]).length + (all.match(new RegExp(META_WORD.source,'g'))||[]).length;
  const head = String(r.dreamRead||'').split(/(?<=[.!?])\s+/).slice(0,2).join(' ');
  const noTrad = /(전통|해몽|예부터|옛날부터|예로부터)/.test(head) ? 0 : 2;
  const cliche = (all.match(CLICHE)||[]).length;
  const words = userWords(inp);
  const used = words.filter(w=>textOf(r).includes(w)).length;
  return {hard: hard + noTrad, cliche, used, words: words.length, noTrad};
}
const META_WORD = /(설계도|기준서|A안|B안|\(고정\)|흉몽|불길|나쁜\s*징조|액운|불운|재앙|좋지\s*않은\s*꿈|나쁜\s*꿈|경고하는\s*꿈|조심하라는\s*꿈)/;
function scrub(s){
  // 금지 표현·내부 용어가 든 문장만 빼낸다 (결론에는 영향 없음)
  if (typeof s === 'string') s = s.replace(/\s*;\s*/g, ', ');
  if (typeof s !== 'string' || !(HARD.test(s) || META_WORD.test(s))) return s;
  return s.split(/(?<=[.!?。])\s+/).filter(x=>!HARD.test(x) && !META_WORD.test(x)).join(' ');
}
const SPLIT = /(?<=[.!?。])\s+/;
const norm = x => String(x).replace(/[\s.,!?~'"“”‘’()·…]/g,'');
const shingles = x => { const t = norm(x), o = new Set(); for (let i=0;i<t.length-2;i++) o.add(t.slice(i,i+3)); return o; };
function nearCopy(sent, fixedSh){
  const a = shingles(sent); if (a.size < 8) return false;
  for (const b of fixedSh) { let hit = 0; for (const g of a) if (b.has(g)) hit++; if (hit / a.size >= 0.6) return true; }
  return false;
}
function dedupe(s, fixed, fixedSh = []){
  // 화면에 따로 나가는 고정 문장을 AI 글이 그대로 베낀 문장은 뺀다
  if (typeof s !== 'string') return s;
  return s.split(SPLIT).filter(x=>{ const n = norm(x); return !(n.length>=12 && fixed.some(f=>f.includes(n)||n.includes(f))) && !nearCopy(x, fixedSh); }).join(' ');
}
const RECAP = /(꿈의\s*[가-힣]+\s*장면은|꿈에서\s*본|꿈이\s*(보여|가리|말해)|(사주|명리)(는|가|에서|로\s*보면|상으로)|세운|일지|십성|식신|상관|정관|편관|정인|편인|정재|편재|비견|겁재|꿈과\s*(사주|명리)|꿈(과|이랑)\s*명리|(사주|명리)(와|를|까지)\s*(함께|같이|합쳐)|꿈과\s*사주를|두\s*근거를\s*(합|함께))/;
function dropRecap(t){
  const parts = String(t||'').split(/(?<=[.!?])\s+/);
  const keep = parts.map(p => { if (!RECAP.test(p)) return p; const m = p.match(/^.*(?:서|니까|므로|라서|보면),\s*(.+)$/); return m && !RECAP.test(m[1]) && m[1].length >= 15 ? m[1] : null; }).filter(Boolean);
  return keep.length >= 2 ? keep.join(' ') : t;
}
const NO_SAJU = /(사주|명리|생년월일|세운|일주)/;
const PRESCRIBE = /(할\s*때라|해야|선명해진다|정해야|확인해야|확인할\s*때|세워야|고를\s*때|필요하다는|필요해|해야\s*한다는|하라는|하는\s*게\s*(맞|좋|낫)|확인하라|정하라|먼저\s*[가-힣]+\s*(해|하라))/;
function endDot(v){ return typeof v === 'string' && v.trim() && !/[.!?)」』'"]$/.test(v.trim()) ? v.trim() + '.' : v; }
function cleanChars(v){ return typeof v === 'string' ? v.replace(/(\d+만\s*원)\s*초과분/g, '$1 넘는 금액').replace(/초과분/g, '넘는 금액').replace(/디테일/g, '장면').replace(/구체화돼/g, '또렷해져').replace(/구체화된다/g, '또렷해진다').replace(/구체화된/g, '또렷해진').replace(/구체화되면/g, '또렷해지면').replace(/구체화해/g, '분명하게 해').replace(/구체화하/g, '분명하게 하').replace(/\b(today|week|month|homework)(\.\d+(\.\w+)?)?(?=[가-힣\s])/g, m => ({today:'오늘 할 일',week:'이번 주 할 일',month:'이번 달 할 일',homework:'숙제'})[m.split('.')[0]]).replace(/\b(options|issues|diagnosis|sentence|sendTo|summary|dreamRead|saju|closing)(\.\d+(\.\w+)?)?(에서|의|에)?\s*/g,'').replace(/[①②③④⑤]\s*/g,'').replace(/고민\s*글(에서|에)/g,'네 이야기$1').replace(/고민\s*글/g,'네 이야기').replace(/계산돼/g,'나와').replace(/선택지\s*[12](인|은|는|로|의)?\s*/g,'').replace(/계산된\s*/g,'').replace(/[\u0400-\u04FF\u0E00-\u0E7F\u0600-\u06FF\u3040-\u30FF\uFFFD]+/g,'').replace(/\s{2,}/g,' ').trim() : v; }
export function finalize(r, bp){
  if (r) for (const k of Object.keys(r)) { if (typeof r[k]==='string') r[k] = ['sendTo','summary'].includes(k) ? cleanChars(r[k]) : endDot(cleanChars(r[k])); else if (Array.isArray(r[k])) r[k] = r[k].map(b=>Object.fromEntries(Object.entries(b).map(([kk,vv])=>[kk,cleanChars(vv)]))); }
  if (r && !bp.flow) for (const k of ['summary','dreamRead','diagnosis','closing','today','week','month','homework']) if (r[k]) { const ps = String(r[k]).split(/(?<=[.!?])\s+/); const kp = ps.filter(p=>!NO_SAJU.test(p)); if (kp.length) r[k] = kp.join(' '); }
  if (r && r.closing) { let ps = String(r.closing).split(/(?<=[.!?])\s+/).filter(Boolean); if (ps.length > 2 && /(뜻|말)이야\.$/.test(ps[0])) { ps = [ps[0].replace(/(뜻|말)이야\.$/, '$1이니,') + ' ' + ps[1], ...ps.slice(2)]; } if (ps.length > 2) ps = [ps[0], ps[ps.length-1]]; r.closing = ps.join(' '); }
  if (r && r.dreamRead) { let ps = String(r.dreamRead).split(/(?<=[.!?])\s+/); if (ps.length >= 4 && PRESCRIBE.test(ps[ps.length-1])) ps = ps.slice(0,-1);
    const srcAll = [bp.inpText||''].join(' ');
    const JO = {이:'가',가:'가',을:'를',를:'를',은:'는',는:'는',과:'와',와:'와',으로:'로',로:'로',의:'의',이나:'나',이라:'라',이란:'란','':''};
    if (bp.cat !== 'money') ps = ps.map(p => p.replace(/(재물운|금전운|돈복|재물)(이나|이라|이란|으로|이|가|을|를|은|는|과|와|로|의)?/g, (m, w, j) => '좋은 기회' + (JO[j||''] ?? '')));
    const kept = ps.filter((p,i) => !(i > 0 && bp.cat !== 'money' && /태몽/.test(p)) && !(/다면/.test(p) && /(덤덤|이상했|서러|서운했|슬펐|무서웠|불안했|편안했)/.test(p) && !/(덤덤|이상|서러|서운|슬프|슬펐|무서|불안|편안)/.test(srcAll)));
    if (kept.length >= 3) ps = kept; r.dreamRead = ps.join(' '); }
  if (r && r.saju) { const ps = String(r.saju).split(/(?<=[.!?])\s+/); const kp = ps.filter(p => !/(분류해|확인해|정리해|적어|기록해|보내|연락해|물어봐|정해|만들어|해\s*봐)(\.|$|\s)/.test(p) || /(생재|생관|극인|극재|극관|극식상|극비겁|상생|비견|겁재|식신|상관|정재|편재|정관|편관|정인|편인|세운|월운|일지)/.test(p)); const kp2 = kp.filter(p => !/\d+\s*만\s*원/.test(p) || /(생재|생관|극인|극재|극관|극식상|극비겁|상생|세운|월운|일지)/.test(p)); if (kp2.length >= 3) r.saju = kp2.join(' '); }
  if (r && bp.moneyCalc) { let seen = 0; const g = bp.moneyCalc.goal.replace(' ', '\\s*'); const re = new RegExp(g, 'g'); const sub = t => typeof t === 'string' ? t.replace(re, m => (++seen <= 2 ? m : '목표액')) : t; for (const k of ['summary','dreamRead','saju','diagnosis']) r[k] = sub(r[k]); for (const k of ['issues','options']) if (Array.isArray(r[k])) r[k] = r[k].map(b => Object.fromEntries(Object.entries(b).map(([kk,vv]) => [kk, ['name','when','title'].includes(kk) ? vv : sub(vv)]))); for (const k of ['today','week','month','homework','closing']) r[k] = sub(r[k]); const dd2 = t => typeof t === 'string' ? t.replace(/목표액\s*목표액?/g, '목표액') : t; for (const k of ['summary','dreamRead','saju','diagnosis','today','week','month','homework','closing']) r[k] = dd2(r[k]); for (const k of ['issues','options']) if (Array.isArray(r[k])) r[k] = r[k].map(b => Object.fromEntries(Object.entries(b).map(([kk,vv]) => [kk, dd2(vv)]))); }
  if (r && (r.sendTo||'').trim()==='나에게' && String(r.sentence||'').length > 45) { const c = String(r.sentence).split(/(?<=[.!?,])\s+/)[0]; if (c.length <= 45) r.sentence = c.replace(/,$/,'.'); }
  if (r && r.diagnosis) r.diagnosis = dropRecap(r.diagnosis);
  if (r && Array.isArray(r.options) && r.options.length === 2) {
    if (r.options?.[0]?.when) r.options[0].when = String(r.options[0].when).replace(/안팎/g, '이하').replace(/(\d+\s*만\s*원|\d+\s*%|\d+\s*건|\d+\s*일)\s*(이면|면)(?=$|\s)/g, '$1 이상이면');
    const multi = /([가-힣](이고|하고|되고|있고|없고|줄고|맞고|면서|이며)\s|,\s*[가-힣]+(이|가)\s)/.test(String(r.options[0].when||''));
    r.options[1].when = multi ? '위 조건 중 하나라도 안 되면' : '위 조건이 안 되면';
    const [o0, o1] = r.options.map(o => ({w: String(o.when||'').trim().replace(/[.,]$/,''), n: String(o.name||'').trim().replace(/[.,]$/,'')}));
    const ok = o0.w && o1.w && /면$/.test(o0.w) && /면$/.test(o1.w) && o0.n && o1.n;
    const jo = (w, a, b) => { const c = w.charCodeAt(w.length-1); return (c >= 0xAC00 && c <= 0xD7A3 && (c - 0xAC00) % 28) ? a : b; };
    const mentions = p => [o0.n, o1.n].some(n => n.length >= 2 && p.includes(n)) || /(결론은|쪽이\s*맞아|하는\s*쪽으로\s*판단|중\s*하나를\s*정)/.test(p);
    { const ps = String(r.diagnosis||'').split(/(?<=[.!?])\s+/).filter(Boolean); const kp = ps.filter((p,i) => i < 2 || !mentions(p)).filter((p,i) => !(i >= 1 && mentions(p))); r.diagnosis = (kp.length ? kp : ps).slice(0,2).join(' '); if (bp.moneyCalc) { const L = bp.moneyCalc.nums[3], n = bp.moneyCalc.nums[4]; const all = r.diagnosis + ' ' + (r.issues||[]).map(x=>x&&x.body||'').join(' '); if (!all.includes(`${n}개월`)) r.diagnosis += ' ' + (r.diagnosis.includes(`${L}만`) ? `지금부터 새로 모으면 목표액까지 최소 ${n}개월이 걸려.` : bp.moneyCalc.text); } }
    if (r.month) { const ps = String(r.month).split(/(?<=[.!?])\s+/).filter(Boolean); const kp = ps.filter(p => !mentions(p) && !/(연락(해|하거나|하고|을\s*해)|메시지를\s*보내|보내\.|신청을?\s*시작|선택한\s*길|계약해|이사해|퇴사해|사직서)/.test(p)); if (!kp.length) kp.push('30일 동안 오늘과 이번 주에 모은 기록과 확인 결과를 한 장에 정리해 위 조건에 맞는지 표시해.'); if (kp.length) r.month = kp.join(' '); }
    for (const o of r.options) { const ps = String(o.fit||'').split(/(?<=[.!?])\s+/).filter(Boolean); const kp = ps.filter(p => overlap(p, String(r.options[0].when||'')) < 0.5 && !/이\s*길이야\.?$/.test(p)); if (kp.length) o.fit = kp.join(' '); }
    const conc = ok ? `결론은 ${o0.w} ${o0.n} 쪽, ${multi ? '그중 하나라도 안 되면' : '아니면'} ${o1.n} 쪽이야.` : `'${o0.n}'${jo(o0.n,'과','와')} '${o1.n}' 중 하나는 아래 확인 결과로 정해.`;
    if (!String(r.diagnosis||'').includes('결론은')) r.diagnosis = (String(r.diagnosis||'').trim() + ' ' + conc).trim();
    const decide = `이 결과로 '${o0.n}'${jo(o0.n,'과','와')} '${o1.n}' 중 하나를 정해.`;
    const hasDecide = t => /\d[^.]{0,40}(이면|면\s|넘으면|적으면|많으면)/.test(String(t||'')) || /(중\s*하나를\s*(정|골)|하나로\s*정|어느\s*쪽으로\s*갈지\s*정|(이면|넘으면|되면|충분하면)[^.]{0,60}(아니면|못\s*미치면|안\s*되면|모자라면|부족하면|적으면|낮으면|그렇지\s*않으면))/.test(String(t||'')) || (String(t||'').includes(o0.n) && String(t||'').includes(o1.n));
    if (bp.soonDeadline) { if (r.week && !hasDecide(r.week)) r.week = String(r.week).trim() + ' 이번 주 안에 ' + decide; }
    else if (r.month && !/30일째/.test(r.month) && !hasDecide(r.month)) r.month = String(r.month).trim() + ' 30일째에는 ' + decide;
    if (!bp.soonDeadline && /30일째/.test(String(r.month||''))) for (const k of ['today','week']) if (r[k]) { const ps = String(r[k]).split(/(?<=[.!?])\s+/); const bad = p => /(메시지|문자|카톡|연락|메일|사과)[^.]{0,25}(보내|보내고|전송)/.test(p) && !/보내지\s*말/.test(p) && !/(저장|초안|메모)/.test(p); if (ps.some(bad) && /(연락|보내|사과|메시지)/.test(o0.n + o1.n)) { let done = false; r[k] = ps.map(p => bad(p) ? (done ? '' : (done = true, '보낼 문장은 메모에 저장만 해 두고, 보낼지는 30일째에 정해.')) : (/보내지\s*말/.test(p) ? '' : p)).filter(Boolean).join(' '); } }
  }
  if (r && bp.flow && r.saju) {
    if (bp.flow && /삼합/.test(String(r.saju))) { const pl0 = principleLines(bp.flow); if (pl0.length) { const ps0 = String(r.saju).split(/(?<=[.!?])\s+/); let used = false; r.saju = ps0.map(p => /삼합/.test(p) ? (used ? '' : (used = true, pl0[0])) : p).filter(Boolean).join(' '); } }
  r.saju = String(r.saju).replace(/[해인사신][묘오유자][미술축진]\s*삼합의\s*([목화토금수])\s*(기운)?(으로|로)/g, '반합해 $1 기운으로').replace(/[해인사신][묘오유자][미술축진]\s*삼합/g, '반합').replace(/삼합/g, '반합').replace(/반합해\s*([목화토금수])\s*기운으로\s*반합해/g, '반합해 $1 기운으로 묶여').replace(/월지/g,'이번 달 지지').replace(/월간(?!\s*·)/g,'이번 달 천간').replace(/쪽이\s*맞아/g,'쪽에 힘이 실려');
    const fx = sajuFocus(bp.flow, bp.cat); const names = []; let per = ''; for (const line of fx.split('\n')) { const h = line.match(/^\[(지금|다음 해), ([^\]]+)\]/); if (h) per = h[1] === '지금' ? `${bp.flow.year.label} 세운과 이번 달 사이` : `${bp.flow.next.label} 세운`; const mm = line.match(/관계 → ([가-힣]+)\(([^)]*)\): ([^\[]+)\[/); if (mm) names.push({n:mm[1], d:mm[3].trim(), per}); }
    const miss = names.filter((x,i,a) => a.findIndex(y=>y.n===x.n)===i && !r.saju.includes(x.n));
    if (miss.length) { const ps = String(r.saju).split(/(?<=[.!?])\s+/); const last = ps.length > 1 && /(생일 날짜|월주|시주)/.test(ps[ps.length-1]) ? ps.pop() : null; for (const x of miss.slice(0,1)) ps.push(`${x.per}에는 ${x.n}도 걸려 있는데, ${x.d}이야.`); if (last) ps.push(last); r.saju = ps.join(' '); }
  }
  if (r && bp.flow && r.saju && !(/일간에게/.test(r.saju) && /오행/.test(r.saju))) { const pl = principleLines(bp.flow); if (pl.length) { const ps = String(r.saju).split(/(?<=[.!?])\s+/); const BR = {자:'子',축:'丑',인:'寅',묘:'卯',진:'辰',사:'巳',오:'午',미:'未',신:'申',유:'酉',술:'戌',해:'亥'}; const pair = ((pl[0]||'').match(/([子丑寅卯辰巳午未申酉戌亥]).*?([子丑寅卯辰巳午未申酉戌亥])/)||[]).slice(1); const hasPair = p => pair.length === 2 && pair.every(h => p.includes(h) || Object.entries(BR).some(([k,v]) => v===h && new RegExp(`(^|[^가-힣])${k}(와|과|는|은|가|이|의|\\s|,|·|\\)|$)`).test(p)));
        const hi = ps.findIndex(p => /(반합|육합|오미합|합으로|합이|합은|합해|합하|합,|[해묘오]와\s*미|[해묘오]의\s*합)/.test(p) || (hasPair(p) && /(묶|합)/.test(p))); if (hi >= 0) { const g = (pl[0].match(/(비겁|식상|재성|관성|인성)이야\.$/)||[])[1]; const near = ps.slice(hi, hi+3).join(' '); if (!/(일간|오행)/.test(String(r.saju)) && !(g && near.includes(g))) { const keepAux = /보조\s*근거/.test(ps[hi]); ps.splice(hi, 1, ...pl.filter(x => keepAux || !/보조 근거/.test(x) || !/근거/.test(ps.join(' ')))); } r.saju = ps.join(' '); } else { const last = ps.length > 1 && /(생일 날짜|월주|시주)/.test(ps[ps.length-1]) ? ps.pop() : null; r.saju = [...ps, ...pl, '이 묶임은 이번 고민에서 보조 근거로만 봐.', ...(last?[last]:[])].join(' '); } } }
  if (r && r.closing) r.closing = dropRecap(r.closing);
  const fixed = [bp.open,bp.end,bp.hint,bp.catHint,bp.twoWeeks,bp.avoid,bp.letter,bp.typeMeaning,bp.symbol.t,...bp.others.map(o=>o.t)]
    .flatMap(t=>String(t).split(SPLIT)).map(norm).filter(n=>n.length>=12);
  const fixedSh = [bp.hint,bp.catHint,bp.stuck.fix,bp.stuck.d,bp.symbol.m,bp.symbol.t,bp.open,bp.end,bp.typeMeaning,bp.twoWeeks,bp.avoid,...bp.others.map(o=>o.t)].flatMap(t=>String(t).split(SPLIT)).filter(t=>norm(t).length>=10).map(shingles);
  const out = {};
  for (const [k,v] of Object.entries(r)) out[k] = Array.isArray(v) ? v.map(b=>Object.fromEntries(Object.entries(b).map(([kk,vv])=>[kk,scrub(vv)]))) : (['sentence','summary','homework'].includes(k) ? scrub(v) : dedupe(scrub(v), fixed, fixedSh));
  // 금지 표현을 빼고 나서 빈 칸이 되면 기준서의 고정 문장으로 채운다
  const fb = {closing:`${bp.idiom}, ${bp.idiomMeaning}. 이번 꿈은 그 말을 너한테 해주러 온 거야.`, today:bp.twoWeeks, week:bp.stuck.fix, month:bp.twoWeeks, summary:bp.line, dreamRead:`${bp.symbol.t} ${bp.end}`, diagnosis:`${bp.line}. ${bp.catHint}`};
  for (const [k,v] of Object.entries(fb)) if (!out[k] || !String(out[k]).trim()) out[k] = v;
  if (!out.homework || norm(out.homework).length < 15) out.homework = bp.twoWeeks;
  return out;
}

const DRAFTS = 1; // 2026-12-19 로로: 1회 2원 상한 → 1개 // 초안 동시 생성 수(1이면 비용 절반)
const EXTRA_CALLS = false; // 재작성 호출 끔(2원 상한)
const REVIEW_ON = false; // 검수 단계 켜기/끄기 (r8)
const REVIEW_RULES = `너는 꿈 해몽 리포트의 편집장이야. 초안 JSON을 받아서 같은 구조의 완성본 JSON을 돌려줘. 좋은 내용은 살리고 아래 문제만 고쳐. 새 정보를 지어내지 마.
점검 순서
1. 사실: 꿈 글·고민 글에 없는 장면, 대사, 감정, 숫자, 사람, 상황(예: 정기 면담, 목표 직무가 없다는 말)을 지우거나 '만약 ~라면'으로 바꿔. 꿈 속 주어를 바꾼 곳은 바로잡아.
2. 사주: 설계도의 십성·관계 목록에 없는 관계명이나 다른 시기 기둥을 섞은 관계는 지워. 고민 속 사람·일·돈과 십성 짝짓기가 맞는지 봐.
3. 날짜와 숫자: 오늘 날짜 기준 남은 기간이 맞는지, 사용자 숫자로 한 계산이 맞는지 다시 계산해. 같은 날짜·숫자 사실이 여러 칸에 반복되면 한 곳만 남겨.
4. 반복: 같은 행동, 같은 확인 항목, 같은 조건문이 두 칸 이상에 있으면 가장 맞는 칸에만 남기고 다른 칸은 새로운 내용으로 바꾸거나 줄여. '~가 아니라 ~' 틀은 전체 2번까지, 방어 문장('단정할 수 없어', '보장하지 않아')은 saju 끝 한계 고지 말고는 1번까지.
5. 칸 역할: dreamRead·saju에 행동 지시가 있으면 빼. 시간이 붙은 행동은 today/week/month/homework에만. homework는 today/week/month와 다른 2주 습관형 행동이어야 하고 고민과 직접 상관있어야 해. branches 두 개는 같은 축의 두 갈래여야 해. options.next는 질문이 아닌 실행 단계.
6. 일관성: summary, diagnosis, closing의 결론과 강도를 맞춰. sentence가 리포트의 원칙(예: 목적 하나만)과 어긋나면 고쳐. sentence는 고민 글에 나온 실제 인물에게 보내는 말이거나, 상대가 없으면 붙여 쓸 규칙 한 줄이어야 해.
7. 문체: 전부 자연스러운 반말. 해라체(~다.), 보고서·번역투(산출, 타당, 성립, 관건, 실익, 시나리오, 합리적, 예컨대), 위로 상투어, 내부 용어(설계, 분류, 기운 단계, 적혀 있지 않아)는 고쳐.
8. 금지: 흉몽·불길·경고 같은 부정 해석, 예언·단정, 의학·법률·투자 판단.
9. 선택지: 사용자가 망설이는 두 길이 options에 있는지, diagnosis의 쟁점 축과 맞는지 확인하고 아니면 고쳐.
10. 처방 순서: today는 다른 칸의 결과 없이 오늘 끝낼 수 있어야 해. week·month에서 나오는 결과를 today가 미리 쓰면 순서를 바로잡아. sentence에 나온 시점(다음 회의 등)이 처방 일정과 맞는지 봐. 윗사람에게 보내는 말은 문제 제기가 아니라 요청형으로.
11. 사주 카드 연결: 일지, 올해 세운, 이번 달 월운, 다음 해 세운이 각각 한 번은 고민과 이어지는지 확인하고, 빠졌으면 한 문장씩 보태. 한계 고지는 saju 끝의 독립된 한 문장.
12. 꿈 원문의 고유 장면(예: 말없이 웃음, 예전 시골집, 엄청 큰 뱀, 돈이 더 들어 있음)이 dreamRead에서 해석되는지 확인하고, 근거 상자 문장을 다시 말한 부분은 한 문장 이내로 줄여. 사용자가 쓰지 않은 감정을 채워 넣은 곳은 지워.
13. 오해를 부르는 말('동거', 관계를 '마무리', 몸 상태 단정, 학교·회사 일정 일반화)을 고쳐.
분량은 초안과 비슷하게 유지하고, 고칠 게 없는 칸은 그대로 둬. 반드시 완성된 전체 JSON을 돌려줘.`;
async function reviewReport(inp, choice, bp, draft, msLeft){
  const user = `${bpText(bp, choice)}\n\n${userBlock(inp)}\n\n[초안 JSON]\n${JSON.stringify(draft)}`;
  return callModel({name:'dream_report', system: REVIEW_RULES, user, schema: WRITE_SCHEMA, maxOut: 12000, effort:'low', ms: msLeft});
}

// ── 부분 교정: 코드가 찾은 문제가 있는 칸만 다시 쓴다(전체 재작성 금지) ──
const POLISH_ON = false; // 2원 상한으로 끔(교정 1회 약 1원)
const BAD_CHARS = /[\u0400-\u04FF\u0E00-\u0E7F\u0600-\u06FF\u3040-\u30FF\uFFFD]/;
const POLISH_META = /(꿈에\s*(나오지|없)[^.]*(않을게|보태지|빼겠|뺄게)|보태진\s*않|교정|수정했|고쳤어|점검 결과|원문)/;
const POLISH_SCHEMA = obj({fixes: arr(obj({path:str, text:str}),0,6)});
const POLISH_PATHS = /^(options\.[01]\.(when|name)|sendTo|summary|dreamRead|saju|diagnosis|today|week|month|homework|sentence|closing|issues\.[0-2]\.body|options\.[01]\.(fit|cost|next))$/;
function fieldList(r){
  const out = [];
  for (const [k,v] of Object.entries(r)) { if (Array.isArray(v)) v.forEach((b,i)=>Object.entries(b).forEach(([kk,vv])=>out.push([`${k}.${i}.${kk}`, String(vv)]))); else if (typeof v==='string' && !['sendTo','comfort'].includes(k)) out.push([k, v]); }
  return out;
}
export function repeats(r){
  const cnt = new Map();
  const add = (p, f) => { const e = cnt.get(p) || {n:0, f:new Set()}; e.n++; e.f.add(f); cnt.set(p, e); };
  for (const [f, t] of fieldList(r)) {
    for (const m of t.matchAll(/\d[\d,.]*\s*(?:만\s*원|천\s*원|원|시간|년차|개월|주|일|살|%|번|건)/g)) add(m[0].replace(/\s+/g,' '), f);
    const w = t.replace(/[^가-힣0-9a-zA-Z ]/g,' ').split(/\s+/).filter(Boolean);
    for (let i=0;i<w.length-1;i++){ const a=w[i].replace(/(은|는|이|가|을|를|에|의|과|와|도|로|으로|에서)$/,''), b=w[i+1].replace(/(은|는|이|가|을|를|에|의|과|와|도|로|으로|에서|이야|야)$/,''); if (a.length>=2 && b.length>=2) add(a+' '+b, f); }
  }
  return [...cnt.entries()].filter(([p,e]) => e.n >= 4 && e.f.size >= 3).map(([p,e]) => ({p, n:e.n, f:[...e.f]})).sort((a,b)=>b.n-a.n).slice(0,4);
}
function overlap(a, b){ const A = shingles(a), B = shingles(b); if (!A.size || !B.size) return 0; let n = 0; for (const x of A) if (B.has(x)) n++; return n / Math.min(A.size, B.size); }
const OPT_STOP = /^(하기|먼저|바로|계속|지금|그냥|일단|당분간|조금|더)$/;
function optMismatch(r){
  const tgt = [r.diagnosis, r.month, r.summary].join(' ');
  return (r.options||[]).map(o => String(o.name||'')).filter(n => { const w = n.replace(/[^가-힣0-9 ]/g,' ').split(/\s+/).map(x=>x.replace(/(하기|기|을|를|에|의|로|으로)$/,'')).filter(x=>x.length>=2 && !OPT_STOP.test(x)); return w.length && !w.some(x => tgt.includes(x)); });
}
const WHEN_EASY = /(나누면|정하면|말하면|해\s*보면|시작하면|이야기하면|공유하면|확인하면)$/;
export function whenIssues(r, inp){
  const p = []; const w = String(r.options?.[0]?.when||'').trim();
  if (/(않고|않으면|못하고|안\s*되고)/.test(w)) p.push(`options.0.when '${w}'에 부정이 엮여 있어. options[0]은 무게를 더 지는 길이고 when은 그 길을 고를 긍정 조건(~가 줄면, ~가 합의되면)이어야 해. 필요하면 options[0]과 options[1]의 name·fit·cost·next를 서로 맞게 다시 써.`);
  const axes = w.split(/(?<=[가-힣](?:고|며|이고|하고))\s+/).filter(Boolean);
  if (w && axes.some(a => !/\d/.test(a) && !/(절반|이상|이하|이내|미만|넘|없|합의|차단|언팔|답장|배|분의)/.test(a))) p.push(`options.0.when '${w}'에 판정 기준이 없어. 숫자나 '절반 이상', '~보다 줄면'처럼 맞는지 아닌지 바로 가릴 수 있는 기준으로 다시 써(diagnosis·issues에서 쓴 숫자를 활용).`);
  if (/한\s*번\s*(이상|이라도)/.test(w)) p.push(`options.0.when '${w}'은 한 번 있었던 일로 판정해. '2주 중 절반 이상'처럼 기간과 비율로 다시 써.`);
  if (/확인되면$/.test(w) && !/(이상|이하|안이|넘|줄|늘|절반|없|충당|합의|\d)/.test(w)) p.push(`options.0.when '${w}'은 결과와 상관없이 참이 돼. 확인 결과가 어떤지(~가 절반 이상이면, ~로 충당되면)로 다시 써.`);
  const src = [inp?.concern||'', ...(inp?.answers||[])].join(' ');
  if (!w || !/면$/.test(w)) p.push("options.0.when이 '~면'으로 끝나는 조건이 아니야.");
  else if (WHEN_EASY.test(w)) p.push(`options.0.when '${w}'은 하기만 하면 참이 되는 조건이야. 확인 결과가 어떤지(예: ~가 줄면, ~가 지원되면, ~가 없으면)로 다시 써.`);
  if (/(숨이?\s*막|잠을?\s*못|두근|불면|체해|아파)/.test(src) && /(재직|버티|남|머무|유지|계속)/.test(String(r.options?.[0]?.name||'')) && !/(숨|잠|몸|증상|두근)/.test(w)) p.push("버티는 쪽 options.0.when에 몸 신호(숨 막힘 등)가 줄었는지가 빠졌어. 넣어서 다시 써.");
  return p;
}
export function polishProblems(r, inp){
  const p = [...whenIssues(r, inp)];
  const src = [inp?.concern||'', ...(inp?.answers||[])].join(' ');
  for (const n of optMismatch(r)) p.push(`선택지 '${n}'이 diagnosis의 조건부 결론과 month 어디에도 안 나와. diagnosis ③을 'A가 확인되면 (선택지1), 아니면 (선택지2)'처럼 두 선택지에 1:1로 대응하게 고치고, month의 30일째 결정 기준도 두 선택지 중 하나를 고르는 기준으로 맞춰.`);
  if (/(전\s*남친|전\s*여친|전\s*애인|그\s*사람)/.test(r.sendTo||'') && /\?/.test(r.sentence||'')) p.push('sentence가 답을 요구해(물음표). 첫 연락은 답을 요구하지 않는다는 원칙대로, 물음 없이 하고 싶은 말 하나만 담아 다시 써.');
  if (/^(엄마|아빠|부모님|언니|오빠|누나|형)$/.test((r.sendTo||'').trim()) && !/(때문|서|라서|니까|해서)/.test(String(r.sentence||''))) p.push('가족에게 보내는 sentence에 이유 한 구절(예: 회사까지 왕복 3시간이라서)이 없어. 이유 + 계획 + 부탁 순서로 다시 써.');
  if (/(님|팀장|교수|선배|상사)/.test((r.sendTo||'').trim()) && (() => { const f = String(r.sentence||'').split(/(?<=[.!?])\s+/)[0]||''; const c1 = f.replace(/^[^,]{0,6}님,\s*/,'').split(',')[0]; return !/(여쭤|부탁|요청|드려도|주실|해\s*주시|가능할지|괜찮으시)/.test(f) || /(때마다|매번|계속|자꾸|바뀌어|어려워|힘들어)/.test(c1); })()) p.push('윗사람에게 보내는 sentence가 요청으로 시작하지 않아. 첫 문장을 요청(예: ~를 여쭤보고 싶습니다)으로 시작하게 다시 써.');
  const PERSON = src.match(/(전\s*남친|전\s*여친|전\s*애인|교수님|팀장님|엄마|아빠|남친|여친|친구)/);
  if ((r.sendTo||'').trim()==='나에게' && PERSON) p.push(`고민 글에 '${PERSON[1]}'이 있는데 sendTo가 '나에게'야. sendTo를 '${PERSON[1]}'로 바꾸고 sentence도 그 사람에게 보낼 말로 다시 써(답을 요구하지 않는 서술형).`);
  { const nums = (String(r.sentence||'').match(/\d+/g)||[]); const okN = new Set([...(src.match(/\d+/g)||[]), ...fieldList(r).filter(x=>!/^sentence$/.test(x[0])).flatMap(x=>x[1].match(/\d+/g)||[])]); const bad = nums.filter(n => !okN.has(n)); if (bad.length) p.push(`sentence의 숫자(${bad.join(', ')})가 리포트 어디에도 근거가 없어. 리포트에 나온 숫자만 쓰거나 숫자를 빼고 다시 써.`); }
  if (String(r.dreamRead||'').length < 330) p.push(`dreamRead가 ${String(r.dreamRead||'').length}자로 짧아. 350~450자로, 꿈 글의 장면 하나하나가 무엇을 뜻하는지 더 풀어서 다시 써(한 문장 90자 이내).`);
  if (String(r.closing||'').split(/(?<=[.!?])\s+/).filter(Boolean).length > 2) p.push('closing이 3문장 이상이야. 사자성어 뜻을 상황에 잇는 문장 하나와 먼저 세울 기준 한 문장, 딱 2문장으로 다시 써.');
  if ((r.sendTo||'').trim()==='나에게' && String(r.sentence||'').length > 40) p.push('sentence가 40자를 넘어. 공백 포함 40자 이내, 숫자가 든 지킬 규칙 한 줄로 줄여.');
  if (/(모아\s*둔|저축(액|한\s*돈)?(이|은)?\s*(거의\s*)?없|잔고가\s*없|보유액)/.test(fieldList(r).map(x=>x[1]).join(' ')) && !/(모아\s*둔|잔고|통장에)/.test(src)) p.push('사용자는 모아 둔 돈(보유액)을 말한 적이 없어. 보유액이 없다고 전제한 문장을 고쳐(확인할 대상으로만 써).');
  for (const x of repeats(r).filter(x=>x.n>=4)) p.push(`'${x.p}'가 ${x.n}번 나와(${x.f.join(', ')}). 숫자·판단이 꼭 필요한 칸 3곳까지만 남기고, 나머지 칸에서는 그 구절을 빼고 그 칸 문장만 자연스럽게 다시 써(가리킬 말이 앞에 없는 '그 기간', '그 금액' 같은 지시어 금지).`);
  if (overlap(r.homework||'', r.today||'') >= 0.35) p.push('homework가 today와 같은 행동이야. homework를 2주 동안 반복하는, 횟수·기록이 있는 다른 습관 행동으로 바꿔.');
  if (/흔히\s*쓰는\s*기준|흔한\s*기준/.test(fieldList(r).map(x=>x[1]).join(' ')) && !/(30\s*%|주거비)/.test(fieldList(r).map(x=>x[1]).join(' '))) p.push("'흔히 쓰는 기준'은 경험칙 수치에만 쓰는 말이야. 단순 계산 앞에 붙은 곳은 그 말만 빼.");
  return p;
}
const POLISH_RULES = `너는 꿈 해몽 리포트의 교정자야. 리포트 전체를 다시 쓰지 말고, 문제가 있는 칸만 골라 그 칸의 완성된 새 문장을 돌려줘.
반드시 지킬 것
- 고친 칸도 원래 분량과 비슷하게. 원래 있던 숫자 계산, 날짜, 체크 항목, 조건부 판단은 사실 오류가 아니면 그대로 살려.
- 말투는 원문과 같은 자연스러운 반말. 새 정보를 지어내지 마.
- 받는 사람(sendTo)은 [코드가 찾은 문제]가 바꾸라고 할 때만 바꿔. 전 애인에게 보내는 문장은 물음 없이 서술형으로.
- path는 sendTo, summary, dreamRead, saju, diagnosis, today, week, month, homework, sentence, closing, issues.0.body~issues.2.body, options.0.fit/cost/next, options.1.fit/cost/next 중 하나.
- 고칠 게 없으면 fixes를 빈 배열로.
점검할 것(아래 [코드가 찾은 문제]를 먼저, 그다음 1~3을 확인)
고친 문장 안에 '꿈에 나오지 않았으니', '고쳤어' 같은 점검 메모를 쓰지 마. 한국어만 써.
1. 결론 일치: options 두 when 조건과 summary·today·week가 같은 판단인지. 남은 기간으로 불가능한 경로를 when에 두지 마(when은 고치지 말고 다른 칸을 맞춰).
2. 사실: dreamRead에 꿈 글에 없는 장면(표정, 대사, 행동, 사람)이 있으면 그 부분만 빼. 어느 칸이든 고민 글에 없는 사실(보유액, 일정, 이미 한 일)을 전제했으면 빼거나 '만약 ~라면'으로.
4. 칸끼리 모순: 한 칸은 어떤 자료를 쓰라고 하고 다른 칸은 그 자료로 판단하지 말라고 하면 하나로 맞춰. 계산식은 (목표액 - 이미 모은 돈) ÷ 한 달에 모을 수 있는 돈처럼 맞게.
3. 시점: today/week에 아직 일어나지 않은 일(다음 회의 후 수정본 등)을 이미 있는 것처럼 쓴 곳.`;
async function polishReport(inp, r, msLeft, lab=null){
  const probs = polishProblems(r, inp);
  if (!probs.length) return {r, usage:null, n:0, probs:0};
  const user = `${userBlock(inp)}\n\n[코드가 찾은 문제]\n${probs.length ? probs.map((x,i)=>`${i+1}. ${x}`).join('\n') : '없음'}\n\n[리포트 JSON]\n${JSON.stringify(r)}`;
  const P = await callModel({name:'dream_polish', system: POLISH_RULES, user, schema: POLISH_SCHEMA, maxOut: 5000, effort:'low', ms: msLeft, ...(lab?{model:lab}:{})});
  if (!P.data) return {r, usage:null, n:0};
  const out = JSON.parse(JSON.stringify(r)); let n = 0;
  for (const f of (P.data.fixes||[])) {
    if (!POLISH_PATHS.test(f.path) || !f.text || HARD.test(f.text) || META_WORD.test(f.text) || BAD_CHARS.test(f.text) || POLISH_META.test(f.text)) continue;
    const seg = f.path.split('.');
    const old = seg.length === 1 ? out[seg[0]] : out[seg[0]]?.[+seg[1]]?.[seg[2]];
    if (typeof old !== 'string' || (f.path !== 'sendTo' && f.path !== 'sentence' && (f.text.length < old.length * 0.55 || f.text.length > old.length * 1.6))) continue;
    if (f.path === 'sendTo' && !probs.some(x => x.includes('sendTo를'))) continue;
    if (/^(diagnosis|summary|issues\.\d\.body|dreamRead)$/.test(f.path)) { const uw = userWords(inp); const hit = t => uw.filter(w => String(t).includes(w)).length + (String(t).match(/\d+/g)||[]).length; if (hit(f.text) < hit(old)) continue; if (f.path === 'diagnosis' && /두\s*가지로\s*판단/.test(f.text) && !/(첫째|하나는|①)/.test(f.text)) continue; }
    if (f.path === 'sentence' && (r.sendTo||'').trim()==='나에게' && f.text.length > 40) continue;
    if (seg.length === 1) out[seg[0]] = f.text; else out[seg[0]][+seg[1]][seg[2]] = f.text;
    n++;
  }
  return {r: out, usage: P.usage, n, probs: probs.length};
}

export function deadlineInfo(inp, now = new Date()){
  const t = [inp.concern, ...(inp.answers||[])].join(' ');
  const k = new Date(now.getTime() + 9*3600000);
  const end = Date.UTC(k.getUTCFullYear(), 11, 31), today = Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate());
  const left = Math.round((end - today)/86400000);
  const soon = /(올해\s*안|연말|올해까지|이번\s*달\s*안)/.test(t) && left <= 30;
  return {soonDeadline: soon};
}
export function moneyCalc(inp){
  const t = [inp.concern, ...(inp.answers||[])].join(' ');
  const sal = t.match(/(월급|실수령|월\s*수입)\s*(\d{2,4})\s*만?/), card = t.match(/카드값(이|은)?\s*(\d{2,4})\s*만?/), goal = t.match(/(\d{2,5})\s*만\s*원?\s*(은|을|는|이)?\s*(꼭\s*)?모으/);
  if (!sal || !card || !goal) return null;
  const S = +sal[2], C = +card[2], G = +goal[1]; const L = S - C; if (L <= 0) return null;
  const n = Math.ceil(G / L);
  return {key: `최소 ${n}개월`, text: `카드값을 빼면 한 달에 모을 수 있는 돈은 많아야 ${L}만 원이라, 지금부터 새로 모으면 목표액까지 최소 ${n}개월이 걸려.`, goal: `${G}만 원`, nums: [S, C, G, L, n]};
}
async function writeReport(inp, choice, bp, lab=null){
  lab = lab || REPORT_MODEL;
  const sys = `${VOICE}\n\n${WRITE_RULES}`;
  Object.assign(bp, deadlineInfo(inp), {moneyCalc: moneyCalc(inp), inpText: [inp.dream, inp.concern, ...(inp.answers||[])].join(' ')});
  const user = `${bpText(bp, choice, inp.dream)}\n\n${userBlock(inp)}`;
  const opts = {name:'dream_report', system:sys, user, schema:WRITE_SCHEMA, maxOut:5000, effort:'none', ms:60000, ...(lab?{model:lab}:{})};
  const words = userWords(inp).length;
  const need = Math.min(4, Math.max(1, Math.floor(words/3)));
  const t0 = Date.now();
  const [A, A2] = await Promise.all([callModel(opts), DRAFTS > 1 && !lab ? callModel(opts) : Promise.resolve({})]);
  if (!A.data && !A2.data) return {error:A.error||A2.error||'upstream'};
  const drafts = [];
  for (const [k, X] of [['A', A], ['A2', A2]]) if (X.data) {
    const pre = finalize(JSON.parse(JSON.stringify(X.data)), bp);
    drafts.push({k, r:X.data, usage:X.usage, chk:{...codeCheck(X.data, inp), probs: polishProblems(pre, inp).length + whenIssues(X.data, inp).length + (bp.dm && String(X.data.saju||'').trim().length < 120 ? 5 : 0)}});
  }
  // 생년월일이 있는데 사주 칸이 빈 초안만 있으면 한 번 다시 쓴다.
  if (EXTRA_CALLS && bp.dm && drafts.every(d => String(d.r.saju||'').trim().length < 120) && Date.now() - t0 < 45000) {
    const S = await callModel({...opts, ms: Math.max(20000, 84000 - (Date.now() - t0)), system: sys + `\n\n(앞선 글에서 saju 칸이 비었어. 설계도의 사주 재료로 saju 칸을 반드시 채워.)`});
    if (S.data) { const pre = finalize(JSON.parse(JSON.stringify(S.data)), bp); drafts.push({k:'S', r:S.data, usage:S.usage, chk:{...codeCheck(S.data, inp), probs: polishProblems(pre, inp).length + whenIssues(S.data, inp).length + (String(S.data.saju||'').trim().length < 120 ? 5 : 0)}}); }
  }
  // 비용을 아끼려고 기본은 1번만 쓴다. 금지 표현이 있거나 사용자 말을 너무 적게 썼을 때만 1번 다시 쓴다.
  if (REVIEW_ON && Date.now() - t0 < 40000) {
    const C = await reviewReport(inp, choice, bp, A.data, Math.max(20000, 84000 - (Date.now() - t0)));
    if (C.data) { const chk = codeCheck(C.data, inp); return {report: finalize(C.data, bp), pick:{chosen:'R', totals:[{k:'A',total:0,chk:drafts[0].chk},{k:'R',total:0,chk}], note:''}, usage:[A.usage, C.usage]}; }
  }
  drafts.sort((x,y)=>(x.chk.hard*8+x.chk.cliche*3+x.chk.probs*4)-(y.chk.hard*8+y.chk.cliche*3+y.chk.probs*4));
  if (EXTRA_CALLS && !REVIEW_ON && Date.now() - t0 < 28000 && (drafts[0].chk.hard >= 2 || drafts[0].chk.cliche >= 3 || drafts[0].chk.used < need)) {
    const B = await callModel({...opts, ms: Math.max(20000, 84000 - (Date.now() - t0)), system: sys + `\n\n(앞선 글이 기준에 못 미쳤어. 위로 상투어와 단정을 빼고, 근거와 그 분야 현실 기준을 더 구체적으로, 사용자가 쓴 사실을 분석 재료로 더 많이 써서 다시 써.)`});
    if (B.data) drafts.push({k:'B', r:B.data, usage:B.usage, chk:codeCheck(B.data, inp)});
  }
  for (const d of drafts) d.total = 100 - d.chk.hard*8 - d.chk.cliche*3 - (d.chk.probs||0)*4 + Math.min(d.chk.used,8);
  drafts.sort((x,y)=>y.total-x.total);
  const best = drafts[0];
  const usage = drafts.map(d=>d.usage);
  if (POLISH_ON && Date.now() - t0 < 45000) {
    const pre = finalize(JSON.parse(JSON.stringify(best.r)), bp);
    const Pz = await polishReport(inp, pre, Math.min(30000, Math.max(12000, 80000 - (Date.now() - t0))), lab);
    if (Pz.usage) { usage.push(Pz.usage); best.r = Pz.r; best.polished = Pz.n; }
  }
  return {report: finalize(best.r, bp), pick:{chosen:best.k, totals:drafts.map(d=>({k:d.k,total:d.total,chk:d.chk})), note:''},
    usage};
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
    const opts = {name:'dream_extract', system:EXTRACT_SYSTEM, user:userBlock(inp), schema:EXTRACT_SCHEMA, maxOut:2000, effort:'none', ms:30000};
    const a = await callModel(opts);
    const ok = x => x && Array.isArray(x.scenes) && x.scenes.length;
    if (!ok(a.data)) return res.status(a.error==='paused'||a.error==='busy'?503:502).json({error:a.error||'upstream'});
    const m = mergeExtract(a.data, null);
    cueGuard(m.choice, inp.dream);
    if (m.choice.distress === 'none' && /(숨이?\s*막|잠을?\s*못\s*자|눈물이?\s*나|가슴이?\s*답답|너무\s*지쳐|번아웃)/.test([inp.concern, ...(inp.answers||[])].join(' '))) m.choice.distress = 'low';
    console.log(JSON.stringify({event:'dream_extract',version:VERSION,distress:m.choice.distress,usage:a.usage}));
    return res.status(200).json({version:VERSION, ...m, ticket:newTicket(inp), ...(labModel(req)?{usage:a.usage}:{})});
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
    const lab = labModel(req);
    const r = await writeReport(inp, choice, bp, lab);
    if (r.error) return res.status(r.error==='paused'||r.error==='busy'?503:502).json({error:r.error});
    { let seen = 0; const dd = v => typeof v === 'string' ? v.replace(/예를\s*들(어|면)\s*,?\s*/g, m => (++seen <= 1 ? m : '')) : Array.isArray(v) ? v.map(dd) : (v && typeof v === 'object') ? Object.fromEntries(Object.entries(v).map(([k,x]) => [k, dd(x)])) : v; for (const k of ['diagnosis','issues','options','dreamRead','saju']) r.report[k] = dd(r.report[k]); for (const k of ['summary','today','week','month','homework','closing','sentence']) if (typeof r.report[k] === 'string') r.report[k] = r.report[k].replace(/예를\s*들(어|면)\s*,?\s*/g, ''); for (const k of ['today','week','month','homework']) if (typeof r.report[k] === 'string') r.report[k] = r.report[k].replace(/(아래|위)\s*문장/g, '보낼 문장'); }
    if (choice.distress === 'none') r.report.comfort = '';
    if (!bp.dm) r.report.saju = '';
    console.log(JSON.stringify({event:'dream_read',version:VERSION,lab:lab||undefined,type:bp.type,level:bp.level,cat:inp.cat,pick:r.pick.chosen,totals:r.pick.totals.map(t=>t.total),used:r.pick.totals.map(t=>t.chk.used),usage:r.usage}));
    return res.status(200).json({blueprint:bp, choice, report:r.report, pick:{chosen:r.pick.chosen, note:r.pick.note}, ...(lab?{usage:r.usage}:{})});
  }
  return res.status(400).json({error:'bad_step'});
}