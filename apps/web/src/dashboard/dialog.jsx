import React from 'react';
import {I} from './components';
import {CONFIG} from './config';
import {money,unitsToCents} from './model';

const TITLES={fund:'Add USDC',pay:'Pay with Zelto',reload:'Reload your card',freeze:'Freeze reloads?',unfreeze:'Unfreeze reloads?',rules:'Auto-reload',claim:'Claim weekly cashback',profile:'Your account',notifications:'Your notifications'};

// Dialog contents. Every action that moves money is checked in the browser and signed with the passkey (sign.js).
export function DialogBody(p){
 const {modal,s,quote,setQuote,busy,error,act,copy,signOut,notices}=p;
 const err=error&&<p className="form-error" role="alert">{error}</p>;
 const title=typeof modal==='object'?(modal?.event?'Transaction details':'Reload status'):TITLES[modal];
 let body=null;
 if(modal==='reload'){
  body=<form onSubmit={e=>{e.preventDefault();if(busy)return;quote?act('reload',quote):act('quote',new FormData(e.currentTarget).get('amount'));}}>
   {!quote&&<><label>Amount · USD<input name="amount" type="number" min="0.01" step="0.01" placeholder="0.00" required autoFocus/></label><p className="muted">Available account balance: {money(s.balance)} USDC. The fee and the card supplier’s cost are shown before you confirm.</p></>}
   {quote&&<><dl className="facts"><div><dt>Credited to your card</dt><dd>{money(unitsToCents(quote.amount))} USD</dd></div><div><dt>Card supplier cost</dt><dd>{money(unitsToCents(quote.cost))} USDC</dd></div><div><dt>Zelto fee</dt><dd>{money(unitsToCents(quote.fee))} USDC</dd></div><div><dt>Total from your account</dt><dd>{money(unitsToCents(quote.total))} USDC</dd></div><div><dt>If not filled in time</dt><dd>Refundable after {Math.round(quote.timeoutS/60)} minutes</dd></div></dl><button type="button" className="text-button" onClick={()=>setQuote(null)}>Edit amount</button></>}
   {err}<button className="pill-button primary submit-button" disabled={busy}>{busy?'Confirm with your passkey…':quote?'Confirm reload':'Review details'}</button></form>;
 }
 else if(modal==='fund')body=<><p>Send USDC on {CONFIG.chainName} to your account address. It arrives in your account balance; reload your card separately when you need it.</p><p className="account-number address">{s.address}</p><button className="pill-button" onClick={()=>copy(s.address)}>Copy address</button>{CONFIG.testnet&&<div className="fund-panel"><h3>Test network</h3><p>Get 100 test USDC to try Zelto. Test USDC has no value.</p>{err}<button className="pill-button primary" disabled={busy} onClick={()=>act('faucet')}>{busy?'Confirm with your passkey…':'Get 100 test USDC'}</button></div>}</>;
 else if(modal==='freeze')body=<><p>No new reloads will reach your card and auto-reload is turned off. Your account balance stays under your control.</p><p className="muted">Your card’s current balance can still be spent: the card issuer does not offer card-level freezing yet.</p>{err}<button className="pill-button primary submit-button" disabled={busy} onClick={()=>act('freeze')}>{busy?'Freezing…':'Freeze reloads'}</button></>;
 else if(modal==='unfreeze')body=<><p>Reloads to your card are allowed again. Auto-reload stays off until you approve a new permission.</p>{err}<button className="pill-button primary submit-button" disabled={busy} onClick={()=>act('unfreeze')}>Unfreeze reloads</button></>;
 else if(modal==='claim')body=<><p>Claim {money(s.rewards)} USDC of weekly cashback into your account.</p>{err}<button className="pill-button primary submit-button" disabled={busy||!s.rewards} onClick={()=>act('claim')}>{busy?'Confirm with your passkey…':'Confirm claim'}</button></>;
 else if(modal==='pay')body=<><p>Send USDC to another Zelto account with their eight-digit number.</p><p className="muted">Coming soon. Until then, share your account address to receive USDC.</p></>;
 else if(modal==='rules')body=<><p>Auto-reload tops up your card when it falls below a floor you choose, only to your own card, within a daily cap and a per-reload maximum, and expires after at most 90 days.</p><p className="muted">Coming soon.</p></>;
 else if(modal==='profile')body=<><p>Your passkey-owned USDC account on {CONFIG.chainName}.</p><p className="account-number address">{s.address}</p><button className="pill-button" onClick={()=>copy(s.address)}>Copy address</button><button className="text-button profile-link" onClick={signOut}>Sign out {I.arrow}</button></>;
 else if(modal==='notifications')body=notices.length?notices.map(n=><p className="notification" key={n}>{n}</p>):<p>You’re all caught up.</p>;
 else if(modal?.event){const e=modal.event;body=<dl className="facts">{Object.entries({Reference:e.id,Type:e.type,Description:e.label,Amount:money(e.amount)+' USDC',Fee:money(e.fee)+' USDC',Status:e.status,Date:new Date(e.date).toLocaleString(),...(e.tx?{Transaction:`${e.tx.slice(0,10)}…${e.tx.slice(-6)}`}:{})}).map(([k,v])=><div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;}
 else if(modal?.order){const o=s.orders.find(x=>x.id===modal.order.id)??modal.order;body=<dl className="facts"><div><dt>Order</dt><dd>{o.id}</dd></div><div><dt>Credited to your card</dt><dd>{money(o.amount-o.fee)} USD</dd></div><div><dt>Status</dt><dd>{o.status}</dd></div><div><dt>Refund available after</dt><dd>{new Date(o.deadline).toLocaleTimeString()}</dd></div></dl>;}
 return <><span className="eyebrow">ZELTO NEOBANK</span><h2 id="dialog-heading">{title}</h2>{body}</>;
}
