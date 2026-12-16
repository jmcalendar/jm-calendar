// JC's Calendar: online version (GitHub Pages + Firebase)
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { getAuth, signInWithEmailAndPassword, sendPasswordResetEmail, onAuthStateChanged, signOut } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { initializeFirestore, getFirestore, persistentLocalCache, persistentMultipleTabManager, collection, doc, setDoc, deleteDoc, updateDoc, arrayRemove, deleteField, onSnapshot, writeBatch } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

import * as CFG from './config.js';
const { firebaseConfig, JOHN_UID, MARY_UID } = CFG;

const fbApp = initializeApp(firebaseConfig);
const auth = getAuth(fbApp);
let db;
try { db = initializeFirestore(fbApp, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) }); }
catch (e) { db = getFirestore(fbApp); }

const HIDE='jc-cal-hide', VIEW='jc-cal-view', ODHIDE='jc-cal-od-hide';
const WHO={john:'John',mary:'Mary',both:'Mutual'};
const WD=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const WDL=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const MON=['January','February','March','April','May','June','July','August','September','October','November','December'];

function $(id){return document.getElementById(id);}
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function p2(n){return (n<10?'0':'')+n;}
function iso(d){return d.getFullYear()+'-'+p2(d.getMonth()+1)+'-'+p2(d.getDate());}
function parse(s){var p=s.split('-');return new Date(+p[0],p[1]-1,+p[2]);}
function addDays(s,n){var d=parse(s);d.setDate(d.getDate()+n);return iso(d);}
function lsGet(k){try{return localStorage.getItem(k);}catch(e){return null;}}
function lsSet(k,v){try{localStorage.setItem(k,v);}catch(e){}}
function newId(){return 'e'+Date.now().toString(36)+Math.random().toString(36).slice(2,6);}

/* ---------- state ---------- */
var state={entries:[]}, loaded=false, booted=false, unsub=null;
var view=lsGet(VIEW); if(['john','mary','mutual','clash','flag','new','overdue','week'].indexOf(view)<0)view='all';
var CL={pairs:[],by:{}};
var me=null;
var hideDone=lsGet(HIDE)==='1', odHidden=lsGet(ODHIDE)==='1';
var editingId=null, formOpen=false;
var openCmt=null, cmtDraft='', monthsPlaced=false, showOld=false, justDone=null;
var statusText='Loading…';
var today=iso(new Date());

/* ---------- saving to Firebase ---------- */
var stickyUntil=0;
// A sticky message (restore / backup result) stays up for 20 seconds before 'Saved' can replace it.
function note(t){stickyUntil=Date.now()+20000;setStatus(t);}
function setStatus(t){statusText=t;var el=$('status');if(el)el.textContent=t;}
function failed(err){
  var c=err&&err.code;
  setStatus(c==='permission-denied'?'Not saved: this account is not allowed to save (check the UIDs in the Firestore rules)':'Not saved: '+((err&&err.message)||err));
}
function save(e){
  var data={};
  Object.keys(e).forEach(function(k){if(k!=='id'&&e[k]!==undefined)data[k]=e[k];});
  setStatus('Saving…');
  setDoc(doc(db,'entries',e.id),data).catch(failed);
}
function drop(id){
  setStatus('Saving…');
  deleteDoc(doc(db,'entries',id)).catch(failed);
}
// Comments live in a map (cm) keyed by comment id, and each one is written on its own,
// so two people commenting at once never overwrite each other.
// Deleting keeps a marker ("John deleted a comment") but removes the words.
function addComment(id,text){
  var u={}, cid='c'+Date.now().toString(36)+Math.random().toString(36).slice(2,6);
  u['cm.'+cid]={by:me,at:Date.now(),text:text};
  setStatus('Saving…');
  updateDoc(doc(db,'entries',id),u).catch(failed);
}
function removeComment(id,c){
  var u={};
  if(c.legacy){ // an early comment from the first version: move it across as a deleted marker
    u.comments=arrayRemove(c.raw);
    u['cm.'+c.cid]={by:c.by,at:c.at,del:Date.now()};
  }else{
    u['cm.'+c.cid+'.text']=deleteField();
    u['cm.'+c.cid+'.del']=Date.now();
  }
  setStatus('Saving…');
  updateDoc(doc(db,'entries',id),u).catch(failed);
}
/* ---------- notifications ---------- */
// Every change worth knowing about drops a short message in the "outbox".
// A script on GitHub (notify/send.js) collects them every 10 minutes and pushes them to the other phone.
function other(){return me==='john'?'mary':'john';}
function desc(e){return e.title+(e.kind==='date'&&e.start?', '+shortDate(e.start)+(e.time?' '+e.time:''):'')+(e.repeat&&REP[e.repeat]?' ('+REP[e.repeat].toLowerCase()+')':'');}

/* ---------- "Every weekend" retired ---------- */
// Old "Every weekend" entries are turned into weekly repeats starting this Saturday
// (or today, if it's Saturday). Each person's app converts the entries they own.
var retiring={};
function retireWeekend(){
  if(!me)return;
  var d=parse(today).getDay(), sat=addDays(today,(6-d+7)%7);
  state.entries.forEach(function(e){
    if(retiring[e.id]||!canEdit(e))return;
    // "As soon as possible" retired too: those become "No date yet".
    if(e.kind==='asap'){retiring[e.id]=true;e.kind='tbc';save(e);return;}
    if(e.kind!=='weekly')return;
    retiring[e.id]=true;
    if(e.done&&e.doneAt){e.lastDone=iso(new Date(e.doneAt));e.doneCount=1;}
    e.kind='date'; e.start=sat; e.repeat='week'; e.rAnchor=sat; e.reminds=[];
    e.done=false; delete e.doneAt; delete e.end; delete e.time; delete e.timeEnd; delete e.span;
    save(e);
  });
}

/* ---------- repeating entries ---------- */
// One entry that shows its next date. Ticking it done moves it on to the following date
// (skipping any that were missed); on the last date (Ends on) it's done for good.
var REP={day:'Every day',week:'Every week','2week':'Every 2 weeks',month:'Every month',year:'Every year'};
function addMonthsClamp(d,k){
  var a=d.split('-').map(Number), m=a[1]-1+k, y=a[0]+Math.floor(m/12); m=((m%12)+12)%12;
  var dim=new Date(y,m+1,0).getDate();
  return y+'-'+p2(m+1)+'-'+p2(Math.min(a[2],dim));
}
function occ(anchor,rep,k){
  if(rep==='day')return addDays(anchor,k);
  if(rep==='week')return addDays(anchor,7*k);
  if(rep==='2week')return addDays(anchor,14*k);
  if(rep==='month')return addMonthsClamp(anchor,k);
  if(rep==='year')return addMonthsClamp(anchor,12*k);
  return null;
}
// The first repeat date strictly after d.
function occAfter(e,d){
  var a=e.rAnchor||e.start, r=e.repeat; if(!REP[r])return null;
  var step={day:1,week:7,'2week':14}[r], k;
  if(step)k=Math.max(0,Math.floor(Math.round((parse(d)-parse(a))/864e5)/step));
  else{var da=d.split('-').map(Number),aa=a.split('-').map(Number);k=Math.max(0,(da[0]-aa[0])*12+(da[1]-aa[1]));if(r==='year')k=Math.floor(k/12);k=Math.max(0,k-1);}
  var n=occ(a,r,k),g=0; while(n<=d&&g++<60){k++;n=occ(a,r,k);}
  return n;
}
// Where a tick moves it to: the next date, or the first one from today if dates were missed. null = finished.
function nextOcc(e){
  var n=occAfter(e,e.start);
  if(n&&n<today)n=occAfter(e,addDays(today,-1));
  if(!n||(e.repeatUntil&&n>e.repeatUntil))return null;
  return n;
}
function repLine(e){
  if(!REP[e.repeat])return '';
  var bits=['↻ '+REP[e.repeat]];
  if(e.repeatUntil)bits.push('until '+shortDate(e.repeatUntil));
  if(e.doneCount)bits.push('done '+e.doneCount+(e.doneCount===1?' time':' times'));
  if(e.lastDone)bits.push('last '+shortDate(e.lastDone));
  var undo=e.lastDone&&e.lastDoneAt&&Date.now()-e.lastDoneAt<10*60000&&canTick(e)&&!e.done;
  var stop=!e.done&&canEdit(e);
  return '<span class="rep">'+esc(bits.join(' · '))+(undo?' <button type="button" class="linkbtn" data-undorep="'+esc(e.id)+'">Undo</button>':'')+
    (stop?' <button type="button" class="linkbtn" data-stoprep="'+esc(e.id)+'" aria-label="Stop '+esc(e.title)+' repeating">Stop repeating</button>':'')+'</span>';
}
function tell(to,title,body,id){
  if(!me||!to||to===me)return;
  setDoc(doc(db,'outbox',newId()),{from:me,to:to,title:title,body:body||'',e:id||'',at:Date.now()}).catch(function(){});
}
function ownerOf(e){return e.who==='both'?e.by:e.who;}

var PUSH='jc-cal-push', PUSHTOK='jc-cal-push-token', pushBusy=false;
var MSG_URL='https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging.js';
function pushSupported(){return 'serviceWorker' in navigator&&'PushManager' in window&&'Notification' in window;}
function isIOS(){return /iPad|iPhone|iPod/.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);}
function standalone(){return (window.matchMedia&&matchMedia('(display-mode: standalone)').matches)||navigator.standalone===true;}
function pushLine(){
  if(!me)return '';
  if(!pushSupported())return '<p class="pushline">'+(isIOS()&&!standalone()?'For notifications, open the calendar from its home-screen icon.':'Notifications aren’t available in this browser.')+'</p>';
  if(Notification.permission==='denied')return '<p class="pushline">Notifications are blocked for this app in your phone’s settings.</p>';
  if(lsGet(PUSH)==='on'&&Notification.permission==='granted')return '<p class="pushline on">🔔 Notifications on for this phone <button type="button" class="linkbtn" id="push-off">Turn off</button></p>';
  return '<p class="pushline"><button type="button" class="mini" id="push-on"'+(pushBusy?' disabled':'')+'>🔔 Turn on notifications</button></p>';
}
function registerToken(quiet){
  if(!CFG.VAPID_KEY){if(!quiet)setStatus('Notifications need the VAPID_KEY line in config.js');return Promise.resolve();}
  return import(MSG_URL).then(function(m){
    return m.isSupported().then(function(ok){
      if(!ok)throw new Error('not supported here');
      return navigator.serviceWorker.ready;
    }).then(function(reg){
      return m.getToken(m.getMessaging(fbApp),{vapidKey:CFG.VAPID_KEY,serviceWorkerRegistration:reg});
    });
  }).then(function(token){
    if(!token)throw new Error('no token');
    var old=lsGet(PUSHTOK);
    if(old&&old!==token)deleteDoc(doc(db,'tokens',old)).catch(function(){});
    lsSet(PUSHTOK,token); lsSet(PUSH,'on');
    return setDoc(doc(db,'tokens',token),{who:me,at:Date.now(),ua:navigator.userAgent.slice(0,120)});
  });
}
function pushOn(){
  if(pushBusy)return; pushBusy=true; renderAll();
  Notification.requestPermission().then(function(p){
    if(p!=='granted')throw new Error(p==='denied'?'blocked':'not allowed');
    return registerToken(false);
  }).then(function(){setStatus('Notifications on for this phone');})
  .catch(function(err){lsSet(PUSH,'off');setStatus('Notifications not turned on: '+((err&&err.message)||err));})
  .finally(function(){pushBusy=false;renderAll();});
}
function pushOff(){
  var tok=lsGet(PUSHTOK); lsSet(PUSH,'off'); lsSet(PUSHTOK,'');
  var p=tok?deleteDoc(doc(db,'tokens',tok)).catch(function(){}):Promise.resolve();
  import(MSG_URL).then(function(m){return m.deleteToken(m.getMessaging(fbApp));}).catch(function(){});
  renderAll(); return p;
}
// Opened from a notification: jump to the entry it was about.
var pendingReveal=new URLSearchParams(location.search).get('e');

function cmtList(e){
  var out=[];
  if(Array.isArray(e.comments))e.comments.forEach(function(c,i){if(c)out.push({cid:'old'+(+c.at||i),by:c.by,at:c.at,text:c.text,legacy:true,raw:c});});
  if(e.cm&&typeof e.cm==='object')Object.keys(e.cm).forEach(function(k){var c=e.cm[k];if(c)out.push({cid:k,by:c.by,at:c.at,text:c.text,del:c.del,up:c.up||{}});});
  return out.sort(function(a,b){return (+a.at||0)-(+b.at||0);});
}
function listen(){
  if(unsub)return;
  setStatus('Loading…');
  unsub=onSnapshot(collection(db,'entries'),{includeMetadataChanges:true},function(snap){
    var list=[];
    snap.forEach(function(d){
      var e=d.data();
      if(!e||!e.title||!e.kind)return; // skips the "Test entry" placeholder
      e.id=d.id;
      if(!WHO[e.who])e.who='john';
      list.push(e);
    });
    state.entries=list; loaded=true;
    retireWeekend();
    if(Date.now()>stickyUntil)setStatus(snap.metadata.hasPendingWrites?'Saving…':snap.metadata.fromCache?'Offline: showing the last saved copy':'Saved');
    renderAll();
    if(pendingReveal&&snap.size){
      var pr=pendingReveal; pendingReveal=null;
      if(!reveal(pr)){view='all';renderAll();reveal(pr);}
      try{history.replaceState(null,'',location.pathname);}catch(x){}
    }
  },function(err){
    loaded=true;
    setStatus(err.code==='permission-denied'?'Can’t load: this account isn’t allowed by the Firestore rules':'Can’t load: '+err.message);
    renderAll();
  });
}

/* ---------- importing the old entries (one time) ---------- */
function importFile(file){
  // Restoring a backup. The Firestore rules only let each of you write your own entries
  // (and mutual plans you made), so each restores their share from the same file.
  file.text().then(function(txt){
    var data=JSON.parse(txt);
    var list=(Array.isArray(data)?data:(data&&data.entries)||[]).filter(function(e){return e&&e.id&&e.title&&e.kind;});
    if(!list.length){setStatus('That file has no entries in it');return;}
    var mine=list.filter(function(e){return canEdit(e);}), theirs=list.length-mine.length;
    if(!mine.length){note('None of the '+list.length+' entries in that file are yours. Ask '+WHO[other()]+' to import it.');return;}
    setStatus('Restoring '+mine.length+' entries…');
    return Promise.allSettled(mine.map(function(e){
      var d={};
      Object.keys(e).forEach(function(k){if(k!=='id'&&e[k]!==undefined)d[k]=e[k];});
      return setDoc(doc(db,'entries',String(e.id)),d);
    })).then(function(res){
      var ok=res.filter(function(r){return r.status==='fulfilled';}).length, bad=res.length-ok;
      var pron=other()==='mary'?'her':'his';
      note('Restored '+ok+' of your entries'+(bad?' ('+bad+' couldn’t be written)':'')+(theirs?'. Ask '+WHO[other()]+' to import the same file for '+pron+' '+theirs+'.':'.'));
    });
  }).catch(function(err){
    if(err instanceof SyntaxError)setStatus('That file isn’t readable. Choose a calendar backup (.json) file');
    else failed(err);
  });
}
// Backup: every entry for both of you, saved as one file you can keep and import again.
function exportBackup(){
  var list=state.entries.map(function(e){var c={};Object.keys(e).forEach(function(k){c[k]=e[k];});return c;});
  if(!list.length){setStatus('Nothing to back up yet');return;}
  var payload={app:'mary-john-calendar',version:1,exported:new Date().toISOString(),by:me,count:list.length,entries:list};
  var name='calendar-backup-'+today+'.json';
  var blob=new Blob([JSON.stringify(payload,null,1)],{type:'application/json'});
  var file;try{file=new File([blob],name,{type:'application/json'});}catch(x){}
  // Phones: use the share sheet ("Save to Files"); computers: a normal download.
  if(file&&(isIOS()||/Android/i.test(navigator.userAgent))&&navigator.canShare&&navigator.canShare({files:[file]})){
    navigator.share({files:[file],title:name}).then(function(){note('Backup saved: '+list.length+' entries');}).catch(function(){});
    return;
  }
  var a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=name;document.body.appendChild(a);a.click();
  setTimeout(function(){URL.revokeObjectURL(a.href);a.remove();},1000);
  note('Backup downloaded: '+list.length+' entries');
}

/* ---------- helpers ---------- */
// Merge: your own entry tucked behind a mutual one. Hidden while that entry is still mutual.
function sig(e){return [e.start||'',e.end||'',e.time||'',e.timeEnd||'',e.span||''].join('|');}
function isMerged(e){if(!e.mergedInto||e.who==='both')return false;var t=byId(e.mergedInto);return !!(t&&t.who==='both');}
function live(){return state.entries.filter(function(e){return !isMerged(e);});}
// Fine by me: you accepted this clash, as long as neither entry's date or time changes.
function accepted(p,mu){return !!(p.okWith&&p.okWith[mu.id]===sig(mu)+'#'+sig(p));}
// You can tick, edit and remove only your own entries and mutual ones.
// A mutual entry can only be edited or removed by whoever made it mutual; either of you can tick it.
function canEdit(e){return !!me&&(e.who===me||(e.who==='both'&&(!e.by||e.by===me)));}
// Flagged: a second opinion or dispute on a personal entry, or a dispute on a mutual one.
// A mutual entry is a request: it waits for the other person's OK (or a Dispute).
function awaitingOk(e){return e.who==='both'&&(e.by==='john'||e.by==='mary')&&!e.ok&&!e.dispute;}
function isFlagged(e){return e.who==='both'?!!(e.dispute||awaitingOk(e)):!!(e.ask||e.dispute);}
function canTick(e){return !!me&&(e.who===me||e.who==='both');}
function byId(id){for(var i=0;i<state.entries.length;i++)if(state.entries[i].id===id)return state.entries[i];return null;}
function lastDay(e){return e.end||e.start;}
function showCl(){return view==='all'||view==='clash';}
function vis(e){
  if(view==='all')return true;
  if(view==='mutual')return e.who==='both';
  if(view==='clash')return !!CL.by[e.id];
  if(view==='flag')return isFlagged(e);
  if(view==='new')return isNew(e);
  if(view==='overdue')return isLate(e);
  if(view==='week')return inWeek(e);
  return e.who===view||e.who==='both';
}
// Next 7 days: anything dated today to six days ahead, including ranges that overlap it.
function inWeek(e){return e.kind==='date'&&!!e.start&&e.start<=addDays(today,6)&&lastDay(e)>=today;}
function isRange(e){return !!(e.end&&e.end!==e.start);}
function mins(t){var p=t.split(':');return +p[0]*60+ +p[1];}
function allDated(){
  return live().filter(function(e){return e.kind==='date'&&e.start;})
    .sort(function(a,b){
      if(a.start!==b.start)return a.start<b.start?-1:1;
      var x=a.time||'', y=b.time||'';
      return x<y?-1:x>y?1:0;
    });
}
function dated(){return allDated().filter(vis);}
function timeText(e){
  if(!e.time)return '';
  var x=!!(e.timeEnd&&e.timeEnd<=e.time);
  return e.time+(x&&e.span==='prev'?' the day before':'')+(e.timeEnd?' to '+e.timeEnd+(x&&e.span!=='prev'?' next day':''):'');
}
function dayMin(s){var p=s.split('-');return Date.UTC(+p[0],p[1]-1,+p[2])/60000;}
function absSpan(e){
  var d=dayMin(e.start);
  if(isRange(e))return {s:d,e:dayMin(e.end)+1440};
  if(!e.time)return {s:d,e:d+1440};
  var s=mins(e.time), en=e.timeEnd?mins(e.timeEnd):s+60;
  if(e.timeEnd&&en<=s){if(e.span==='prev')s-=1440;else en+=1440;}
  return {s:d+s,e:d+en};
}
function computeClashes(){
  var list=allDated().filter(function(e){return !e.done&&lastDay(e)>=today;}), pairs=[], by={};
  for(var i=0;i<list.length;i++)for(var j=i+1;j<list.length;j++){
    var a=list[i], b=list[j], lvl;
    if(a.who===b.who)continue;
    var mu=a.who==='both'?a:b.who==='both'?b:null, pe=mu===a?b:a;
    if(mu&&mu.by&&mu.by===pe.who)continue;
    if(mu&&accepted(pe,mu))continue;
    var A=absSpan(a), B=absSpan(b);
    if(!(A.s<B.e&&B.s<A.e))continue;
    if(isRange(a)||isRange(b)||(a.time&&b.time))lvl='clash';
    else lvl='same';
    pairs.push({a:a,b:b,lvl:lvl});
    (by[a.id]=by[a.id]||[]).push({o:b,lvl:lvl});
    (by[b.id]=by[b.id]||[]).push({o:a,lvl:lvl});
  }
  return {pairs:pairs,by:by};
}
function whoTag(w){return '<span class="who"><i class="pip '+w+'"></i>'+WHO[w]+'</span>';}
function otherName(o){return o.who==='both'?'mutual plan':WHO[o.who];}
function shortDate(s){var d=parse(s);return WD[d.getDay()]+' '+d.getDate()+' '+MON[d.getMonth()].slice(0,3);}
function ppWas(p){return p&&p.from?shortDate(p.from)+(p.fromTime?' '+p.fromTime:''):'';}
function chips(e){
  var out='';
  if(e.postponed&&!e.done&&(e.postponed.by==='john'||e.postponed.by==='mary')){
    var pp=e.postponed, waiting=e.who==='both'?awaitingOk(e):(!!e.ask&&!e.ok&&!e.dispute);
    out+='<span class="chip'+(waiting?' amber':'')+'">Postponed by '+WHO[pp.by]+(pp.from?' (was '+esc(ppWas(pp))+')':'')+
      (waiting?', waiting for '+WHO[pp.by==='john'?'mary':'john']:'')+'</span>';
  }
  if(e.kind==='date'&&!e.done){
    if(isLate(e))out+='<span class="chip late">'+lateText(e)+'</span>';
    else if(e.start<=today)out+='<span class="chip">Today</span>';
    else if(e.start===addDays(today,1))out+='<span class="chip">Tomorrow</span>';
  }
  if(showCl()||view==='flag'||view==='new'||view==='overdue'||view==='week'||(e.who==='both'&&view!=='mutual'))out+=whoTag(e.who);
  if(e.who==='both'&&(e.by==='john'||e.by==='mary'))out+='<span>'+(e.was?'Made mutual by ':'Entered by ')+WHO[e.by]+'</span>';
  if(e.who!=='both'&&e.ask)out+='<span class="chip amber">Second opinion wanted</span>';
  if(e.who!=='both'&&!e.ask&&!e.dispute&&(e.ok==='john'||e.ok==='mary'))out+='<span class="chip">Affirmed by '+WHO[e.ok]+'</span>';
  if(e.who!=='both'&&e.dispute)out+='<span class="chip red">Disputed by '+WHO[e.who==='john'?'mary':'john']+'</span>';
  if(e.who==='both'&&e.dispute&&(e.by==='john'||e.by==='mary'))out+='<span class="chip red">Disputed by '+WHO[e.by==='john'?'mary':'john']+'</span>';
  if(awaitingOk(e))out+='<span class="chip amber">Waiting for '+WHO[e.by==='john'?'mary':'john']+'’s OK</span>';
  if(e.who==='both'&&!e.dispute&&(e.ok==='john'||e.ok==='mary')&&e.ok!==e.by)out+='<span class="chip">OK’d by '+WHO[e.ok]+'</span>';
  if(e.edited&&(e.edited.by==='john'||e.edited.by==='mary'))out+='<span class="edited">Edited by '+WHO[e.edited.by]+(e.edited.at?', '+esc(cmtWhen(e.edited.at)):'')+'</span>';
  if(e.kind==='date'&&e.time)out+='<span class="tm">'+esc(timeText(e))+'</span>';
  if(showCl()&&CL.by[e.id])CL.by[e.id].forEach(function(c){
    out+=c.lvl==='clash'?'<span class="chip clash">Clash with '+esc(otherName(c.o))+': '+esc(c.o.title)+'</span>'
      :'<span class="chip same">Same day as '+esc(otherName(c.o))+': '+esc(c.o.title)+'</span>';
  });
  if(e.kind==='date'&&e.end&&e.end!==e.start)out+='<span>'+esc(shortDate(e.start))+' to '+esc(shortDate(e.end))+'</span>';
  if(e.okWith)Object.keys(e.okWith).forEach(function(k){
    var m=byId(k); if(m&&m.who==='both'&&accepted(e,m))out+='<span>OK with '+(m.by?WHO[m.by]+'’s':'the mutual')+' “'+esc(m.title)+'”</span>';
  });
  if(e.who==='both')state.entries.forEach(function(x){
    if(x.mergedInto===e.id&&x.who!=='both')out+='<span>Includes '+WHO[x.who]+'’s “'+esc(x.title)+'”</span>'+(x.who===me?'<button type="button" class="mini" data-unmerge="'+esc(x.id)+'">Unmerge</button>':'');
  });
  if(e.note)out+='<span>'+esc(e.note)+'</span>';
  return out;
}
function whenCell(e){
  var s=parse(e.start);
  if(e.end&&e.end!==e.start){
    var n=parse(e.end);
    var same=s.getMonth()===n.getMonth();
    return '<div class="when"><span class="wd">'+WD[s.getDay()]+'–'+WD[n.getDay()]+'</span><span class="dn rg">'+s.getDate()+'–'+n.getDate()+(same?'':' '+MON[n.getMonth()].slice(0,3))+'</span></div>';
  }
  return '<div class="when"><span class="wd">'+WD[s.getDay()]+'</span><span class="dn">'+s.getDate()+'</span></div>';
}
function flagSw(e){
  if(!me||e.done)return '';
  if(e.who==='both'&&(!e.by||e.by===me))return '';
  var f=(e.who===me)?'ask':'dispute', id=esc(e.id);
  if(f==='dispute'){
    // The other person's answer: Affirm (or, on a mutual entry, OK by me) or Dispute, never both.
    // Tap the lit one again to clear it. Affirm only appears in answer to a second-opinion request.
    var mut=e.who==='both', aff=!e.dispute&&e.ok===me;
    return '<div class="verdict" role="group" aria-label="Your view on this entry">'+
      (mut||e.ask||aff?'<button type="button" class="vb ok" data-verdict="ok" data-vid="'+id+'" aria-pressed="'+(aff?'true':'false')+'">'+(mut?'OK by me':'Affirm')+'</button>':'')+
      '<button type="button" class="vb no" data-verdict="dispute" data-vid="'+id+'" aria-pressed="'+(e.dispute?'true':'false')+'">Dispute</button></div>';
  }
  return '<label class="sw" for="s-'+id+'"><input type="checkbox" role="switch" id="s-'+id+'" data-flag="'+f+'" data-fid="'+id+'"'+(e[f]?' checked':'')+'><span>'+(f==='ask'?'Second opinion':'Dispute')+'</span></label>';
}
// Thumbs up: the other person can 👍 a comment (tap again to take it back).
// The comment's writer sees who gave it one.
function thumb(e,c){
  if(c.legacy)return '';
  var who=Object.keys(c.up||{}).filter(function(w){return c.up[w]&&WHO[w];});
  if(c.by===me)return who.length?'<span class="thumbs">👍 '+who.map(function(w){return WHO[w];}).join(', ')+'</span>':'';
  var mineUp=!!(c.up&&c.up[me]);
  return '<button type="button" class="thumb" data-tup="'+esc(e.id)+'" data-tci="'+esc(c.cid)+'" aria-pressed="'+(mineUp?'true':'false')+'" aria-label="'+(mineUp?'Take back your thumbs up':'Thumbs up this comment')+'">👍'+(mineUp?' <span>You</span>':'')+'</button>';
}
function cmtHint(e){
  var other=WHO[me==='john'?'mary':'john'];
  if(e.postponed&&e.postponed.by===me&&(e.ask||awaitingOk(e)))return 'Why is it postponed? (optional)';
  if(e.who===me&&e.ask)return 'What would you like '+other+' to look at? (optional)';
  if(e.who!==me&&e.dispute)return 'Why are you disputing this? (optional)';
  if(e.who==='both'&&e.by===me)return 'Anything '+other+' should know? (optional)';
  return 'Write a comment…';
}
// Comments: shown on any entry that has them, and offered on entries with a second opinion, an affirm or a dispute.
function cmtWho(w){return w==='john'||w==='mary'?WHO[w]:'Someone';}
function cmtWhen(at){var d=new Date(+at);return isNaN(d)?'':shortDate(iso(d))+', '+p2(d.getHours())+':'+p2(d.getMinutes());}
function comments(e){
  var list=cmtList(e);
  var offer=me&&(list.length||e.ask||e.dispute||e.ok||(e.who==='both'&&e.by));
  if(!offer)return '';
  var id=esc(e.id), out='<div class="cmts">';
  list.forEach(function(c){
    if(c.del){
      out+='<p class="cmt gone"><span>'+cmtWho(c.by)+' deleted a comment</span><small>'+esc(cmtWhen(c.del))+'</small></p>';
      return;
    }
    var fresh=c.by!==me&&Date.now()-(+c.at||0)<864e5;
    out+='<p class="cmt '+(c.by==='mary'?'mary':c.by==='john'?'john':'')+'"><b>'+cmtWho(c.by)+'</b>'+(fresh?' <span class="cnew">new</span>':'')+'<small>'+esc(cmtWhen(c.at))+'</small>'+
      (c.by===me?'<button type="button" class="cx" data-cdel="'+id+'" data-ci="'+esc(c.cid)+'" aria-label="Delete your comment">×</button>':'')+
      '<span class="ct">'+esc(c.text)+'</span>'+thumb(e,c)+'</p>';
  });
  if(openCmt===e.id){
    out+='<form class="cform" data-cform="'+id+'"><label class="vh" for="cm-'+id+'">Your comment</label><textarea id="cm-'+id+'" maxlength="300" rows="2" placeholder="'+esc(cmtHint(e))+'">'+esc(cmtDraft)+'</textarea>'+
      '<div class="cacts"><button type="submit" class="mini">Post</button><button type="button" class="mini ghost" data-ccancel="1">Cancel</button></div></form>';
  }else{
    out+='<button type="button" class="mini ghost" data-copen="'+id+'">'+(list.length?'Reply':'Add a comment')+'</button>';
  }
  return out+'</div>';
}
function mutSw(e){
  if(e.done||(e.who==='both'&&!e.was))return '';
  // A disputed entry can't be turned into a mutual plan until the dispute is cleared.
  if(e.who!=='both'&&e.dispute)return '';
  if(!me||(e.who!==me&&!(e.who==='both'&&e.was===me)))return '';
  var id=esc(e.id), on=e.who==='both';
  return '<label class="sw" for="m-'+id+'"><input type="checkbox" role="switch" id="m-'+id+'" data-mut="'+id+'"'+(on?' checked':'')+'><span>'+(on?'Mutually arranged':'Make mutually arranged')+'</span></label>';
}
function resolveBtns(e){
  if(!me||e.who!=='both'||!e.by||e.by===me||e.done||!showCl()||!CL.by[e.id])return '';
  var out='';
  CL.by[e.id].forEach(function(c){
    var o=c.o; if(o.who!==me||o.done)return;
    var id=esc(o.id), mid=esc(e.id);
    out+='<span class="resolve"><span class="rl">Your “'+esc(o.title)+'”:</span><button type="button" class="mini" data-merge="'+id+'" data-into="'+mid+'">Same plan? Merge</button><button type="button" class="mini" data-fine="'+id+'" data-with="'+mid+'">Fine by me</button></span>';
  });
  return out;
}
function row(e){
  var isD=e.kind==='date', cs=showCl()?CL.by[e.id]:null, mark='', ok=canEdit(e), tk=canTick(e);
  if(cs)mark=cs.some(function(c){return c.lvl==='clash';})?' hard':' soft';
  return '<li class="row'+(isD?' dated':'')+(e.done?' done':'')+(tk?'':' theirs')+mark+'" data-id="'+esc(e.id)+'">'+
    '<label class="tick" for="c-'+esc(e.id)+'"><input type="checkbox" id="c-'+esc(e.id)+'" data-tick="'+esc(e.id)+'"'+(e.done?' checked':'')+(tk?'':' disabled')+' aria-label="Done: '+esc(e.title)+(tk?'':' ('+WHO[e.who]+'’s entry)')+'">'+
      // DONE! pill under the tick box, on your own entries and mutual plans only.
      (me&&(e.who===me||e.who==='both')?(e.done?'<span class="donebadge'+(justDone===e.id?' pop':'')+'" aria-hidden="true">DONE!</span>':'<span class="donehint" aria-hidden="true">Done?</span>'):'')+'</label>'+
    (isD?whenCell(e):'')+
    '<div class="what"><span class="title">'+esc(e.title)+(isLate(e)?' <span class="wave" role="img" aria-label="Overdue">👋</span>':'')+(isNew(e)?' <span class="new">NEW</span>':'')+'</span><span class="meta">'+chips(e)+'</span>'+repLine(e)+remLine(e)+flagSw(e)+mutSw(e)+resolveBtns(e)+comments(e)+'</div>'+
    (ok?'<div class="acts"><button type="button" class="edit" data-edit="'+esc(e.id)+'" aria-label="Edit '+esc(e.title)+'">Edit</button>'+
      (isD&&!e.done?'<button type="button" class="edit" data-pp="'+esc(e.id)+'" aria-label="Postpone '+esc(e.title)+'">Postpone</button>':'')+
      '<button type="button" class="edit del" data-del="'+esc(e.id)+'" aria-label="Delete '+esc(e.title)+'">Delete</button></div>':'<span></span>')+'</li>';
}
function section(title,items,inner){
  var left=items.filter(function(e){return !e.done;}).length;
  return '<section class="sec"><h2>'+title+'<span>'+(items.length?left+' of '+items.length+' to do':'none yet')+'</span></h2>'+inner+'</section>';
}
function plainRows(items){
  var shown=hideDone?items.filter(function(e){return !e.done;}):items;
  if(!items.length)return '<p class="empty">Nothing here yet.</p>';
  if(!shown.length)return '<p class="empty">All done.</p>';
  return '<ul class="rows">'+shown.map(row).join('')+'</ul>';
}

/* ---------- render ---------- */
function isLate(e){
  if(e.kind!=='date'||!e.start||e.done)return false;
  if(e.time&&!isRange(e)){
    var d=parse(e.start), t=mins(e.timeEnd||e.time);
    if(e.timeEnd&&e.timeEnd<=e.time&&e.span!=='prev')t+=1440;
    d.setHours(0,t,0,0);
    return Date.now()>d.getTime();
  }
  return lastDay(e)<today;
}
function lateText(e){
  var n=Math.round((dayMin(today)-dayMin(lastDay(e)))/1440);
  return n<=0?'Earlier today':n===1?'Since yesterday':n+' days overdue';
}
function isNew(e){var a=+e.at;return a>0&&Date.now()-a<864e5;}
function tabNew(v){
  return live().some(function(e){
    if(!isNew(e))return false;
    if(v==='all')return true;
    if(v==='clash')return !!CL.by[e.id];
    if(v==='mutual')return e.who==='both';
    if(v==='flag')return isFlagged(e);
    if(v==='new')return true;
    if(v==='overdue')return isLate(e);
    if(v==='week')return inWeek(e);
    return e.who===v||e.who==='both';
  });
}
function tabCount(v){
  if(v==='clash')return CL.pairs.length;
  return live().filter(function(e){
    if(v==='all')return true;
    if(v==='mutual')return e.who==='both';
    if(v==='flag')return isFlagged(e);
    if(v==='new')return isNew(e);
    if(v==='overdue')return isLate(e);
    if(v==='week')return inWeek(e);
    return e.who===v||e.who==='both';
  }).length;
}
function idBar(){
  if(me)return '<div class="idbar '+me+'"><span class="idl">Signed in as</span><strong>'+WHO[me]+'</strong><button type="button" class="btn" id="signout-btn">Sign out</button></div>';
  return '<div class="idbar unset" role="alert"><span class="idl">Account not recognised</span><span class="idh">You’re signed in, but this account’s UID doesn’t match JOHN_UID or MARY_UID at the top of app.js. Check them against notes.txt.</span><div class="idc"><button type="button" class="btn primary" id="signout-btn">Sign out</button></div></div>';
}
function renderMast(){
  var d=parse(today), all=live().filter(vis), done=all.filter(function(e){return e.done;}).length;
  var up=dated().filter(function(e){return !e.done&&lastDay(e)>=today;})[0];
  var nx='';
  if(up){
    var w=up.start<=today?'today':up.start===addDays(today,1)?'tomorrow':shortDate(up.start);
    nx='<p class="next">Next up: <strong>'+esc(up.title)+'</strong>, '+esc(w)+' <button type="button" class="mini ghost gonext" data-next="'+esc(up.id)+'">Go to it</button></p>';
  }
  var pct=all.length?Math.round(done/all.length*100):0;
  $('mast').innerHTML='<p class="eyebrow"><span>'+(view==='all'?'John &amp; Mary, combined':view==='mutual'?'Mutually arranged only':view==='clash'?'Potential clashes only':view==='flag'?'Flagged entries only':view==='new'?'New entries only, last 24 hours':view==='overdue'?'Overdue entries only':view==='week'?'Next 7 days, both of you':'')+'</span><b>'+d.getFullYear()+'</b></p>'+
    '<h1>'+WDL[d.getDay()]+' <em>'+d.getDate()+'</em> '+MON[d.getMonth()]+'</h1>'+idBar()+nx+
    '<div class="progress"><span><strong>'+done+'</strong> of '+all.length+' done</span><span class="bar"><i style="width:'+pct+'%"></i></span></div>'+
    '<div class="segs">'+[[['john','John’s Calendar','john'],['mary','Mary’s Calendar','mary'],['all','Combined Calendar','']],[['mutual','Mutually Arranged','both'],['clash','Potential Clashes',''],['week','Next 7 days','']],[['flag','Flagged',''],['new','New',''],['overdue','Overdue','']]].map(function(g,gi){
      return '<div class="seg" role="group" aria-label="'+(gi?'Show only mutual plans or only clashes':'Whose calendar to show')+'">'+g.map(function(v){
        return '<button type="button" data-view="'+v[0]+'"'+(v[0]==='overdue'&&tabCount('overdue')?' class="late"':'')+' aria-pressed="'+(view===v[0]?'true':'false')+'">'+(v[2]?'<i class="pip '+v[2]+'"></i>':'')+v[1]+'<span class="n">'+tabCount(v[0])+'</span>'+(tabNew(v[0])?'<span class="new">NEW</span>':'')+'</button>';
      }).join('')+'</div>';
    }).join('')+'</div>'+
    '<div class="controls"><button type="button" class="btn primary" id="add-btn">Add entry</button>'+
    '<button type="button" class="btn" id="today-btn">Top of list ↓</button>'+
    '<button type="button" class="btn" id="hide-btn" aria-pressed="'+(hideDone?'true':'false')+'">'+(hideDone?'Show completed':'Hide completed')+'</button>'+
    '<span class="status" id="status" role="status">'+esc(statusText)+'</span></div>'+pushLine();
}
function renderMonths(){
  var map={};
  dated().forEach(function(e){
    var end=lastDay(e), ranged=end!==e.start, s=e.start, guard=0;
    while(s<=end&&guard++<400){
      var m=map[s]||(map[s]={n:0,span:false,rs:false,re:false,sw:'',dots:{}});
      m.n++;
      if(ranged){m.span=true;if(s===e.start)m.rs=true;if(s===end)m.re=true;m.sw=m.sw&&m.sw!==e.who?'x':e.who;}
      else{var dt=m.dots[e.who]||(m.dots[e.who]={n:0,undone:0});dt.n++;if(!e.done)dt.undone++;}
      s=addDays(s,1);
    }
  });
  dated().forEach(function(e){
    if(!REP[e.repeat]||e.done||e.end)return;
    var n=occAfter(e,e.start),lim=addDays(today,56),g=0;
    while(n&&n<=lim&&(!e.repeatUntil||n<=e.repeatUntil)&&g++<60){
      var m=map[n]||(map[n]={n:0,span:false,rs:false,re:false,sw:'',dots:{}});
      var dt=m.dots[e.who]||(m.dots[e.who]={n:0,undone:0});dt.n++;dt.undone++;m.n++;
      n=occAfter(e,n);
    }
  });
  if(showCl())CL.pairs.forEach(function(p){
    var s=p.a.start>p.b.start?p.a.start:p.b.start, en=lastDay(p.a)<lastDay(p.b)?lastDay(p.a):lastDay(p.b), g=0;
    if(s>en){var sw=s;s=en;en=sw;}
    while(s<=en&&g++<400){if(map[s]&&(p.lvl==='clash'||!map[s].cl))map[s].cl=p.lvl;s=addDays(s,1);}
  });
  // From this month to the end of next year, whether or not they have entries.
  var t=parse(today), nowIdx=t.getFullYear()*12+t.getMonth(), firstIdx=nowIdx, lastIdx=t.getFullYear()*12+23;
  var html='';
  for(var idx=firstIdx;idx<=lastIdx;idx++){
    var y=Math.floor(idx/12), mo=idx%12, days=new Date(y,mo+1,0).getDate();
    var lead=(new Date(y,mo,1).getDay()+6)%7;
    html+='<section class="month'+(idx===nowIdx?' now':'')+'"><h3>'+MON[mo]+'<span>'+y+'</span></h3><div class="grid">';
    ['M','T','W','T','F','S','S'].forEach(function(h){html+='<span class="hd">'+h+'</span>';});
    for(var b=0;b<lead;b++)html+='<span></span>';
    for(var dd=1;dd<=days;dd++){
      var k=y+'-'+p2(mo+1)+'-'+p2(dd), m=map[k], cls='day';
      if(k<today)cls+=' past';
      if(k===today)cls+=' today';
      if(m&&m.span)cls+=' span'+(m.rs?' rs':'')+(m.re?' re':'')+(m.sw==='mary'?' m':m.sw==='john'?'':' x');
      if(m&&m.cl==='clash')cls+=' hard';
      var lab=dd+' '+MON[mo]+(m?', '+m.n+(m.n===1?' entry':' entries')+(m.cl==='clash'?', clash':''):'')+', add an entry';
      var dots='';
      if(m)['john','mary','both'].forEach(function(w){if(m.dots[w])dots+='<i class="'+w+(m.dots[w].undone?'':' done')+'"></i>';});
      html+='<button type="button" class="'+cls+'" data-day="'+k+'" aria-label="'+lab+'">'+dd+
        (dots?'<span class="dots">'+dots+'</span>':'')+'</button>';
    }
    html+='</div></section>';
  }
  var box=$('months'), keep=box.scrollLeft;
  box.innerHTML=html;
  if(monthsPlaced)box.scrollLeft=keep;
  else{monthsPlaced=true;jumpToNow();}
}
// Gentle scrolling everywhere, unless the phone is set to reduce motion.
function glide(){return window.matchMedia&&matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth';}
function jumpToNow(smooth){
  var box=$('months'), cur=box&&box.querySelector('.month.now');
  if(!cur)return;
  var left=box.scrollLeft+cur.getBoundingClientRect().left-box.getBoundingClientRect().left;
  if(smooth&&box.scrollTo)box.scrollTo({left:left,behavior:glide()});else box.scrollLeft=left;
}
function spill(e){
  if(e.kind!=='date'||isRange(e)||!e.time||!e.timeEnd||e.timeEnd>e.time)return null;
  if(e.span==='prev')return {d:addDays(e.start,-1),t:e.time,text:'Starts '+e.time+', listed under '+shortDate(e.start)};
  if(e.timeEnd==='00:00')return null;
  return {d:addDays(e.start,1),t:'',text:'Continues from '+shortDate(e.start)+' until '+e.timeEnd};
}
function ptrRow(e,x){
  var d=parse(x.d);
  return '<li class="row dated ptr"><span></span><div class="when"><span class="wd">'+WD[d.getDay()]+'</span><span class="dn">'+d.getDate()+'</span></div>'+
    '<div class="what"><span class="title">'+esc(e.title)+'</span><span class="meta"><span>'+esc(x.text)+'</span></span></div>'+
    '<button type="button" class="edit" data-go="'+esc(e.id)+'">Go to</button></li>';
}
function importBox(){
  if(!loaded||state.entries.length||!me)return '';
  return '<div class="import"><strong>Bring your entries across</strong><span class="hint">The online calendar is empty. To restore, choose a calendar backup file (.json). Each of you restores your own entries from the same file.</span><input type="file" id="import-file" accept=".json,application/json"></div>';
}
// Auto-tidy: entries ticked done more than 30 days ago drop out of the lists (they stay in Firebase).
// Dated entries count from their last day; undated ones from when they were ticked.
function isOld(e){
  if(!e.done)return false;
  if(e.kind==='date'&&e.start)return lastDay(e)<addDays(today,-30);
  return +e.doneAt>0&&Date.now()-e.doneAt>30*864e5;
}
function renderLists(){
  var ds=dated(), split=view!=='clash'&&view!=='flag'&&view!=='new'&&view!=='overdue'&&view!=='week';
  var oldN=0;
  function tidy(list){if(!split||showOld)return list;var keep=list.filter(function(e){return !isOld(e);});oldN+=list.length-keep.length;return keep;}
  ds=tidy(ds);
  // Overdue entries are lifted out into their own box at the top (normal views only).
  var od=split?ds.filter(isLate):[];
  if(split)ds=ds.filter(function(e){return !isLate(e);});
  var shown=hideDone?ds.filter(function(e){return !e.done;}):ds, inner='', cur='';
  if(!ds.length)inner='<p class="empty">Nothing here yet.</p>';
  else if(!shown.length)inner='<p class="empty">All done.</p>';
  else{
    var items=[];
    shown.forEach(function(e){
      items.push({d:e.start,t:e.time||'',e:e});
      var x=spill(e);
      if(x)items.push({d:x.d,t:x.t,e:e,ptr:x});
    });
    items.sort(function(a,b){return a.d!==b.d?(a.d<b.d?-1:1):(a.t<b.t?-1:a.t>b.t?1:0);});
    items.forEach(function(it){
      var e=it.e, d=parse(it.d), key=MON[d.getMonth()]+' '+d.getFullYear();
      if(key!==cur){if(cur)inner+='</ul>';inner+='<h3 class="mhead">'+key+'</h3><ul class="rows">';cur=key;}
      inner+=it.ptr?ptrRow(e,it.ptr):row(e);
    });
    inner+='</ul>';
  }
  function kind(k){return tidy(live().filter(function(e){return e.kind===k&&vis(e);}));}
  var cl='';
  if(showCl()&&CL.pairs.length){
    cl='<section class="sec"><h2>Potential clashes<span>'+CL.pairs.length+' to sort out</span></h2><ul class="clist">'+CL.pairs.map(function(p){
      var s=p.a.start>p.b.start?p.a.start:p.b.start;
      function one(e){return WHO[e.who]+': '+esc(e.title)+(e.time?' ('+esc(timeText(e))+')':'');}
      return '<li><button type="button" data-go="'+esc(p.a.id)+'" class="'+(p.lvl==='clash'?'hardline':'softline')+'"><small>'+esc(shortDate(s))+' · '+(p.lvl==='clash'?'Clash':'Same day, no times to compare')+'</small><span>'+one(p.a)+'</span><span>'+one(p.b)+'</span></button></li>';
    }).join('')+'</ul></section>';
  }
  var wk=kind('weekly'), as=kind('asap'), tb=kind('tbc');
  if(view==='clash'){
    $('lists').innerHTML=CL.pairs.length?cl+section('Entries involved',ds,inner)
      :'<p class="empty">No potential clashes at the moment. This view checks every dated entry of John’s against Mary’s and against the mutual plans.</p>';
    return;
  }
  if(view==='week'){
    // Grouped day by day: Today, Tomorrow, then the weekday. A multi-day entry shows on its first day in the window.
    var wk7=hideDone?ds.filter(function(e){return !e.done;}):ds, byDay={}, h='';
    wk7.forEach(function(e){var k=e.start<today?today:e.start;(byDay[k]=byDay[k]||[]).push(e);});
    for(var i=0;i<7;i++){
      var k=addDays(today,i), list=byDay[k]; if(!list)continue;
      var dk=parse(k), lab=i===0?'Today':i===1?'Tomorrow':WDL[dk.getDay()];
      h+='<h3 class="mhead">'+lab+' <span class="mdate">'+dk.getDate()+' '+MON[dk.getMonth()].slice(0,3)+'</span></h3><ul class="rows">'+list.map(row).join('')+'</ul>';
    }
    $('lists').innerHTML=ds.length?section('Next 7 days',ds,h||'<p class="empty">All done.</p>'):'<p class="empty">Nothing on in the next 7 days.</p>';
    return;
  }
  if(view==='overdue'){
    var ol=ds.slice().sort(function(a,b){return lastDay(a)<lastDay(b)?-1:lastDay(a)>lastDay(b)?1:0;});
    $('lists').innerHTML=ol.length?'<section class="sec overdue"><h2>Overdue<span>'+ol.length+(ol.length===1?' needs':' need')+' sorting</span></h2><ul class="rows">'+ol.map(row).join('')+'</ul></section>'
      :'<p class="empty">Nothing is overdue. Well done.</p>';
    return;
  }
  if(view==='flag'||view==='new'){
    var fp=ds.length?section('On the calendar',ds,inner):'';
    if(wk.length)fp+=section('Every weekend',wk,plainRows(wk));
    if(as.length)fp+=section('As soon as possible',as,plainRows(as));
    if(tb.length)fp+=section('No date yet',tb,plainRows(tb));
    $('lists').innerHTML=fp||'<p class="empty">'+(view==='new'?'Nothing has been added in the last 24 hours.':'Nothing is flagged at the moment.')+'</p>';
    return;
  }
  var odh='';
  if(od.length){
    od.sort(function(a,b){return lastDay(a)<lastDay(b)?-1:lastDay(a)>lastDay(b)?1:0;});
    // Hide / Show is remembered on this device until changed.
    odh='<section class="sec overdue'+(odHidden?' shut':'')+'"><h2>Overdue<span>'+od.length+(od.length===1?' needs':' need')+' sorting'+
      '<button type="button" class="linkbtn odt" id="od-btn" aria-expanded="'+(odHidden?'false':'true')+'">'+(odHidden?'Show':'Hide')+'</button></span></h2>'+
      (odHidden?'':'<ul class="rows">'+od.map(row).join('')+'</ul>')+'</section>';
  }
  var olderBtn=oldN||showOld?'<p class="older"><button type="button" class="linkbtn" id="old-btn">'+(showOld?'Hide older completed entries':'Show '+oldN+' older completed '+(oldN===1?'entry':'entries')+' (done over 30 days ago)')+'</button></p>':'';
  $('lists').innerHTML=importBox()+odh+cl+section('On the calendar',ds,inner)+
    (wk.length?section('Every weekend',wk,plainRows(wk)):'')+   // retired: only shows leftovers not yet converted
    (as.length?section('As soon as possible',as,plainRows(as)):'')+   // retired: only shows leftovers not yet converted
    section('No date yet',tb,plainRows(tb))+olderBtn;
}
function renderAll(){
  if(!booted)return;
  var ae=document.activeElement, refocus=ae&&ae.id&&ae.id.indexOf('cm-')===0?ae.id:null, caret=refocus?ae.selectionStart:0;
  today=iso(new Date());CL=computeClashes();renderMast();renderMonths();renderLists();
  if(refocus){var ta=$(refocus);if(ta){ta.focus({preventScroll:true});try{ta.setSelectionRange(caret,caret);}catch(x){}}}
}

/* ---------- form ---------- */
function openForm(entry,presetDate){
  if(!entry&&!me){
    formOpen=false; editingId=null;
    $('formwrap').innerHTML='<p class="err" role="alert">This account isn’t matched to John or Mary yet, so entries can’t be added. Check JOHN_UID and MARY_UID at the top of app.js.</p>';
    return;
  }
  editingId=entry?entry.id:null; formOpen=true;
  var k=entry?(entry.kind==='date'&&entry.end&&entry.end!==entry.start?'range':entry.kind):'date';
  function opt(v,l){return '<option value="'+v+'"'+(k===v?' selected':'')+'>'+l+'</option>';}
  // Reminders: new entries start with none ticked (no reminder). Existing entries show what they have.
  var remSet=entry?remCodes(entry):[];
  remAuto=false;
  var onDay='';
  if(!entry&&presetDate){
    var hit=allDated().filter(function(x){return x.start<=presetDate&&lastDay(x)>=presetDate;});
    if(hit.length)onDay='<div class="onday"><span class="hint">Already on '+esc(shortDate(presetDate))+':</span>'+hit.map(function(x){
      return '<button type="button" class="mini ghost" data-go="'+esc(x.id)+'">'+WHO[x.who]+': '+esc(x.title)+(x.time?' ('+esc(x.time)+')':'')+'</button>';
    }).join('')+'</div>';
  }
  $('formwrap').innerHTML='<form class="entry" id="entry-form" novalidate>'+
    '<h2>'+(entry?'Edit entry':'Add an entry'+(presetDate?' on '+esc(shortDate(presetDate)):''))+'</h2>'+onDay+
    '<div class="field"><label for="f-title">What</label><input id="f-title" type="text" maxlength="120" autocomplete="off" value="'+esc(entry?entry.title:'')+'"></div>'+
    '<div class="field"><label for="f-who">Whose</label><select id="f-who">'+
      ['john','mary','both'].filter(function(w){if(w==='both')return !(entry&&entry.dispute&&entry.who!=='both');return w===me||(entry&&entry.who===w);}).map(function(w){var cur=entry?entry.who:(view==='mutual'?'both':me);return '<option value="'+w+'"'+(cur===w?' selected':'')+'>'+(w==='both'?'Mutual (both of us)':WHO[w])+'</option>';}).join('')+'</select></div>'+
    '<div class="field" id="f-by-w"><label for="f-by">Entered by</label><select id="f-by">'+
      ['john','mary'].filter(function(w){var keep=entry&&entry.by?entry.by:me;return !keep||w===keep;}).map(function(w){var cur=entry&&entry.by?entry.by:(me||(view==='mary'?'mary':'john'));return '<option value="'+w+'"'+(cur===w?' selected':'')+'>'+WHO[w]+'</option>';}).join('')+'</select></div>'+
    '<div class="field"><label for="f-kind">When</label><select id="f-kind">'+
      opt('date','On a date')+opt('range','Over several days')+opt('tbc','No date yet')+'</select></div>'+
    '<div class="pair" id="f-dates"><div class="field"><label for="f-start" id="f-start-l">Date</label><input id="f-start" type="date" value="'+esc(entry&&entry.start?entry.start:(presetDate||''))+'"></div>'+
      '<div class="field" id="f-end-w"><label for="f-end">To</label><input id="f-end" type="date" value="'+esc(entry&&entry.end?entry.end:'')+'"></div></div>'+
    '<div class="pair" id="f-times"><div class="field"><label for="f-time">Start time (optional)</label><input id="f-time" type="time" value="'+esc(entry&&entry.time?entry.time:'')+'"></div>'+
      '<div class="field"><label for="f-time-end">End time (optional)</label><input id="f-time-end" type="time" value="'+esc(entry&&entry.timeEnd?entry.timeEnd:'')+'"></div></div>'+
    '<div class="field" id="f-span-w"><label for="f-span">Runs past midnight</label><select id="f-span"><option value="next"'+(entry&&entry.span==='prev'?'':' selected')+'>Starts on this date, ends next day</option><option value="prev"'+(entry&&entry.span==='prev'?' selected':'')+'>Ends on this date, starts day before</option></select></div>'+
    '<fieldset class="field rems" id="f-remind-w"><legend>Remind me</legend>'+
      REMS.map(function(o){
        return '<label class="remopt'+(o[2]?' needtime':'')+'"><input type="checkbox" name="rem" value="'+o[0]+'"'+(remSet.indexOf(o[0])>=0?' checked':'')+'> '+o[1]+'</label>';
      }).join('')+
      '<span class="fhint" id="f-rem-hint">None ticked = no reminder.</span>'+
      '<div class="field nagw" id="f-nag-w"><label for="f-nag">Keep nagging me</label><select id="f-nag">'+
        [['','Off'],['3','Every hour from 3 hours before'],['6','Every hour from 6 hours before'],['12','Every hour from 12 hours before']].map(function(o){
          return '<option value="'+o[0]+'"'+(String((entry&&entry.nag)||'')===o[0]?' selected':'')+'>'+o[1]+'</option>';
        }).join('')+'</select><span class="fhint">Stops as soon as it’s ticked done.</span></div>'+
    '</fieldset>'+
    '<div class="field" id="f-rep-w"><label for="f-rep">Repeats</label><select id="f-rep">'+
      [['','Never'],['day','Every day'],['week','Every week'],['2week','Every 2 weeks'],['month','Every month'],['year','Every year']].map(function(o){
        return '<option value="'+o[0]+'"'+(((entry&&entry.repeat)||'')===o[0]?' selected':'')+'>'+o[1]+'</option>';
      }).join('')+'</select></div>'+
    '<div class="field" id="f-until-w"><label for="f-until">Ends on (optional)</label><input id="f-until" type="date" value="'+esc(entry&&entry.repeatUntil?entry.repeatUntil:'')+'"></div>'+
    '<div class="field"><label for="f-note">Note (optional)</label><input id="f-note" type="text" maxlength="80" autocomplete="off" value="'+esc(entry&&entry.note?entry.note:'')+'"></div>'+
    '<p class="err" id="f-err" role="alert"></p>'+
    '<div class="actions"><button type="submit" class="btn primary">'+(entry?'Save changes':'Add to calendar')+'</button>'+
      '<button type="button" class="btn" id="f-cancel">Cancel</button>'+
      (entry?'<button type="button" class="btn danger" id="f-remove">Remove entry</button>':'')+'</div></form>';
  syncKind();
  $('formwrap').scrollIntoView({block:'start',behavior:glide()});
  if(!presetDate||entry)$('f-title').focus();else $('f-title').focus({preventScroll:true});
}
function syncKind(){
  var k=$('f-kind').value, isD=k==='date'||k==='range';
  $('f-dates').hidden=!isD;
  $('f-end-w').hidden=k!=='range';
  $('f-times').hidden=k!=='date';
  var st=$('f-time').value, et=$('f-time-end').value;
  $('f-span-w').hidden=!(k==='date'&&st&&et&&et<=st);
  $('f-by-w').hidden=$('f-who').value!=='both';
  $('f-remind-w').hidden=!isD;
  syncRems();
  $('f-rep-w').hidden=!isD;
  $('f-until-w').hidden=!isD||!$('f-rep').value;
  $('f-until').min=$('f-start').value||'';
  $('f-dates').className='pair'+(k==='range'?'':' one');
  $('f-start-l').textContent=k==='range'?'From':'Date';
  syncEnd();
}
// "Over several days": the To date can't be before From, and starts on the From date,
// so its calendar pop-up opens on the right month instead of this month.
var REMS=[['week','1 week before (8am)',0],['daybefore','The day before (6pm)',0],['morning','8am on the day',0],['60','1 hour before',1],['15','15 minutes before',1],['at','At the start time',1]];
var remAuto=false;
function remCodes(e){
  if(Array.isArray(e.reminds))return e.reminds.slice();
  if(e.remind==='none')return [];
  if(e.remind)return [e.remind];
  return [e.time?'60':'morning'];
}
// Times-based choices (and nagging) only make sense with a start time.
function syncRems(){
  var w=$('f-remind-w'); if(!w)return;
  var timed=!!$('f-time').value&&$('f-kind').value==='date';
  if(remAuto){ // untouched new entry: keep the Automatic pick in step with the time
    w.querySelectorAll('input[name=rem]').forEach(function(c){c.checked=c.value===(timed?'60':'morning');});
  }
  w.querySelectorAll('.remopt.needtime').forEach(function(l){l.hidden=!timed;});
  $('f-nag-w').hidden=!timed;
  // Grey out any reminder the hourly nag already covers (same minute), and give it back if the nag goes.
  var cov=timed?nagCovered($('f-start').value,$('f-time').value,+$('f-nag').value):[];
  w.querySelectorAll('input[name=rem]').forEach(function(c){
    var lab=c.closest('.remopt'), on=cov.indexOf(c.value)>=0;
    if(on&&!c.disabled){c.dataset.was=c.checked?'1':'0';c.checked=false;c.disabled=true;lab.classList.add('covered');
      var n=document.createElement('span');n.className='covnote';n.textContent='covered by the hourly nag';lab.appendChild(n);}
    else if(!on&&c.disabled){c.disabled=false;c.checked=c.dataset.was==='1';lab.classList.remove('covered');var cn=lab.querySelector('.covnote');if(cn)cn.remove();}
  });
}
// Which reminder choices land on the same minute as one of the nag's hourly buzzes.
function remDueLocal(code,date,time){
  if(!date)return null;
  var a=date.split('-').map(Number), t=(time||'08:00').split(':').map(Number);
  var start=new Date(a[0],a[1]-1,a[2],t[0],t[1]).getTime();
  if(code==='week')return new Date(a[0],a[1]-1,a[2]-7,8,0).getTime();
  if(code==='daybefore')return new Date(a[0],a[1]-1,a[2]-1,18,0).getTime();
  if(code==='morning')return new Date(a[0],a[1]-1,a[2],8,0).getTime();
  if(code==='60')return start-3600000;
  if(code==='15')return start-900000;
  if(code==='at')return start;
  return null;
}
function nagCovered(date,time,nag){
  if(!date||!time||!(nag===3||nag===6||nag===12))return [];
  var a=date.split('-').map(Number), t=time.split(':').map(Number), start=new Date(a[0],a[1]-1,a[2],t[0],t[1]).getTime(), marks=[];
  for(var h=1;h<=nag;h++)marks.push(start-h*3600000);
  return REMS.map(function(o){return o[0];}).filter(function(c){return marks.indexOf(remDueLocal(c,date,time))>=0;});
}
// Light line on the entry: what reminders you'll get (your own entries and mutual plans).
var REMSHORT={week:'1 week before',daybefore:'day before, 6pm',morning:'8am on the day','60':'1 hour before','15':'15 min before',at:'at the start time'};
function remLine(e){
  if(!me||e.kind!=='date'||!e.start||e.done||(e.who!==me&&e.who!=='both'))return '';
  var timed=!!e.time, list=remCodes(e).filter(function(c){return REMSHORT[c]&&(timed||['60','15','at'].indexOf(c)<0);})
    .sort(function(a,b){return REMS.findIndex(function(o){return o[0]===a;})-REMS.findIndex(function(o){return o[0]===b;});})
    .map(function(c){return REMSHORT[c];});
  if(timed&&(+e.nag===3||+e.nag===6||+e.nag===12)){
    var cv=nagCovered(e.start,e.time,+e.nag).map(function(c){return REMSHORT[c];});
    list=list.filter(function(x){return cv.indexOf(x)<0;});
    list.push('hourly from '+e.nag+'h before');
  }
  return '<span class="remline">'+(list.length?'🔔 '+esc(list.join(' · ')):'No reminder set')+'</span>';
}
function syncEnd(){
  var st=$('f-start'), en=$('f-end'); if(!st||!en)return;
  en.min=st.value||'';
  if(st.value&&$('f-kind').value==='range'&&(!en.value||en.value<st.value))en.value=st.value;
}
/* ---------- postpone ---------- */
// Only on your own entries (or mutual plans you made). Moves it to a new date, or to "No date yet",
// keeps "was Tue 8 Dec", and asks the other person to affirm (or OK, for a mutual plan).
function openPostpone(e){
  formOpen=true; editingId=e.id;
  $('formwrap').innerHTML='<form class="entry" id="pp-form" data-pid="'+esc(e.id)+'" novalidate>'+
    '<h2>Postpone “'+esc(e.title)+'”</h2>'+
    '<p class="hint">Currently '+esc(shortDate(e.start))+(e.time?' at '+esc(e.time):'')+(e.end&&e.end!==e.start?' to '+esc(shortDate(e.end)):'')+'. '+WHO[other()]+' will be asked to '+(e.who==='both'?'OK':'affirm')+' the change.</p>'+
    '<div class="pair" id="pp-dates"><div class="field"><label for="pp-date">New date</label><input id="pp-date" type="date" min="'+today+'" value=""></div>'+
      '<div class="field"><label for="pp-time">Time (optional)</label><input id="pp-time" type="time" value="'+esc(e.time||'')+'"></div></div>'+
    '<label class="ppcheck" for="pp-tbd"><input type="checkbox" id="pp-tbd"> Date to be decided</label>'+
    '<p class="err" id="pp-err" role="alert"></p>'+
    '<div class="actions"><button type="submit" class="btn primary">Postpone</button><button type="button" class="btn" id="f-cancel">Cancel</button></div></form>';
  $('formwrap').scrollIntoView({block:'start',behavior:glide()});
  $('pp-date').focus({preventScroll:true});
}
function dayGap(a,b){return Math.round((parse(b)-parse(a))/864e5);}
function submitPostpone(id){
  var e=byId(id); if(!e||!canEdit(e))return closeForm();
  var tbd=$('pp-tbd').checked, nd=$('pp-date').value, nt=$('pp-time').value;
  if(!tbd&&!nd){$('pp-err').textContent='Choose a new date, or tick “Date to be decided”.';$('pp-date').focus();return;}
  if(!tbd&&nd===e.start&&(nt||'')===(e.time||'')){$('pp-err').textContent='That’s the same date and time it already has.';return;}
  e.postponed={by:me,at:Date.now(),from:e.start,fromTime:e.time||''};
  if(tbd){
    e.kind='tbc'; ['start','end','time','timeEnd','span'].forEach(function(k){delete e[k];});
  }else{
    var len=e.end?dayGap(e.start,e.end):0;
    e.start=nd; if(len>0)e.end=addDays(nd,len);else delete e.end;
    if(nt){if(e.timeEnd&&e.time&&nt!==e.time){delete e.timeEnd;delete e.span;}e.time=nt;}else{delete e.time;delete e.timeEnd;delete e.span;}
  }
  // The other person has to look again: a second-opinion request on your entry, or back to "waiting for OK" on a mutual plan.
  delete e.ok; if(e.who!=='both')e.ask=true;
  delete e.mergedInto; if(e.okWith)delete e.okWith;
  tell(other(),WHO[me]+' postponed “'+e.title+'”',tbd?'New date to be decided (was '+ppWas(e.postponed)+')':'Now '+shortDate(e.start)+(e.time?' '+e.time:'')+' (was '+ppWas(e.postponed)+')',e.id);
  closeForm(); openCmt=e.id; cmtDraft='';
  save(e); renderAll(); reveal(e.id);
  var ct=$('cm-'+e.id); if(ct)ct.focus({preventScroll:true});
}
function closeForm(){formOpen=false;editingId=null;$('formwrap').innerHTML='';}
function submitForm(){
  var title=$('f-title').value.trim(), k=$('f-kind').value, start=$('f-start').value, end=$('f-end').value, note=$('f-note').value.trim();
  var who=$('f-who').value, tm=k==='date'?$('f-time').value:'', te=k==='date'?$('f-time-end').value:'';
  var err='';
  if(!title)err='Give the entry a name.';
  else if((k==='date'||k==='range')&&!start)err='Pick a date, or change When to "No date yet".';
  else if(k==='range'&&!end)err='Pick the last day too.';
  else if(k==='range'&&end<start)err='The last day is before the first day.';
  else if((k==='date'||k==='range')&&$('f-rep').value&&$('f-until').value&&$('f-until').value<start)err='“Ends on” is before the first date.';
  else if(te&&!tm)err='Add a start time, or clear the end time.';
  if(err){$('f-err').textContent=err;return;}
  var e=editingId?byId(editingId):null, isNewEntry=!e;
  function content(x){return [x.title,x.kind,x.who,x.start,x.end,x.time,x.timeEnd,x.span,x.note,x.repeat,x.repeatUntil].map(function(v){return v||'';}).join('|');}
  var before=e?content(e):'', prevWho=e?e.who:'', prevFlag=!!(e&&(e.ok||e.dispute||e.ask));
  if(!e){e={id:newId(),done:false,at:Date.now()};state.entries.push(e);}
  e.title=title; e.kind=k==='range'?'date':k;
  var nw=WHO[who]?who:(me||'john');
  // Changing whose entry it is clears a second-opinion request and any affirm or OK,
  // but a dispute stays until the person who raised it takes it back.
  if(e.who&&e.who!==nw){delete e.ask;delete e.ok;}
  if(nw!=='both')delete e.was;
  e.who=nw;
  delete e.by;
  if(e.who==='both'){e.by=$('f-by').value==='mary'?'mary':'john';}
  delete e.start; delete e.end; delete e.note; delete e.time; delete e.timeEnd; delete e.span;
  if(tm){e.time=tm;if(te)e.timeEnd=te;}
  if(tm&&te&&te<=tm&&$('f-span').value==='prev')e.span='prev';
  if(e.kind==='date'){e.start=start;if(k==='range'&&end!==start)e.end=end;}
  if(note)e.note=note;
  delete e.remind;
  if(e.kind==='date'){
    var timedNow=!!e.time;
    // Greyed-out (covered by the nag) choices are kept, so they come back if the nag is switched off later.
    e.reminds=[].slice.call(document.querySelectorAll('#f-remind-w input[name=rem]')).filter(function(c){return c.checked||(c.disabled&&c.dataset.was==='1');}).map(function(c){return c.value;})
      .filter(function(v){return timedNow||['60','15','at'].indexOf(v)<0;});
    var ng=$('f-nag').value; if(ng&&timedNow)e.nag=+ng;else delete e.nag;
  }else{delete e.reminds;delete e.nag;}
  var rp=$('f-rep').value, ru=$('f-until').value;
  if(rp&&e.kind==='date'){
    // The repeat pattern counts from the date it's set on (or re-dated to).
    if(e.repeat!==rp||!e.rAnchor||isNewEntry||content(e)!==before)e.rAnchor=e.start;
    e.repeat=rp; if(ru)e.repeatUntil=ru;else delete e.repeatUntil;
  }else{delete e.repeat;delete e.repeatUntil;delete e.rAnchor;}
  var changedNow=!isNewEntry&&content(e)!==before, N=WHO[me]||'';
  if(isNewEntry)tell(other(),e.who==='both'?N+' added a mutual plan':N+' added an entry',desc(e)+(e.who==='both'?' (needs your OK)':''),e.id);
  else if(e.who==='both'&&prevWho!=='both')tell(other(),N+' made a plan mutual',desc(e)+' (needs your OK)',e.id);
  else if(changedNow&&(e.who==='both'||prevFlag))tell(other(),N+' changed '+(e.who==='both'?'a mutual plan':'an entry'),desc(e),e.id);
  if(!isNewEntry&&content(e)!==before){
    e.edited={by:me,at:Date.now()};
    // An edit cancels an affirm or OK: the other person has to look again.
    if(e.who!=='both'&&(e.ok||e.dispute))e.ask=true;
    delete e.ok;
  }
  var id=e.id;
  closeForm(); save(e);
  if(!vis(e)){view='all';lsSet(VIEW,'all');}
  renderAll(); reveal(id);
}
function reveal(id){
  var r=document.querySelector('.row[data-id="'+id+'"]');
  if(!r)return false;
  r.scrollIntoView({block:'center',behavior:glide()});
  r.classList.remove('flash'); void r.offsetWidth; r.classList.add('flash');
  return true;
}

/* ---------- events ---------- */
document.addEventListener('change',function(ev){
  var t=ev.target;
  if(t.id==='import-file'||t.id==='import-file2'){if(t.files&&t.files[0])importFile(t.files[0]);t.value='';return;}
  if(t.dataset&&t.dataset.mut){
    var mu=byId(t.dataset.mut); if(!mu)return;
    if(!me||(mu.who!==me&&!(mu.who==='both'&&mu.was===me))){renderAll();return;}
    // A dispute survives switching to mutual and back; only the person who raised it can clear it.
    if(t.checked&&mu.who!=='both'&&mu.dispute){renderAll();return;}
    if(t.checked&&mu.who!=='both'){mu.was=mu.who;mu.who='both';delete mu.ask;delete mu.ok;if(me)mu.by=me;else delete mu.by;tell(other(),WHO[me]+' made a plan mutual',desc(mu)+' (needs your OK)',mu.id);}
    else if(!t.checked&&mu.who==='both'&&mu.was){mu.who=mu.was;delete mu.was;delete mu.by;delete mu.ok;tell(other(),WHO[me]+' took a plan off mutual',desc(mu),mu.id);}
    save(mu); renderAll();
    var ma=$('m-'+mu.id); if(ma)ma.focus({preventScroll:true});
  }else if(t.dataset&&t.dataset.flag){
    var fe=byId(t.dataset.fid); if(!fe)return;
    if(t.checked)fe[t.dataset.flag]=true;else delete fe[t.dataset.flag];
    if(t.dataset.flag==='ask'){delete fe.ok;if(t.checked){openCmt=fe.id;cmtDraft='';tell(other(),WHO[me]+' wants a second opinion',desc(fe),fe.id);}else if(openCmt===fe.id)openCmt=null;}
    if(t.dataset.flag==='dispute'&&t.checked){delete fe.ok;delete fe.ask;}
    save(fe); renderAll();
    var ct=openCmt===fe.id&&$('cm-'+fe.id), sa=$('s-'+fe.id);
    if(ct)ct.focus({preventScroll:true});else if(sa)sa.focus({preventScroll:true});
  }else if(t.dataset&&t.dataset.tick){
    var e=byId(t.dataset.tick); if(!e)return;
    if(!canTick(e)){t.checked=!!e.done;return;}
    if(t.checked&&REP[e.repeat]&&e.kind==='date'&&e.start){
      var nx=nextOcc(e);
      if(nx){
        var len=e.end?dayGap(e.start,e.end):0, was=e.start;
        e.lastDone=was; e.lastDoneAt=Date.now(); e.doneCount=(e.doneCount||0)+1;
        e.start=nx; if(len>0)e.end=addDays(nx,len);
        delete e.postponed;
        save(e); renderAll(); reveal(e.id);
        note('Done for '+shortDate(was)+'. Next: '+shortDate(nx));
        return;
      }
    }
    e.done=t.checked; if(e.done)e.doneAt=Date.now();else delete e.doneAt;
    justDone=e.done?e.id:null; setTimeout(function(){justDone=null;},700);
    if(e.who==='both')tell(other(),WHO[me]+(e.done?' ticked off a mutual plan':' unticked a mutual plan'),desc(e),e.id);
    save(e); renderAll();
    var again=$('c-'+e.id); if(again)again.focus({preventScroll:true});
  }else if(t.id==='f-kind'||t.id==='f-who'||t.id==='f-time'||t.id==='f-time-end'||t.id==='f-rep')syncKind();
});
document.addEventListener('change',function(ev){if(ev.target.name==='rem')remAuto=false;if(ev.target.id==='f-time'||ev.target.id==='f-kind'||ev.target.id==='f-nag'||ev.target.id==='f-start')syncRems();if(ev.target.id==='f-start'){syncEnd();var fu=$('f-until');if(fu)fu.min=ev.target.value||'';}if(ev.target.id==='pp-tbd'){var off=ev.target.checked;$('pp-date').disabled=off;$('pp-time').disabled=off;$('pp-err').textContent='';}});
document.addEventListener('input',function(ev){if(ev.target.id&&ev.target.id.indexOf('cm-')===0)cmtDraft=ev.target.value;});
document.addEventListener('submit',function(ev){
  ev.preventDefault();
  if(ev.target.id==='entry-form')submitForm();
  else if(ev.target.id==='pp-form')submitPostpone(ev.target.dataset.pid);
  else if(ev.target.dataset.cform){
    var cid=ev.target.dataset.cform, txt=cmtDraft.trim();
    if(!txt||!me||!byId(cid))return;
    openCmt=null; cmtDraft='';
    addComment(cid,txt.slice(0,300));
    var cen=byId(cid); if(cen)tell(other(),WHO[me]+' commented on “'+cen.title+'”',txt.slice(0,140),cid);
    renderAll();
  }
});
document.addEventListener('click',function(ev){
  var t=ev.target.closest('button'); if(!t)return;
  if(t.id==='signout-btn'){closeForm();(lsGet(PUSH)==='on'?pushOff():Promise.resolve()).then(function(){signOut(auth);});}
  else if(t.id==='push-on'){pushOn();}
  else if(t.id==='backup-btn'){exportBackup();}
  else if(t.id==='push-off'){pushOff();setStatus('Notifications off for this phone');}
  else if(t.id==='add-btn'){openForm(null,null);}
  else if(t.id==='hide-btn'){hideDone=!hideDone;lsSet(HIDE,hideDone?'1':'0');renderAll();}
  else if(t.id==='f-cancel'){closeForm();}
  else if(t.id==='f-remove'){
    if(t.dataset.armed){
      var gid=editingId, ge=byId(gid);
      if(ge&&!canEdit(ge)){closeForm();return;}
      state.entries=state.entries.filter(function(e){return e.id!==gid;});
      if(ge&&(ge.who==='both'||ge.ok||ge.dispute||ge.ask))tell(other(),WHO[me]+' removed '+(ge.who==='both'?'a mutual plan':'an entry'),desc(ge),'');
      closeForm(); drop(gid); renderAll();
    }else{t.dataset.armed='1';t.textContent='Tap again to remove';}
  }
  else if(t.dataset.merge){
    var me1=byId(t.dataset.merge), into=byId(t.dataset.into);
    if(me1&&into&&me1.who===me&&into.who==='both'){me1.mergedInto=into.id;save(me1);renderAll();reveal(into.id);}
  }
  else if(t.dataset.fine){
    var fe1=byId(t.dataset.fine), wm=byId(t.dataset.with);
    if(fe1&&wm&&fe1.who===me&&wm.who==='both'){var ow={};if(fe1.okWith)Object.keys(fe1.okWith).forEach(function(k){if(byId(k))ow[k]=fe1.okWith[k];});ow[wm.id]=sig(wm)+'#'+sig(fe1);fe1.okWith=ow;save(fe1);renderAll();reveal(fe1.id);}
  }
  else if(t.dataset.unmerge){
    var ue=byId(t.dataset.unmerge);
    if(ue&&ue.who===me){delete ue.mergedInto;save(ue);renderAll();reveal(ue.id);}
  }
  else if(t.dataset.del){
    var de=byId(t.dataset.del);
    if(!de||!canEdit(de))return;
    if(t.dataset.armed){
      if(editingId===de.id)closeForm();
      state.entries=state.entries.filter(function(e){return e.id!==de.id;});
      if(de.who==='both'||de.ok||de.dispute||de.ask)tell(other(),WHO[me]+' removed '+(de.who==='both'?'a mutual plan':'an entry'),desc(de),'');
      drop(de.id); renderAll();
    }else{
      t.dataset.armed='1'; t.textContent='Sure?';
      setTimeout(function(){if(t.isConnected&&t.dataset.armed){delete t.dataset.armed;t.textContent='Delete';}},4000);
    }
  }
  else if(t.dataset.verdict){
    var ve=byId(t.dataset.vid);
    if(!ve||!me||ve.who===me)return;
    if(ve.who==='both'&&(!ve.by||ve.by===me))return;
    var vN=WHO[me], vMut=ve.who==='both', vTo=ownerOf(ve);
    if(t.dataset.verdict==='ok'){
      if(!ve.dispute&&ve.ok===me){delete ve.ok;tell(vTo,vN+(vMut?' took back their OK':' took back their affirm'),desc(ve),ve.id);}      // tap again: take the affirm back
      else{ve.ok=me;delete ve.dispute;delete ve.ask;tell(vTo,vN+(vMut?' OK’d your plan':' affirmed your entry'),desc(ve),ve.id);}
    }else{
      if(ve.dispute){delete ve.dispute;tell(vTo,vN+' withdrew a dispute',desc(ve),ve.id);}               // tap again: take the dispute back
      else{ve.dispute=true;delete ve.ok;delete ve.ask;openCmt=ve.id;cmtDraft='';tell(vTo,vN+' disputed '+(vMut?'your plan':'your entry'),desc(ve),ve.id);}
    }
    save(ve); renderAll();
    if(openCmt===ve.id){var vt=$('cm-'+ve.id);if(vt)vt.focus({preventScroll:true});}
  }
  else if(t.dataset.copen){openCmt=t.dataset.copen;cmtDraft='';renderAll();var ta=$('cm-'+openCmt);if(ta)ta.focus();}
  else if(t.dataset.ccancel){openCmt=null;cmtDraft='';renderAll();}
  else if(t.dataset.tup){
    var te=byId(t.dataset.tup), tc=te?cmtList(te).filter(function(x){return x.cid===t.dataset.tci;})[0]:null;
    if(!tc||tc.legacy||tc.del||tc.by===me||!me)return;
    var on=!(tc.up&&tc.up[me]), tu={};
    tu['cm.'+tc.cid+'.up.'+me]=on?true:deleteField();
    // Show it straight away; Firebase confirms a moment later.
    if(te.cm&&te.cm[tc.cid]){te.cm[tc.cid].up=te.cm[tc.cid].up||{};if(on)te.cm[tc.cid].up[me]=true;else delete te.cm[tc.cid].up[me];}
    renderAll(); setStatus('Saving…');
    updateDoc(doc(db,'entries',te.id),tu).catch(failed);
    if(on)tell(tc.by,WHO[me]+' 👍 your comment on “'+te.title+'”',(tc.text||'').slice(0,100),te.id);
  }
  else if(t.dataset.cdel){
    var ce=byId(t.dataset.cdel), c=ce?cmtList(ce).filter(function(x){return x.cid===t.dataset.ci;})[0]:null;
    if(!c||c.by!==me||c.del)return;
    if(t.dataset.armed)removeComment(ce.id,c);
    else{t.dataset.armed='1';t.textContent='Delete?';t.classList.add('armed');}
  }
  else if(t.id==='now-btn'){jumpToNow(true);}
  else if(t.dataset.next){
    // Next up: jump to that entry in the list (opening the Overdue box if it's tucked away there).
    if(!reveal(t.dataset.next)&&odHidden){odHidden=false;lsSet(ODHIDE,'0');renderAll();reveal(t.dataset.next);}
  }
  else if(t.id==='today-btn'){
    // Top of list: jump to the start of whichever tab is showing (and put the month strip back on this month).
    jumpToNow(true);
    var ls=$('lists'); if(ls)ls.scrollIntoView({block:'start',behavior:glide()});
  }
  else if(t.id==='old-btn'){showOld=!showOld;renderAll();}
  else if(t.id==='od-btn'){odHidden=!odHidden;lsSet(ODHIDE,odHidden?'1':'0');renderAll();var ob=$('od-btn');if(ob)ob.focus({preventScroll:true});}
  else if(t.dataset.view){
    // Picking a tab takes you to the top of that tab's list, like "Top of list".
    view=t.dataset.view;lsSet(VIEW,view);renderAll();
    var lv=$('lists'); if(lv){lv.classList.remove('fade');void lv.offsetWidth;lv.classList.add('fade');lv.scrollIntoView({block:'start',behavior:glide()});}
  }
  else if(t.dataset.go){reveal(t.dataset.go);}
  else if(t.dataset.stoprep){
    var sr=byId(t.dataset.stoprep); if(!sr||!canEdit(sr))return;
    delete sr.repeat; delete sr.repeatUntil; delete sr.rAnchor;
    if(sr.who==='both'){delete sr.ok;tell(other(),WHO[me]+' stopped a mutual plan repeating',desc(sr)+' (needs your OK)',sr.id);}
    save(sr); renderAll(); note('“'+sr.title+'” no longer repeats. This one stays on '+shortDate(sr.start)+'.');
  }
  else if(t.dataset.undorep){
    var ur=byId(t.dataset.undorep); if(!ur||!ur.lastDone||!canTick(ur))return;
    var ul=ur.end?dayGap(ur.start,ur.end):0;
    ur.start=ur.lastDone; if(ul>0)ur.end=addDays(ur.start,ul);
    ur.doneCount=Math.max(0,(ur.doneCount||1)-1); if(!ur.doneCount)delete ur.doneCount;
    delete ur.lastDone; delete ur.lastDoneAt;
    save(ur); renderAll(); reveal(ur.id); note('Undone: back to '+shortDate(ur.start));
  }
  else if(t.dataset.pp){var pe=byId(t.dataset.pp);if(pe&&canEdit(pe))openPostpone(pe);}
  else if(t.dataset.edit){var e=byId(t.dataset.edit);if(e&&canEdit(e))openForm(e,null);}
  else if(t.dataset.day){openForm(null,t.dataset.day);}
});

/* ---------- sign in ---------- */
function friendly(code){
  if(code==='auth/invalid-credential'||code==='auth/wrong-password'||code==='auth/user-not-found'||code==='auth/invalid-email')return 'That email or password isn’t right.';
  if(code==='auth/missing-password')return 'Type your password.';
  if(code==='auth/too-many-requests')return 'Too many tries. Wait a few minutes and try again.';
  if(code==='auth/network-request-failed')return 'No internet connection. Check your Wi-Fi or data.';
  if(code==='auth/unauthorized-domain')return 'This web address isn’t on the Authorized domains list in Firebase (see point 36).';
  if(code==='auth/invalid-api-key'||code==='auth/api-key-not-valid.-please-pass-a-valid-api-key.')return 'The Firebase config at the top of app.js isn’t right. Paste it again from notes.txt.';
  return 'Sign-in failed ('+code+').';
}
$('login-form').addEventListener('submit',function(ev){
  ev.preventDefault();
  var email=$('login-email').value.trim(), pw=$('login-password').value;
  $('login-error').textContent=''; $('login-msg').textContent='';
  if(!email){$('login-error').textContent='Type your email address.';return;}
  var btn=$('login-btn'); btn.disabled=true; btn.textContent='Signing in…';
  signInWithEmailAndPassword(auth,email,pw).catch(function(err){
    $('login-error').textContent=friendly(err&&err.code);
  }).finally(function(){btn.disabled=false;btn.textContent='Sign in';});
});

// Show / hide the password while typing.
$('pw-toggle').addEventListener('click',function(){
  var pw=$('login-password'), show=pw.type==='password';
  pw.type=show?'text':'password';
  this.setAttribute('aria-pressed',show?'true':'false');
  this.setAttribute('aria-label',show?'Hide password':'Show password');
  pw.focus({preventScroll:true});
});
// Forgot password: Firebase emails a reset link to the address typed in the Email box.
$('forgot-btn').addEventListener('click',function(){
  var email=$('login-email').value.trim(), btn=this;
  $('login-error').textContent=''; $('login-msg').textContent='';
  if(!email){$('login-error').textContent='Type your email address first, then tap Forgot password.';$('login-email').focus();return;}
  btn.disabled=true;
  sendPasswordResetEmail(auth,email).then(function(){
    $('login-msg').textContent='If that address belongs to John or Mary, a reset link is on its way. Check your inbox, and your spam folder.';
  }).catch(function(err){
    $('login-error').textContent=friendly(err&&err.code);
  }).finally(function(){btn.disabled=false;});
});

function boot(){
  if(booted)return;
  booted=true;
  $('app').innerHTML='<header class="mast" id="mast"></header><div class="months" id="months" aria-label="Month view"></div>'+
    '<p class="hint">Tap any day to add an entry on that date. Scroll sideways for the rest of this year and next. <button type="button" class="linkbtn" id="now-btn">Back to this month</button></p><div id="formwrap"></div><div id="lists" style="display:flex;flex-direction:column;gap:32px"></div>'+
    '<p class="foot"><button type="button" class="linkbtn" id="backup-btn">Download backup</button> · <label for="import-file2">Import entries<input type="file" id="import-file2" accept=".json,application/json" hidden></label></p>';
  // Floating "back to top" button: shows once you've scrolled down, sits bottom-right.
  var fab=document.createElement('button');
  fab.type='button'; fab.id='top-fab'; fab.className='fab'; fab.setAttribute('aria-label','Back to top'); fab.textContent='↑';
  fab.addEventListener('click',function(){window.scrollTo({top:0,behavior:glide()});});
  document.body.appendChild(fab);
  var onScroll=function(){fab.classList.toggle('show',window.scrollY>150&&!$('app-screen').hidden);};
  window.addEventListener('scroll',onScroll,{passive:true}); onScroll();
  setInterval(renderAll,600000);
}

onAuthStateChanged(auth,function(user){
  $('loading').hidden=true;
  if(user){
    me=user.uid===JOHN_UID?'john':user.uid===MARY_UID?'mary':null;
    if(me){view=me;lsSet(VIEW,me);} // always open on your own calendar
    $('login-screen').hidden=true;
    $('app-screen').hidden=false;
    $('login-password').value=''; $('login-password').type='password'; $('login-msg').textContent='';
    boot(); renderAll(); listen();
    if(me&&lsGet(PUSH)==='on'&&pushSupported()&&Notification.permission==='granted')registerToken(true).catch(function(){});
  }else{
    if(unsub){unsub();unsub=null;}
    me=null; state.entries=[]; loaded=false;
    $('app-screen').hidden=true;
    $('login-screen').hidden=false;
  }
});

/* ---------- offline support ---------- */
if('serviceWorker' in navigator){
  navigator.serviceWorker.register('./sw.js').catch(function(){});
}
