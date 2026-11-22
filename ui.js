// ===== 화면 =====
function cardHTML(c,cls='',extra=''){
  if(c===null||c===undefined)return `<div class="card back ${cls}">${cardBackArt()}</div>`;
  const m=cm(c),interactive=extra.includes('onclick='),tag=interactive?'button':'div';
  return `<${tag} ${interactive?`type="button" aria-label="${m}월 ${MN[m]} ${sym(c)}"`:""} class="card k-${ck(c)} ${cls}" style="--mc:${MCOL[m]}" data-id="${c}" ${extra}><span class="mo">${m}</span><span class="sym">${sym(c)}</span>${cardArt(c)}<span class="nm">${MN[m]}</span></${tag}>`;
}
function capsHTML(caps){
  const G=[['gwang','광'],['yeol','열끗'],['tti','띠'],['pi','피']];
  return G.map(([g,l])=>{const cs=caps.filter(c=>grp(c)===g).sort((a,b)=>a-b);if(!cs.length)return '';
    const n=g==='pi'?cs.reduce((s,c)=>s+piv(c),0):cs.length;
    return `<div class="cg"><div class="cards">${cs.map(c=>cardHTML(c)).join('')}</div><span class="cnt">${l} ${n}</span></div>`}).join('');
}
function playerHTML(v,i,isMe){
  const sc=score(v.caps[i]);const isTurn=v.turn===i&&v.phase!=='end';
  const backs=isMe?'':`<div class="backs">${Array(v.oppN).fill(0).map(()=>cardHTML(null)).join('')}</div>`;
  return `<div class="phead"><span>${isMe?'나':''} <b>${esc(v.names[i])}</b>${isTurn?'<span class="turnmark">차례</span>':''}${v.goCount[i]?` <span class="turnmark" style="background:#d9443b;color:#fff">${v.goCount[i]}고</span>`:''}${v.shakes?.[i]?.length?` <span class="turnmark">흔들기 ${v.shakes[i].map(m=>m+'월').join(', ')}</span>`:''}</span>${backs}<span class="sc">${sc.total}점</span></div>
  <div class="caps">${capsHTML(v.caps[i])}</div><div class="items">${sc.items.map(x=>x[0]+' '+x[1]).join(' · ')}</div>`;
}
function esc(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))}
function render(v){
  applyPreferences();if($('inGameShare'))$('inGameShare').hidden=mode!=='host';
  if(v.last&&v.revision!==lastSoundRevision){if(lastSoundRevision>=0)playTone();lastSoundRevision=v.revision;}
  const me=v.me,op=1-me;
  $('topL').innerHTML=`${v.code?`방 <b>${v.code}</b> · `:'연습 · '}${v.round}판${v.nagari>1?` · 나가리 x${v.nagari}`:''} · 총점 <b>${esc(v.names[me])} ${v.totals[me]}</b> : ${v.totals[op]} ${esc(v.names[op])}`;
  $('oppBox').innerHTML=playerHTML(v,op,false);
  $('meBox').innerHTML=playerHTML(v,me,true);
  const myTurn=v.phase==='play'&&v.turn===me&&(mode==='bot'||connected)&&!pendingSend;
  const selM=selected!==null?cm(selected):null;
  const months={};for(const c of v.floor)(months[cm(c)]=months[cm(c)]||[]).push(c);
  const handMonths=new Set(v.hand.map(cm));
  let t=`<div class="deck">${v.deckN?cardHTML(null):''}<span>${v.deckN}장</span></div>`;
  for(const m of Object.keys(months).map(Number).sort((a,b)=>a-b)){
    t+=`<div class="stack" data-month="${m}">${months[m].map(c=>{let cls='';
      if(selM===m)cls='opt';else if(myTurn&&handMonths.has(m))cls='match';
      if(v.last&&v.last.flipped===c)cls+=' lastf';
      return cardHTML(c,cls,selM===m?`onclick="pickFloor(${c})"`:'')}).join('')}</div>`;
  }
  $('table').innerHTML=t;$('table').style.setProperty('--groups',String(Object.keys(months).length+1));
  $('lastPlay').innerHTML=v.last?`<span>${esc(v.names[v.last.p])}의 마지막 차례</span><span>낸 패</span>${cardHTML(v.last.played)}${v.last.flipped!==null?`<span>뒤집은 패</span>${cardHTML(v.last.flipped)}`:''}`:'';
  const entries=v.log||[];
  $('historyCount').textContent=`(${entries.length}건)`;
  $('historyList').innerHTML=entries.length?[...entries].reverse().map(e=>`<p>${e.p===null?'':`<b>${esc(v.names[e.p])}</b> · `}${esc(e.text)}</p>`).join(''):'아직 기록이 없어요.';
  const floorMonths=new Set(v.floor.map(cm));
  $('hand').innerHTML=v.hand.map(c=>{let cls=myTurn?'playable':'';if(myTurn&&floorMonths.has(cm(c)))cls+=' match';if(selected===c)cls+=' sel';
    return cardHTML(c,cls,myTurn?`onclick="pickHand(${c})"`:'')}).join('');
  let s='';
  if(v.phase==='play')s=myTurn?(selected!==null?'바닥에서 먹을 패를 골라줘 (파란 테두리)':'내 차례! 낼 패를 골라줘'):`${esc(v.names[op])} 차례...`;
  else if(v.phase==='chooseFlip')s=v.pending&&v.pending.p===me?'뒤집은 패로 먹을 카드를 골라줘':`${esc(v.names[op])}가 고르는 중...`;
  else if(v.phase==='goStop')s=v.turn===me?'고? 스톱?':`${esc(v.names[op])}가 고/스톱 고민 중...`;
  else s='판 끝!';
  if(v.last&&v.phase!=='end'){s+=` <span class="muted">(${esc(v.names[v.last.p])}: ${MN[cm(v.last.played)]} 냄${v.last.flipped!==null?', '+MN[cm(v.last.flipped)]+' 뒤집음':''})</span>`}
  if(mode!=='bot'&&!connected)s='연결이 끊겨 진행을 멈췄어요. 다시 연결해줘.';else if(pendingSend)s='상대 기기의 응답을 확인 중이에요…';$('status').innerHTML=s;const sk=$('lastPlay');sk.hidden=!v.last;
  const available=myTurn?[...new Set(v.hand.map(cm))].filter(m=>v.hand.filter(c=>cm(c)===m).length===3&&!(v.shakes?.[me]||[]).includes(m)):[];
  $('shakeBar').innerHTML=available.map(m=>`<button class="btn2" onclick="act({type:'shake',m:${m}})">${m}월 흔들기 (승리 시 ×2)</button>`).join('');
  renderModal(v);refreshOpenPanels(v);
 narrateTurn(v);
  if(v.toast&&v.toast.seq>lastToast){lastToast=v.toast.seq;showToast(`${esc(v.names[v.toast.p])}: ${esc(v.toast.text)}`,v.toast.text)}
}
function renderModal(v){
  const modalWasOpen=$('modal').style.display==='flex',modalHadFocus=$('modal').contains(document.activeElement);const me=v.me,op=1-me;let h='';const blocked=pendingSend||(mode!=='bot'&&!connected);const disabled=blocked?'disabled':'';
  if(v.phase==='chooseFlip'&&v.pending&&v.pending.p===me){
    h=`<h2>어느 패를 먹을까?</h2><div class="muted">뒤집은 패: ${MN[cm(v.pending.F)]}</div><div class="opts">${cardHTML(v.pending.F)}</div><div class="opts">${v.pending.opts.map(c=>cardHTML(c,'opt',blocked?'':`onclick="act({type:'flip',c:${c}})"`)).join('')}</div>`;
  }else if(v.phase==='goStop'&&v.turn===me){
    const sc=score(v.caps[me]);
    h=`<h2>${sc.total}점! 고? 스톱?</h2><div class="muted">${sc.items.map(x=>x[0]+' '+x[1]).join(' · ')}</div><div class="muted" style="margin-top:6px">지금 ${v.goCount[me]}고 · 상대 ${score(v.caps[op]).total}점 · 남은 패 ${v.hand.length}장</div>
      <div class="opts"><button class="btnr" style="font-size:20px;padding:14px 26px" ${disabled} onclick="act({type:'go'})" aria-label="고 계속하기">고!<small style="display:block;font-size:11px;margin-top:5px">계속 도전</small></button><button class="btn" style="font-size:20px;padding:14px 26px" ${disabled} onclick="act({type:'stop'})" aria-label="스톱 점수 확정">스톱<small style="display:block;font-size:11px;margin-top:5px">점수 확정</small></button></div>`;
  }else if(v.phase==='end'&&v.result){
    const r=v.result;
    if(r.nagari)h=`<h2>나가리</h2><div>아무도 못 났어요. 다음 판은 점수 x${v.nagari}!</div>`;
    else{
      const win=r.w===me;
      h=`<h2>${win?'내가 이겼다!':esc(v.names[r.w])+' 승리'}</h2><div class="resultScore">${r.total}<small>점</small></div><div class="muted">이번 판 획득 점수</div><table>${r.items.map(x=>`<tr><td>${esc(x[0])}</td><td>${x[1]}점</td></tr>`).join('')}${r.g?`<tr><td>${r.g}고 보너스</td><td>+${Math.min(r.g,2)}점</td></tr>`:''}<tr><td><b>기본</b></td><td><b>${r.base}점</b></td></tr>${r.mults.map(m=>`<tr><td>${esc(m[0])}</td><td>x${m[1]}</td></tr>`).join('')}<tr><td><b>최종</b></td><td><b style="color:#f2c14e;font-size:20px">${r.total}점</b></td></tr></table>`;
    }
    const ready=v.ready||[false,false];
    const coinLine=v.coinAward&&v.mode!=='bot'?`<div class="coin-gain" style="margin-top:8px;font-weight:850">빵코인 +${v.coinAward.amount}</div>`:'';
    h+=`${coinLine}<div class="muted">총점 ${esc(v.names[me])} ${v.totals[me]} : ${v.totals[op]} ${esc(v.names[op])}</div><div style="margin-top:10px">${esc(v.names[me])}: ${ready[me]?'준비 완료':'준비 전'} · ${esc(v.names[op])}: ${v.mode==='bot'?'자동 준비':(ready[op]?'준비 완료':'준비 전')}</div><div class="opts"><button class="btn" ${ready[me]||blocked?'disabled style="opacity:.6;cursor:default"':''} onclick="act({type:'next'})">${ready[me]?'상대 기다리는 중':'다음 판 준비'}</button></div>`;
  }
  if(h&&blocked)h+=`<p class="connectionWarning">${pendingSend?'응답을 확인 중이에요.':'연결이 끊겨 진행을 멈췄어요.'}</p><button class="btn2" onclick="reconnectNow()">다시 연결</button>`;
  if(h)h+=`<div class="modalActions"><button class="btn2" onclick="askExit()">게임방 나가기</button><button class="btn2" onclick="copyDiagnostics()">오류 진단</button>${mode==='host'?'<button class="btn2" onclick="copyLink()">초대 링크 복사</button>':''}</div>`;
  $('mbox').innerHTML=h;$('modal').style.display=h?'flex':'none';if(h&&(!modalWasOpen||modalHadFocus))queueMicrotask(()=>{if($('modal').style.display==='flex'&&!$('modal').contains(document.activeElement))$('modal').querySelector('button:not(:disabled)')?.focus()});
}
function pickHand(c){
  if(pendingSend||(mode!=='bot'&&!connected))return;
  if(!view||view.phase!=='play'||view.turn!==view.me)return;
  const fl=view.floor.filter(x=>cm(x)===cm(c));
  if(fl.length===2&&ck(fl[0])!==ck(fl[1])){selected=selected===c?null:c;render(view);return}
  act({type:'play',c,f:fl[0]});
}
function pickFloor(f){if(selected===null)return;const c=selected;act({type:'play',c,f})}
let toastT;function showToast(t,eventText=''){const e=$('toast');if(/싹쓸이|따닥|쪽/.test(eventText)&&motionAllowed()){e.style.display='none';return;}e.innerHTML=t;e.style.display='block';if(!matchMedia('(prefers-reduced-motion: reduce)').matches&&e.animate)e.animate([{opacity:0,transform:'translate(-50%,-35%) scale(.94)'},{opacity:1,transform:'translate(-50%,-50%) scale(1)'}],{duration:180,easing:'ease-out'});clearTimeout(toastT);toastT=setTimeout(()=>e.style.display='none',1400)}

let detailSelection=null,detailRevision=null,backGuardArmed=false;
let effectsEnabled=stored(STORE_PREFIX+'effects',true);
function motionAllowed(){return effectsEnabled&&!matchMedia('(prefers-reduced-motion: reduce)').matches;}
let cardsLarge=stored(STORE_PREFIX+'large-cards',false),beginnerMode=stored(STORE_PREFIX+'beginner',false),soundEnabled=stored(STORE_PREFIX+'sound',false),audioContext=null,lastSoundRevision=-1;
function applyPreferences(){document.body.classList.toggle('effectsOff',!effectsEnabled);if($('effectsButton')){$('effectsButton').setAttribute('aria-pressed',String(!!effectsEnabled));$('effectsButton').textContent=effectsEnabled?'효과 끄기':'효과 켜기';}document.body.classList.toggle('beginner',!!beginnerMode);if($('beginnerButton')){$('beginnerButton').setAttribute('aria-pressed',String(!!beginnerMode));$('beginnerButton').textContent=beginnerMode?'기본 그림 모드':'초보자 설명 켜기';}$('game').classList.toggle('largeCards',!!cardsLarge);$('zoomButton').setAttribute('aria-pressed',String(!!cardsLarge));$('zoomButton').textContent=cardsLarge?'패 기본 크기':'패 크게';$('soundButton').setAttribute('aria-pressed',String(!!soundEnabled));$('soundButton').textContent=soundEnabled?'소리 끄기':'소리 켜기';}
function toggleCardZoom(){cardsLarge=!cardsLarge;persist(STORE_PREFIX+'large-cards',cardsLarge);applyPreferences();}
async function toggleSound(){soundEnabled=!soundEnabled;persist(STORE_PREFIX+'sound',soundEnabled);if(soundEnabled){try{const C=window.AudioContext||window.webkitAudioContext;if(C&&!audioContext)audioContext=new C();await audioContext?.resume();playTone();}catch(e){soundEnabled=false;notice('이 브라우저에서 소리를 켜지 못했어요.');}}applyPreferences();}
function playTone(){if(!soundEnabled||!audioContext||audioContext.state!=='running')return;try{const o=audioContext.createOscillator(),g=audioContext.createGain();o.frequency.value=660;g.gain.setValueAtTime(.035,audioContext.currentTime);g.gain.exponentialRampToValueAtTime(.001,audioContext.currentTime+.09);o.connect(g);g.connect(audioContext.destination);o.start();o.stop(audioContext.currentTime+.1);}catch(e){}}
function showCaptures(){if(!view)return;$('captureContents').innerHTML=[0,1].map(i=>'<h3>'+esc(view.names[i])+'</h3>'+capsHTML(view.caps[i])).join('');if(!$('captureDialog').open)$('captureDialog').showModal();}
applyPreferences();

async function checkForUpdate(){try{const r=await fetch('build.json',{cache:'no-store'});if(!r.ok)return;const b=await r.json();if(typeof b.version==='string'&&b.version!==VERSION)$('updateNotice').textContent='새 버전이 있어요. 현재 판을 마치고 게임을 나간 뒤 두 사람 모두 새로고침해줘.';}catch(e){}}
setInterval(checkForUpdate,60000);document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')checkForUpdate();});checkForUpdate();

if($('lobbyMark'))$('lobbyMark').innerHTML=[0,8,28].map(c=>cardHTML(c)).join('');

// Presentation only: authoritative state, clocks, transport, and actions never wait on these effects.
let queuedVisual=null,visualRAF=0;
let visualFrame=null,visualJobs=[],motionStats={batches:0,skipped:0};
function stopVisuals(){for(const a of visualJobs)a.cancel();visualJobs=[];document.querySelectorAll('.fx-layer,.fx-event').forEach(e=>e.remove());document.querySelectorAll('.fx-pending').forEach(e=>e.classList.remove('fx-pending'));}
function visualSnapshot(v){return {key:[mode,v.roomId,v.code,v.round,v.me].join(':'),revision:v.revision,phase:v.phase,connected:mode==='bot'||connected,visible:document.visibilityState==='visible',last:v.last?{...v.last}:null,caps:v.caps.map(a=>[...a]),scores:v.caps.map(a=>score(a).total),toastSeq:v.toast?.seq||0};}
function cardPositions(){const map=new Map();for(const e of document.querySelectorAll('#hand .card[data-id],#table .card[data-id],#oppBox .card[data-id],#meBox .card[data-id]')){const r=e.getBoundingClientRect();if(r.width&&r.height)map.set(Number(e.dataset.id),{r:{x:r.x,y:r.y,width:r.width,height:r.height},html:e.outerHTML});}return map;}
const paintGame=render;
render=function(v){
 const before=visualFrame,positions=cardPositions(),deckRect=$('table').querySelector('.deck .card')?.getBoundingClientRect(),opRect=$('oppBox').getBoundingClientRect();stopVisuals();paintGame(v);const after=visualSnapshot(v);visualFrame=after;
 const eligible=before&&before.key===after.key&&after.revision===before.revision+1&&before.connected&&after.connected&&before.visible&&after.visible&&!matchMedia('(prefers-reduced-motion: reduce)').matches&&typeof Element.prototype.animate==='function';
 if(eligible)queuedVisual={v:{...v,caps:v.caps.map(a=>[...a]),last:v.last?{...v.last}:null},before,positions,deckRect,opRect};else if(!queuedVisual||queuedVisual.v.revision!==after.revision||queuedVisual.before.key!==after.key||!after.connected||!after.visible){queuedVisual=null;motionStats.skipped++;}
 if(queuedVisual&&!visualRAF)visualRAF=requestAnimationFrame(()=>{visualRAF=0;const q=queuedVisual;queuedVisual=null;if(q&&document.visibilityState==='visible')animateVisualTransition(q.v,q.before,q.positions,q.deckRect,q.opRect);});
};
const CHAR_SET=['keung','gangtu','yeongtu','nyangi','pogeun'];
const CHAR_BASE=(location.pathname.includes('/lounge/')?'assets/characters/':'lounge/assets/characters/');const CHAR_IMG={keung:CHAR_BASE+'keung.png',gangtu:CHAR_BASE+'gangtu.png',yeongtu:CHAR_BASE+'yeongtu.png',nyangi:CHAR_BASE+'nyangi.png',pogeun:CHAR_BASE+'pogeun.png'};
let turnPace=Number(stored(STORE_PREFIX+'turnPace',1))||1;
let lastNarration=null,narrationTimer=0,narrationKey='';
function turnDelay(baseMs){return Math.round(baseMs*Math.max(.8,Number(turnPace)||1));}
function setTurnStage(title,hint,cardsHtml){
 const t=$('turnStageTitle'),h=$('turnStageHint'),c=$('turnStageCards');
 if(t)t.textContent=title||'';
 if(h)h.textContent=hint||'';
 if(c)c.innerHTML=cardsHtml||'';
}
function setReaction(seatIsMe,text,kind){
 const el=$(seatIsMe?'meReact':'oppReact');
 const seat=$(seatIsMe?'meSeat':'oppSeat');
 if(el){el.textContent=text||'';el.dataset.kind=kind||'';}
 if(seat){
  seat.classList.remove('react-ear','react-hop','react-paw','react-cheer','react-clap');
  if(kind&&motionAllowed())seat.classList.add('react-'+kind);
 }
}
function pickChar(name,fallback){const n=String(name||'').toLowerCase();for(const id of CHAR_SET){if(n.includes(id.slice(0,2)))return id;}return fallback;}
function syncSeatChrome(v){
 if(!$('meSeat'))return;
 const meName=v.names[v.me]||'나',oppName=v.names[1-v.me]||'상대';
 if($('meSeatName'))$('meSeatName').textContent=meName;
 if($('oppSeatName'))$('oppSeatName').textContent=oppName;
 const meChar=pickChar(meName,'keung'),oppChar=pickChar(oppName,'gangtu');
 if($('meChar'))$('meChar').src=CHAR_IMG[meChar];
 if($('oppChar'))$('oppChar').src=CHAR_IMG[oppChar];
 const applyRibbon=(seatEl,itemId)=>{
  if(!seatEl)return;
  seatEl.classList.toggle('has-ribbon',itemId==='hat-ribbon');
 };
 applyRibbon($('meSeat'),v.cosmetics?.me||null);
 applyRibbon($('oppSeat'),v.cosmetics?.opp||null);
}
function characterReact(v,toastText){
 const text=String(toastText||'');
 const mine=v.last&&v.last.p===v.me;
 if(/따닥/.test(text))setReaction(mine,'폴짝!','hop');
 else if(/쪽/.test(text))setReaction(mine,'톡!','paw');
 else if(/싹쓸이/.test(text))setReaction(mine,'앗!','hop');
 else if(v.phase==='goStop'&&v.turn===v.me)setReaction(true,'고? 응원!','cheer');
 else if(v.phase==='end'){setReaction(true,'박수','clap');setReaction(false,'박수','clap');}
 else if(v.last)setReaction(mine,'쫑긋','ear');
}
function stageCards(tiles){
 if(!tiles||!tiles.length)return '';
 return `<div class="turn-cards">${tiles.map(([c,label,match])=>`<span class="turn-tile${match?' match':''}">${cardHTML(c)}<small>${label||''}</small></span>`).join('')}</div>`;
}
function buildTurnStages(v){
 if(!v?.last)return [{title:'대기',hint:'패를 내면 턴 읽기가 시작돼요.',cards:''}];
 const L=v.last,played=L.played,flipped=L.flipped,captured=Array.isArray(L.captured)?L.captured:[],ev=Array.isArray(L.ev)?L.ev:[];
 const who=v.names[L.p]||'상대';
 const playTiles=[[played,'낸 패',true]];
 if(L.floorStay)playTiles.push([played,'바닥에 남음',false]);
 const stages=[{title:'① 손패 내기',hint:`${who}이(가) ${cm(played)}월 패를 냈어요.`,cards:stageCards(playTiles)}];
 if(flipped!=null){
  const flipTiles=[[flipped,'뒤집은 패',true]];
  if(L.chooseOpts?.length===2){
   stages.push({title:'② 더미 뒤집기',hint:`뒤집은 패는 ${cm(flipped)}월이에요. 같은 월 두 장 중 고르세요.`,cards:stageCards(flipTiles)});
  }else{
   stages.push({title:'② 더미 뒤집기',hint:`뒤집은 패는 ${cm(flipped)}월이에요.`,cards:stageCards(flipTiles)});
  }
 }else if(L.floorStay){
  stages.push({title:'② 바닥 확인',hint:'맞는 패가 없어 바닥에 남았어요.',cards:stageCards([[played,'바닥에 남음',true]])});
 }else if(captured.length){
  stages.push({title:'② 획득 진행',hint:'뒤집은 패 없이 획득이 이어졌어요.',cards:stageCards(captured.slice(0,4).map(c=>[c,`${cm(c)}월`,true]))});
 }else{
  stages.push({title:'② 진행 확인',hint:'이번 턴 공개 정보를 확인해요.',cards:stageCards([[played,'낸 패',true]])});
 }
 if(v.phase==='chooseFlip'&&(v.pending?.opts?.length===2||L.chooseOpts?.length===2)){
  const opts=v.pending?.opts||L.chooseOpts;
  stages.push({title:'③ 선택 대기',hint:`${cm(opts[0])}월 · ${cm(opts[1])}월 중 고르세요.`,cards:stageCards(opts.map((c,i)=>[c,i===0?'선택지 A':'선택지 B',true]))});
 }else{
  const takeTiles=captured.length?captured.map(c=>[c,`${cm(c)}월`,true]):[];
  const hint=ev.length?ev.join(' '):(captured.length?`${who}이(가) 패를 가져갔어요.`:(L.floorStay?'바닥에 남긴 패예요.':'가져간 패를 확인해요.'));
  stages.push({title:'③ 획득 확인',hint:hint,cards:stageCards(takeTiles.length?takeTiles:[[played,'확인',false]])});
 }
 return stages;
}
function clearNarration(){clearTimeout(narrationTimer);narrationTimer=0;}
function playNarration(stages,startAt){
 clearNarration();
 let i=Math.max(0,startAt|0);
 const step=()=>{
  if(i>=stages.length)return;
  const s=stages[i];
  setTurnStage(s.title,s.hint,s.cards);
  i+=1;
  if(i<stages.length)narrationTimer=setTimeout(step,turnDelay(1000));
 };
 step();
}
function narrateTurn(v,force){
 if(!$('turnStage'))return;
 syncSeatChrome(v);
 const key=[v.roomId,v.round,v.revision,v.last?.played,v.last?.flipped,v.last?.captured?.join?.('-'),v.phase].join(':');
 if(!force&&key===narrationKey)return;
 narrationKey=key;
 lastNarration={v:{...v,last:v.last?{...v.last,captured:v.last.captured?[...v.last.captured]:undefined,chooseOpts:v.last.chooseOpts?[...v.last.chooseOpts]:null,ev:v.last.ev?[...v.last.ev]:[]}:null,names:[...v.names],cosmetics:v.cosmetics?{...v.cosmetics}:null},stages:buildTurnStages(v)};
 if(!motionAllowed()){
  const s=lastNarration.stages[lastNarration.stages.length-1];
  setTurnStage(s.title,s.hint,s.cards);
  characterReact(v,v.toast?.text);
  return;
 }
 playNarration(lastNarration.stages,0);
 characterReact(v,v.toast?.text);
}
function replayLastTurn(){if(lastNarration)playNarration(lastNarration.stages,0);}
function bindTurnTools(){
 const speed=$('turnSpeed');
 if(speed){speed.value=String(turnPace);speed.onchange=()=>{turnPace=Number(speed.value)||1;persist(STORE_PREFIX+'turnPace',turnPace);};}
 const replay=$('replayTurn');
 if(replay)replay.onclick=()=>replayLastTurn();
}
bindTurnTools();
function animateVisualTransition(v,before,positions,deckRect,opRect){
 for(let i=0;i<2;i++){const el=$(i===v.me?'meBox':'oppBox').querySelector('.sc');if(el&&score(v.caps[i]).total!==before.scores[i]){const a=el.animate([{transform:'scale(1)',color:'#e1bd72'},{transform:'scale(1.18)',color:'#fff2c6'},{transform:'scale(1)',color:'#e1bd72'}],{duration:280});a.finished.catch(()=>{});visualJobs.push(a);}}
 if(v.toast&&v.toast.seq>before.toastSeq){const text=String(v.toast.text),kind=/싹쓸이/.test(text)?'sweep':/따닥/.test(text)?'ttadak':/쪽/.test(text)?'jjok':null;if(kind){const e=document.createElement('div');e.className='fx-event';e.dataset.kind=kind;e.textContent=kind==='sweep'?'싹쓸이':kind==='ttadak'?'따닥':'쪽';document.body.append(e);const frames=kind==='sweep'?[{opacity:0,transform:'translate(-90%,-50%)'},{opacity:1,transform:'translate(-50%,-50%)',offset:.4},{opacity:0,transform:'translate(-10%,-50%)'}]:kind==='ttadak'?[{opacity:0,transform:'translate(-50%,-50%) scale(.8)'},{opacity:1,transform:'translate(-53%,-50%) scale(1.1)',offset:.3},{opacity:1,transform:'translate(-47%,-50%) scale(1)',offset:.55},{opacity:0,transform:'translate(-50%,-50%) scale(1)'}]:[{opacity:0,transform:'translate(-50%,-40%) scale(.9)'},{opacity:1,transform:'translate(-50%,-50%) scale(1)',offset:.4},{opacity:0,transform:'translate(-50%,-60%) scale(1)'}];const a=e.animate(frames,{duration:480,easing:'ease-out'});visualJobs.push(a);a.finished.catch(()=>{}).finally(()=>e.remove());}}
 let jobs=[];const nextPositions=cardPositions();const tableRect=$('table').getBoundingClientRect();const mid={x:tableRect.x+tableRect.width/2-24,y:tableRect.y+tableRect.height/2-37,width:48,height:74};
 const played=v.last&&v.last.played,flipped=v.last&&v.last.flipped;
 if(v.last&&(!before.last||before.last.played!==played)){const from=positions.get(played)?.r||{x:opRect.x+opRect.width/2-24,y:opRect.y,width:48,height:74};jobs.push({c:played,from,to:nextPositions.get(played)?.r||mid,via:mid});}
 if(flipped!=null&&(!before.last||before.last.flipped!==flipped)){const from=deckRect?{x:deckRect.x,y:deckRect.y,width:deckRect.width,height:deckRect.height}:mid;jobs.push({c:flipped,from,to:nextPositions.get(flipped)?.r||mid,flip:true});}
 for(let i=0;i<2;i++)for(const c of v.caps[i])if(!before.caps[i].includes(c)&&!jobs.some(j=>j.c===c)){const from=positions.get(c)?.r,to=nextPositions.get(c)?.r;if(from&&to)jobs.push({c,from,to,capture:true});}
 jobs=jobs.slice(0,7);if(!jobs.length)return;motionStats.batches++;const layer=document.createElement('div');layer.className='fx-layer';layer.setAttribute('aria-hidden','true');document.body.append(layer);
 for(const j of jobs){const ghost=document.createElement('div');ghost.innerHTML=cardHTML(j.c);const e=ghost.firstElementChild;e.classList.add('fx-card');e.style.setProperty('--w',j.from.width+'px');e.style.left='0';e.style.top='0';layer.append(e);const transform=r=>'translate('+r.x+'px,'+r.y+'px) scale('+(r.width/j.from.width)+')';let frames=[{transform:transform(j.from),opacity:.98},{transform:transform(j.to),opacity:1}];if(j.via)frames.splice(1,0,{transform:transform(j.via)+' rotate(-3deg)',offset:.42,opacity:1},{transform:transform(j.via)+' scale(.96)',offset:.53,opacity:1},{transform:transform(j.via),offset:.65,opacity:1});if(j.flip)frames=[{transform:transform(j.from)+' rotateY(80deg)',opacity:.4},{transform:transform(mid)+' rotateY(0deg)',opacity:1,offset:.55},{transform:transform(mid)+' scale(.96)',opacity:1,offset:.66},{transform:transform(j.to),opacity:1}];if(j.capture)frames=[{transform:transform(j.from),offset:0,opacity:1},{transform:transform(j.from),offset:.32,opacity:1},{transform:transform(mid),offset:.6,opacity:1},{transform:transform(j.to),offset:1,opacity:1}];const target=document.querySelector('#table .card[data-id="'+j.c+'"],#meBox .card[data-id="'+j.c+'"],#oppBox .card[data-id="'+j.c+'"]');target?.classList.add('fx-pending');const delay=j.flip?turnDelay(900):j.capture?turnDelay(1800):0;const a=e.animate(frames,{duration:turnDelay(j.flip?420:280),delay,easing:'cubic-bezier(.2,.65,.3,1)',fill:'forwards'});visualJobs.push(a);a.finished.catch(()=>{}).finally(()=>{e.remove();target?.classList.remove('fx-pending');if(!layer.children.length)layer.remove();});}
};
document.addEventListener('visibilitychange',()=>{if(document.visibilityState!=='visible'){stopVisuals();queuedVisual=null;visualFrame=null;}});

$('modal').addEventListener('keydown',e=>{if(e.key!=='Tab')return;const a=[...$('modal').querySelectorAll('button:not(:disabled)')];if(!a.length)return;const first=a[0],last=a[a.length-1];if(e.shiftKey&&(document.activeElement===first||!a.includes(document.activeElement))){e.preventDefault();last.focus()}else if(!e.shiftKey&&(document.activeElement===last||!a.includes(document.activeElement))){e.preventDefault();first.focus()}});

function toggleBeginner(){beginnerMode=!beginnerMode;persist(STORE_PREFIX+'beginner',beginnerMode);applyPreferences();}
function inspectableCards(){if(!view)return [];return [...new Set([...view.hand,...view.floor,...view.caps[0],...view.caps[1]])];}
function showCardPicker(focus=true){detailSelection=null;detailRevision=view?.revision;if(!view)return;const group=(title,cards)=>'<h3>'+title+'</h3><div class="inspectGrid">'+cards.map(c=>cardHTML(c,'', 'onclick="inspectCard('+c+')"')).join('')+'</div>';$('cardDetailContents').innerHTML='<p class="muted">패를 눌러 크게 볼 수 있어요. 여기서는 패를 내지 않아요.</p>'+group('내 손패',view.hand)+group('바닥패',view.floor)+group('공개된 획득 패',[...view.caps[0],...view.caps[1]]);if(!$('cardDetailDialog').open)$('cardDetailDialog').showModal();if(focus)$('cardDetailContents').querySelector('button')?.focus();}
function inspectCard(c,focus=true){if(!Number.isInteger(c)||!inspectableCards().includes(c))return;detailSelection=c;detailRevision=view.revision;const descriptions={gwang:'광 점수에 포함되는 패예요.',yeol:'열끗 점수에 포함되는 패예요.',hong:'홍단에 포함되는 띠예요.',cheong:'청단에 포함되는 띠예요.',cho:'초단에 포함되는 띠예요.',tti:'띠 점수에 포함되는 패예요.',pi:'피 1장으로 계산해요.',ssang:'피 2장으로 계산해요.'};$('cardDetailContents').innerHTML='<div class="cardPortrait">'+cardHTML(c)+'</div><h3>'+cm(c)+'월 '+MN[cm(c)]+' · '+sym(c)+'</h3><p>'+descriptions[ck(c)]+'</p><p class="muted">그림은 식별을 돕기 위한 표현이며 점수는 고정 규칙으로 계산해요.</p><button class="btn2" onclick="showCardPicker()">패 목록으로</button>';if(focus)$('cardDetailContents').querySelector('button')?.focus();}

function toggleEffects(){effectsEnabled=!effectsEnabled;persist(STORE_PREFIX+'effects',effectsEnabled);stopVisuals();queuedVisual=null;applyPreferences();}
function refreshOpenPanels(v){const choice=$('modal').style.display==='flex';if(choice){for(const id of ['cardDetailDialog','captureDialog'])if($(id)?.open)$(id).close();return}if($('cardDetailDialog')?.open&&detailRevision!==v.revision){if(detailSelection!==null&&inspectableCards().includes(detailSelection))inspectCard(detailSelection,false);else showCardPicker(false);if($('detailUpdate'))$('detailUpdate').textContent='게임이 진행되어 최신 패 정보로 갱신했어요.';}if($('captureDialog')?.open)showCaptures();}
function armGameNavigation(){if(backGuardArmed)return;try{history.replaceState({...history.state,bbangBase:true},'',location.href);history.pushState({...history.state,bbangGame:true},'',location.href);backGuardArmed=true;}catch(e){}}
function disarmGameNavigation(){if(!backGuardArmed)return;backGuardArmed=false;try{if(history.state?.bbangGame)history.back();}catch(e){}}
addEventListener('popstate',()=>{if(!mode||!backGuardArmed)return;const panels=['cardDetailDialog','captureDialog','diagnosticDialog','exitConfirm'];let closed=false;for(const id of panels)if($(id)?.open){$(id).close();closed=true;break}try{history.pushState({...history.state,bbangGame:true},'',location.href);}catch(e){}if(!closed)askExit();});
addEventListener('beforeunload',e=>{if(mode==='host'){saveHost();if(storageWarning){e.preventDefault();e.returnValue='';}}});
