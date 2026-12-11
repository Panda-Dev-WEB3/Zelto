import React from 'react';
import {I} from './components';
import {CONFIG} from './config';
import {capLine,money,PER_RELOAD_COPY,reloadBlocker,shortAddress,unitsToCents,zeltoNumber} from './model';

const TITLES={fund:'Add USDC',pay:'Pay with Zelto',reload:'Reload your card',freeze:'Freeze reloads?',unfreeze:'Unfreeze reloads?',rules:'Auto-reload',claim:'Claim weekly cashback',profile:'Your account',notifications:'Your notifications',addPasskey:'Add a passkey',removePasskey:'Remove your second passkey?'};
const plain=v=>String(Number(v));

// Dialog contents. Every action that moves money is checked in the browser and signed with the passkey (sign.js).
export function DialogBody(p){
 const {modal,s,quote,setQuote,busy,error,act,copy,signOut,notices}=p;
 const err=error&&<p className="form-error" role="alert">{error}</p>;
 const title=typeof modal==='object'?(modal?.event?'Transaction details':'Reload status'):TITLES[modal];
 let body=null;
 if(modal==='reload'){
  body=<form onSubmit={e=>{e.preventDefault();if(busy)return;quote?act('reload',quote):act('quote',new FormData(e.currentTarget).get('amount'));}}>
   {!quote&&<>{reloadBlocker(s)&&<p className="form-error" role="status">{reloadBlocker(s)}</p>}<label>Amount · USD<input name="amount" type="number" min="0.01" step="0.01" placeholder="0.00" required autoFocus/></label><p className="muted">Available account balance: {money(s.balance)} USDC.{s.capLeft!==null&&!reloadBlocker(s)&&<> {capLine(s.capLeft)}.</>} The fee and the card supplier’s cost are shown before you confirm.</p></>}
   {quote&&<><dl className="facts"><div><dt>Credited to your card</dt><dd>{money(unitsToCents(quote.amount))} USD</dd></div><div><dt>Card supplier cost</dt><dd>{money(unitsToCents(quote.cost))} USDC</dd></div><div><dt>Zelto fee</dt><dd>{money(unitsToCents(quote.fee))} USDC</dd></div><div><dt>Total from your account</dt><dd>{money(unitsToCents(quote.total))} USDC</dd></div><div><dt>If not filled in time</dt><dd>Refundable after {Math.round(quote.timeoutS/60)} minutes</dd></div></dl><button type="button" className="text-button" onClick={()=>setQuote(null)}>Edit amount</button></>}
   {err}<button className="pill-button primary submit-button" disabled={busy||(!quote&&!!reloadBlocker(s))}>{busy?'Confirm with your passkey…':quote?'Confirm reload':'Review details'}</button></form>;
 }
 else if(modal==='fund')body=<><p>Send USDC on {CONFIG.chainName} to your account address. It arrives in your account balance; reload your card separately when you need it.</p><p className="account-number address">{s.address}</p><button className="pill-button" onClick={()=>copy(s.address)}>Copy address</button>{CONFIG.testnet&&<div className="fund-panel"><h3>Test network</h3><p>Get 100 test USDC to try Zelto. Test USDC has no value.</p>{err}<button className="pill-button primary" disabled={busy} onClick={()=>act('faucet')}>{busy?'Confirm with your passkey…':'Get 100 test USDC'}</button></div>}</>;
 else if(modal==='freeze')body=<><p>No new reloads will reach your card and auto-reload is turned off. Your account balance stays under your control.</p><p className="muted">Your card’s current balance can still be spent: the card issuer does not offer card-level freezing yet.</p>{err}<button className="pill-button primary submit-button" disabled={busy} onClick={()=>act('freeze')}>{busy?'Freezing…':'Freeze reloads'}</button></>;
 else if(modal==='unfreeze')body=<><p>Reloads to your card are allowed again. Auto-reload stays off until you approve a new permission.</p>{err}<button className="pill-button primary submit-button" disabled={busy} onClick={()=>act('unfreeze')}>Unfreeze reloads</button></>;
 else if(modal==='claim')body=<><p>Claim {money(s.rewards)} USDC of weekly cashback into your account.</p>{err}<button className="pill-button primary submit-button" disabled={busy||!s.rewards} onClick={()=>act('claim')}>{busy?'Confirm with your passkey…':'Confirm claim'}</button></>;
 else if(modal==='pay'){
  const ready=quote?.kind==='pay';
  body=<form onSubmit={e=>{e.preventDefault();if(busy)return;const f=new FormData(e.currentTarget);ready?act('pay',quote):act('payLookup',{number:f.get('number'),amount:f.get('amount')});}}>
   {!ready&&<><p>Send USDC to another Zelto account with its eight-digit Zelto number. No fee.</p><label>Zelto number<input name="number" inputMode="numeric" autoComplete="off" placeholder="1234 5678" maxLength={9} required autoFocus/></label><label>Amount · USD<input name="amount" type="number" min="0.01" step="0.01" placeholder="0.00" required/></label><p className="muted">Available account balance: {money(s.balance)} USDC.{!s.number&&' Your own Zelto number is created with your next confirmation.'}</p></>}
   {ready&&<><dl className="facts"><div><dt>To</dt><dd>Zelto {zeltoNumber(quote.number)}</dd></div><div><dt>Account</dt><dd>{shortAddress(quote.account)}</dd></div><div><dt>Amount</dt><dd>{quote.usd} USDC</dd></div><div><dt>Fee</dt><dd>None</dd></div></dl><p className="muted">The number was checked on {CONFIG.chainName} by this browser. Payments cannot be reversed.</p><button type="button" className="text-button" onClick={()=>setQuote(null)}>Edit payment</button></>}
   {err}<button className="pill-button primary submit-button" disabled={busy}>{busy?'Confirm with your passkey…':ready?'Confirm payment':'Review payment'}</button></form>;
 }
 else if(modal==='rules'){
  const a=s.autoreload,r=a?.rules&&a.on?a.rules:null,d=a?.defaults,l=a?.limits;
  if(!a?.available)body=<p>Auto-reload is not available on this network yet.</p>;
  else body=<form onSubmit={e=>{e.preventDefault();if(busy)return;act('autoreload',Object.fromEntries(new FormData(e.currentTarget)));}}>
   <p>When your card falls below the floor, Zelto tops it back up to the target from your account balance: only to your own card, within the limits below, until the permission ends.</p>
   <div className="form-grid"><label>Floor · USD<input name="floor" type="number" min="0.01" step="0.01" defaultValue={plain(r?.floor??d.floor)} required/></label><label>Target · USD<input name="target" type="number" min="0.01" step="0.01" defaultValue={plain(r?.target??d.target)} required/></label><label>Most per reload, fees included · USD<input name="maxPerReload" type="number" min="0.01" step="0.01" defaultValue={plain(r?.maxPerReload??d.maxPerReload)} required/></label><label>Daily cap, fees included · USD<input name="dailyCap" type="number" min="0.01" step="0.01" defaultValue={plain(r?.dailyCap??d.dailyCap)} required/></label><label>Ends after · days<input name="days" type="number" min="1" max={l.maxDays} step="1" defaultValue={d.days} required/></label></div>
   <p className="muted">Each reload costs the usual fee, and your limits count it. {PER_RELOAD_COPY(l)} Freezing reloads turns auto-reload off.</p>
   {s.frozen&&<p className="form-error">Unfreeze reloads first.</p>}
   {err}<button className="pill-button primary submit-button" disabled={busy||s.frozen}>{busy?'Confirm with your passkey…':a.on?'Save new rules':'Turn on auto-reload'}</button>
   {a.on&&<button type="button" className="text-button" disabled={busy} onClick={()=>act('autoreloadOff')}>Turn off auto-reload</button>}
  </form>;
 }
 else if(modal==='addPasskey')body=<><p>Add a passkey from another device: your phone (scan the QR code your browser shows), a security key, or another password manager. You then confirm with the passkey you are using now.</p><p className="muted">Each passkey has full control of this account. Add only devices you own. You can have two passkeys.</p>{err}<button className="pill-button primary submit-button" disabled={busy} onClick={()=>act('passkeyAdd')}>{busy?'Follow your browser’s passkey prompts…':'Add a passkey'}</button></>;
 else if(modal==='removePasskey')body=<><p>Your second passkey will no longer sign in or approve anything on this account.</p>{s.passkeys.passkeys.find(k=>k.slot==='second')?.current&&<p className="muted">You are signed in with it: you will be signed out afterwards.</p>}{err}<button className="pill-button primary submit-button" disabled={busy} onClick={()=>act('passkeyRemove')}>{busy?'Confirm with your passkey…':'Remove passkey'}</button></>;
 else if(modal==='profile')body=<><p>Your passkey-owned USDC account on {CONFIG.chainName}.</p>{s.number&&<><span className="ui-label">Zelto number</span><p className="account-number">{zeltoNumber(s.number)}</p></>}<p className="account-number address">{s.address}</p><button className="pill-button" onClick={()=>copy(s.address)}>Copy address</button><button className="text-button profile-link" onClick={signOut}>Sign out {I.arrow}</button></>;
 else if(modal==='notifications')body=notices.length?notices.map(n=><p className="notification" key={n}>{n}</p>):<p>You’re all caught up.</p>;
 else if(modal?.event){const e=modal.event;body=<dl className="facts">{Object.entries({Reference:e.id,Type:e.type,Description:e.label,Amount:money(e.amount)+' USDC',Fee:money(e.fee)+' USDC',Status:e.status,Date:new Date(e.date).toLocaleString(),...(e.tx?{Transaction:`${e.tx.slice(0,10)}…${e.tx.slice(-6)}`}:{})}).map(([k,v])=><div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;}
 else if(modal?.order){const o=s.orders.find(x=>x.id===modal.order.id)??modal.order;body=<dl className="facts"><div><dt>Order</dt><dd>{o.id}</dd></div><div><dt>Credited to your card</dt><dd>{money(o.amount-o.fee)} USD</dd></div><div><dt>Status</dt><dd>{o.status}</dd></div><div><dt>Refund available after</dt><dd>{new Date(o.deadline).toLocaleTimeString()}</dd></div></dl>;}
 return <><span className="eyebrow">ZELTO NEOBANK</span><h2 id="dialog-heading">{title}</h2>{body}</>;
}
