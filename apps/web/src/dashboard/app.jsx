import React,{useCallback,useEffect,useLayoutEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {createPasskey,devicePublicKey,fromB64url,isValidNumber,loadDeviceKey,normalizeNumber,OpCheckError,openFromServer,resolveNumber,signWithPasskey} from '@zelto/client';
import {mutate,query,session} from './api';
import {CONFIG} from './config';
import {I} from './components';
import {DialogBody} from './dialog';
import {amount,csv,fileBlob,money,PRICE_CHANGED_COPY,priceChanged,quoteBlocker,requoted,rowsFor,rulesInput,viewState} from './model';
import {Onboarding} from './onboarding';
import {keepAlive,signOut as endSession} from './session';
import {confirmOp} from './sign';
import {Kpis,Views} from './views';
import './tokens.css';
import './base.css';
import './workspace.css';
import './responsive.css';

const TABS=['Dashboard','Card','Payments','Activity','Rewards','Controls'];
const TAB_PATHS={Dashboard:'M3 10 12 3l9 7v11h-6v-7H9v7H3Z',Card:'M3 5h18v14H3ZM3 10h18M6 15h4',Payments:'M4 8h15m-4-4 4 4-4 4M20 16H5m4-4-4 4 4 4',Activity:'M4 4h16v17H4ZM8 8h8M8 12h8M8 16h5',Rewards:'M3 8h18v5H3ZM5 13v8h14v-8M12 8v13M12 8C6 8 5 3 8 3s4 5 4 5 1-5 4-5 2 5-4 5',Controls:'M4 6h16M4 12h16M4 18h16M8 3v6M16 9v6M9 15v6'};
function TabIcon({name}){return <span className="w2__navIcon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d={TAB_PATHS[name]}/></svg></span>;}
function Nav({active,onChange}){
 const wrap=useRef(null),refs=useRef([]),[box,setBox]=useState(null);
 useLayoutEffect(()=>{const measure=()=>{const el=refs.current[TABS.indexOf(active)],host=wrap.current;if(!el||!host)return;setBox(p=>{const n={left:el.offsetLeft,width:el.offsetWidth};return p?.left===n.left&&p?.width===n.width?p:n;});};measure();const ro=new ResizeObserver(measure);ro.observe(wrap.current);document.fonts?.ready.then(measure);return()=>ro.disconnect();},[active]);
 return <nav className="w2__nav" ref={wrap} aria-label="Dashboard sections">{box&&<span className="w2__navMark" style={{transform:`translateX(${box.left}px)`,width:box.width}}/>}{TABS.map((t,i)=><button key={t} ref={el=>refs.current[i]=el} data-active={t===active} aria-current={t===active?'page':undefined} onClick={()=>onChange(t)}><TabIcon name={t}/><span>{t}</span></button>)}</nav>;
}

const message=e=>e instanceof OpCheckError?`Stopped before signing: ${e.message}. Nothing was sent.`:e?.name==='NotAllowedError'?'The passkey prompt was closed. Nothing was sent.':e?.message||'That did not work. Nothing was sent.';

// Optional parts (M8b) never block the dashboard: if one fails it shows as unavailable.
const optional=p=>p.catch(()=>null);
async function load(){
 const [account,balance,card,history,epochs,autoreload,passkeys,months]=await Promise.all([query('account.get'),query('account.balance'),query('card.get'),query('account.history'),query('cashback.epochs'),optional(query('autoreload.get')),optional(query('passkeys.list')),optional(query('statements.list'))]);
 return viewState({account,balance,card,history,epochs,autoreload,passkeys,months:months??[]});
}

/** The account a Zelto number belongs to, read from the chain by this browser (the API's answer is not trusted). */
async function payeeOf(number){
 const n=normalizeNumber(String(number??''));
 if(!isValidNumber(n))throw Error('That is not a valid Zelto number: check the eight digits.');
 if(!CONFIG.contracts.numberRegistry||!CONFIG.rpcUrl)throw Error('Payments are not available on this network yet.');
 const account=await resolveNumber(CONFIG.rpcUrl,CONFIG.contracts.numberRegistry,n);
 if(!account)throw Error('No Zelto account has this number.');
 return {number:n,account};
}

function Dashboard({onSignedOut}){
 const [s,setS]=useState(null),[loadError,setLoadError]=useState('');
 const [tab,setTab]=useState(()=>{const t=new URLSearchParams(location.search).get('tab');return TABS.includes(t)?t:'Dashboard';});
 const [query_,setQuery]=useState(''),[type,setType]=useState('All'),[month,setMonth]=useState('');
 const [modal,setModal]=useState(null),[quote,setQuote]=useState(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const [secrets,setSecrets]=useState(null),[revealing,setRevealing]=useState(false),[issuing,setIssuing]=useState(false),[selectedBar,setSelectedBar]=useState(6);
 const dialog=useRef(null),lastFocus=useRef(null);

 const refresh=useCallback(async()=>{try{setS(await load());setLoadError('');}catch(e){if(e.code==='UNAUTHORIZED'){endSession();onSignedOut();}else setLoadError(message(e));}},[onSignedOut]);
 useEffect(()=>{refresh();},[refresh]);
 useEffect(()=>keepAlive(onSignedOut),[onSignedOut]);
 // Poll faster while something is in flight (a reload being filled, a card being issued).
 const active=!!s&&(s.orders.some(o=>o.status==='Pending')||s.cardInfo?.status==='pending_payment');
 useEffect(()=>{const t=setInterval(refresh,active?3000:30000);return()=>clearInterval(t);},[refresh,active]);
 useEffect(()=>{if(!notice)return;const t=setTimeout(()=>setNotice(''),6000);return()=>clearTimeout(t);},[notice]);
 useEffect(()=>{if(modal){lastFocus.current=document.activeElement;dialog.current.showModal();document.body.classList.add('dialog-open');}else{dialog.current?.close();document.body.classList.remove('dialog-open');lastFocus.current?.focus();}},[modal]);
 // Card details disappear after 15 seconds and are never kept anywhere else.
 useEffect(()=>{if(!secrets)return;const t=setTimeout(()=>setSecrets(null),15000);return()=>clearTimeout(t);},[secrets]);

 const open=m=>{setError('');setQuote(null);setModal(m);};
 const changeTab=name=>{window.scrollTo({top:0,behavior:'instant'});setTab(name);setError('');history.replaceState(null,'','/dashboard'+(name==='Dashboard'?'':'?tab='+encodeURIComponent(name)));};
 const ctx=()=>({account:s.address,cardRef:s.cardInfo?.cardRef});
 const withClaims=b=>(b.summary.claims?.length?' Your weekly cashback was claimed with it.':'')+(b.summary.register?' Your Zelto number was created with it.':'');

 const act=async(kind,arg)=>{
  if(busy)return;setBusy(true);setError('');
  try{
   if(kind==='quote'){const a=amount(arg);const q={...(await query('reload.quote',{amount:a})),usd:a};const why=quoteBlocker(q);if(why)throw new Error(why);setQuote(q);}
   else if(kind==='reload'){const b=await mutate('reload.build',{amount:arg.usd});if(priceChanged(arg,b.summary)){setQuote(requoted(arg,b.summary));throw new Error(PRICE_CHANGED_COPY);}await confirmOp(b,ctx());setModal(null);setNotice('Reload submitted. Your card is usually credited within a few minutes.'+withClaims(b));}
   else if(kind==='claim'){const b=await mutate('ops.claimBuild');await confirmOp(b,ctx());setModal(null);setNotice('Cashback added to your account balance.');}
   else if(kind==='faucet'){const b=await mutate('ops.faucetBuild');await confirmOp(b,ctx());setModal(null);setNotice('100 test USDC added to your account.'+withClaims(b));}
   else if(kind==='freeze'){const r=await mutate('card.freeze');if(r.op)await confirmOp(r.op,ctx());setModal(null);setNotice('Reloads frozen. Auto-reload is off.');}
   else if(kind==='unfreeze'){await mutate('card.unfreeze');setModal(null);setNotice('Reloads allowed again. Auto-reload stays off.');}
   else if(kind==='refund'){const b=await mutate('reload.refundBuild',{orderId:arg.id});await confirmOp(b,ctx());setNotice('Amount and fee returned to your account.');}
   else if(kind==='payLookup'){const usd=amount(arg.amount);const p=await payeeOf(arg.number);if(p.account.toLowerCase()===s.address.toLowerCase())throw Error('This is your own Zelto number.');const api=await query('pay.lookup',{number:p.number});if(api.account.toLowerCase()!==p.account.toLowerCase())throw Error('Stopped: the Zelto service and the chain disagree about this number. Nothing was sent.');setQuote({kind:'pay',...p,usd});return;}
   else if(kind==='pay'){const p=await payeeOf(arg.number);const b=await mutate('pay.build',{number:p.number,amount:arg.usd});await confirmOp(b,{...ctx(),payee:p.account});setModal(null);setQuote(null);setNotice(`Sent ${arg.usd} USDC.`+withClaims(b));}
   else if(kind==='autoreload'){const r=rulesInput(arg,s.autoreload.limits);const b=await mutate('autoreload.build',r);await confirmOp(b,ctx());setModal(null);setNotice((b.summary.replaces?'New auto-reload rules saved.':'Auto-reload is on.')+withClaims(b));}
   else if(kind==='autoreloadOff'){const b=await mutate('autoreload.revokeBuild');await confirmOp(b,ctx());setModal(null);setNotice('Auto-reload is off.'+withClaims(b));}
   else if(kind==='passkeyAdd'){const pk=await createPasskey({rpId:location.hostname,rpName:'Zelto',userName:'Zelto account'});const b=await mutate('passkeys.addBuild',pk);await confirmOp(b,{...ctx(),newPasskey:{pubX:pk.pubX,pubY:pk.pubY}});setModal(null);setNotice('Passkey added. You can sign in with either passkey.'+withClaims(b));}
   else if(kind==='passkeyRemove'){const current=s.passkeys.passkeys.find(k=>k.slot==='second')?.current;const b=await mutate('passkeys.removeBuild');await confirmOp(b,ctx());setModal(null);if(current){endSession();onSignedOut();return;}setNotice('Second passkey removed.'+withClaims(b));}
   await refresh();
  }catch(e){if(kind==='refund')setNotice(message(e));else setError(message(e));}finally{setBusy(false);}
 };
 const refund=o=>act('refund',o);
 const issueCard=async()=>{setIssuing(true);try{await mutate('card.create');await refresh();setNotice('Your card is being issued.');}catch(e){setNotice(message(e));}finally{setIssuing(false);}};
 const toggleReveal=async()=>{
  if(secrets)return setSecrets(null);
  setRevealing(true);
  try{const device=await loadDeviceKey();const b=await mutate('card.secretsBegin');const assertion=await signWithPasskey({rpId:b.rpId,challenge:fromB64url(b.challenge),credentialIds:[b.credentialId]});const sealed=await mutate('card.secrets',{assertion,devicePub:await devicePublicKey(device)});setSecrets(JSON.parse(await openFromServer(device,sealed)));}
  catch(e){setNotice(message(e));}finally{setRevealing(false);}
 };
 const statement=async(m,format)=>{if(busy)return;setBusy(true);try{const f=await mutate('statements.get',{month:m,format});const url=URL.createObjectURL(fileBlob(f));const a=document.createElement('a');a.href=url;a.download=f.filename;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);setNotice('Statement downloaded');}catch(e){setNotice(message(e));}finally{setBusy(false);}};
 const download=()=>{const rows=rowsFor(s.activity,query_,type,month),url=URL.createObjectURL(new Blob([csv(rows)],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download=`Zelto-Statement-${month||'all-activity'}.csv`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);setNotice('Statement downloaded');};
 const copy=async text=>{try{await navigator.clipboard.writeText(text);setNotice('Copied to clipboard');}catch{setNotice('Select and copy: '+text);}};
 const signOut=()=>{endSession();onSignedOut();};

 if(!s)return <main className="workspace-page"><div className="w2"><section className="w2__card onboarding-card">{loadError?<><p className="form-error" role="alert">{loadError}</p><button className="pill-button" onClick={refresh}>Try again</button></>:<p className="muted">Loading your account…</p>}</section></div></main>;
 const notices=[...(s.rewards?[`${money(s.rewards)} USDC of weekly cashback is ready to claim.`]:[]),...(s.orders.some(o=>o.status==='Pending'&&s.now>=o.deadline)?['A reload was not filled in time: request its refund on the Card tab.']:[])];
 return <main className="workspace-page" data-view={tab.toLowerCase()}><div className="w2">
  <header className="w2__top"><a className="w2__brand" href="/" aria-label="Zelto home"><i><img src="/assets/zelto-logo.webp" alt=""/></i>zelto</a><Nav active={tab} onChange={changeTab}/><div className="w2__topRight"><button className="w2__ico" aria-label="Notifications" onClick={()=>open('notifications')}>{I.bell}{notices.length>0&&<b>{notices.length}</b>}</button><button className="w2__ico" aria-label="Account settings" onClick={()=>changeTab('Controls')}>{I.gear}</button><button className="w2__me" aria-label="Your account" onClick={()=>open('profile')}>Z</button></div></header>
  <div className="w2__lead"><div className="welcome"><span className="eyebrow">YOUR MONEY, IN MOTION</span><h1>{tab==='Dashboard'?'A little more in control.':tab==='Controls'?'Your account. Your rules.':tab+'. Made simple.'}</h1><form className="w2__search" onSubmit={e=>{e.preventDefault();changeTab('Activity');}}><input aria-label="Search account activity" placeholder="Find an activity…" value={query_} onChange={e=>setQuery(e.target.value)}/><button aria-label="Search activity">{I.arrow}</button></form></div><Kpis s={s}/></div>
  {loadError&&<p className="form-error" role="alert">{loadError}</p>}
  <Views {...{s,tab,open,changeTab,download,copy,secrets,toggleReveal,revealing,issueCard,issuing,refund,query:query_,setQuery,type,setType,month,setMonth,selectedBar,setSelectedBar,statement,busy}}/>
  <footer className="dashboard-footer"><span>Zelto Neobank · Your USDC. Your rules.</span><nav aria-label="Website"><a href="/">Home</a><a href="/account">Your Account</a><a href="/technology">Technology</a></nav><a href="https://db-ip.com" rel="noopener">IP geolocation by DB-IP</a></footer>
 </div><div className="toast" role="status" aria-live="polite" data-show={!!notice}>{notice}</div>
 <dialog className="account-dialog" ref={dialog} onCancel={()=>setModal(null)} onClick={e=>{if(e.target===dialog.current){const r=e.target.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)setModal(null);}}} aria-labelledby="dialog-heading"><button className="dialog-close w2__ico" aria-label="Close dialog" onClick={()=>setModal(null)}>{I.close}</button>{modal&&<DialogBody {...{modal,s,quote,setQuote,busy,error,act,copy,signOut,notices}}/>}</dialog></main>;
}

function App(){
 const [signedIn,setSignedIn]=useState(()=>!!session.get());
 const out=useCallback(()=>setSignedIn(false),[]);
 return <>{CONFIG.testnet&&<p className="testnet-banner" role="note"><strong>Testnet</strong> Test USDC and test cards on {CONFIG.chainName}. Nothing here has real value.</p>}{signedIn?<Dashboard onSignedOut={out}/>:<Onboarding onSignedIn={()=>setSignedIn(true)}/>}</>;
}
createRoot(document.getElementById('dashboard-root')).render(<App/>);
