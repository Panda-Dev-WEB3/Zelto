// Front-end adapter. All monetary values use integer USDC cents.
export const STORAGE_KEY = 'zelto-account-v2';
export const SELF = '48271936';
export const PEOPLE = {'72910483':'Alex Morgan','63182594':'Sam Rivera','90517362':'Taylor Chen'};
export const money = cents => (cents / 100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
export function amount(value) {
  if(!/^\d+(\.\d{1,2})?$/.test(String(value).trim())) throw Error('Enter an amount with up to two decimal places.');
  const cents=Math.round(Number(value)*100);
  if(!Number.isSafeInteger(cents)||cents<=0||cents>100000000)throw Error('Enter an amount greater than zero and within your account limit.');
  return cents;
}
const id=()=> 'ZL-'+crypto.randomUUID().slice(0,8).toUpperCase();
export function initialState(now=Date.now()) {
  const history=[['Funding','USDC from Base',250000,0,-6],['Reload','Card reload',-20200,300,-5],['Payment','Alex Morgan',-30000,0,-4],['Cashback','Weekly USDC cashback',1890,0,-3],['Reload','Card reload',-14140,210,-2]];
  return {version:2,balance:187550,card:12875,rewards:1840,frozen:false,auto:false,number:SELF,tier:0,passkeys:['This device'],guardian:'',rules:{floor:50,target:150,daily:250,maximum:150,days:30},expires:0,
    activity:history.map(([type,label,value,fee,day])=>({id:id(),type,label,amount:value,fee,status:'Completed',date:new Date(now+day*86400000).toISOString()})),orders:[],notices:['Your weekly cashback is ready to claim.','Your card and account balances stay separate.'],preferences:{hideBalance:false},created:now};
}
function entry(s,type,label,value,fee=0,status='Completed',now=Date.now(),reference=id()) {s.activity.unshift({id:reference,type,label,amount:value,fee,status,date:new Date(now).toISOString()});return reference;}
export function transact(state, action, now=Date.now()) {
  const s=structuredClone(state); let message='Saved';
  const take=n=>{if(n>s.balance)throw Error('Your available USDC balance is too low for this amount and fee.');s.balance-=n;};
  if(action.type==='fund') {const n=amount(action.amount);if(!['Base','Arbitrum','Ethereum','HyperEVM'].includes(action.network))throw Error('Choose a supported funding route.');s.balance+=n;entry(s,'Funding','USDC from '+action.network,n,0,'Completed',now);message='USDC added to your account';}
  else if(action.type==='pay'){const n=amount(action.amount),to=String(action.to).replace(/\s/g,'');if(to===SELF)throw Error('Choose a recipient other than your own account.');if(!PEOPLE[to])throw Error('No Zelto account matches that number. Check all eight digits.');take(n);entry(s,'Payment',PEOPLE[to]+(action.note?' · '+action.note.slice(0,80):''),-n,0,'Completed',now);message='Payment sent to '+PEOPLE[to];}
  else if(action.type==='reload') {if(s.frozen)throw Error('Unfreeze your card before reloading.');const n=amount(action.amount),fee=Math.round(n*.015);if(n>25000)throw Error('The maximum reload is 250 USDC.');take(n+fee);const ref=id();s.orders.unshift({id:ref,amount:n,fee,status:'Pending',created:now,deadline:now+900000,destination:'Your Zelto card •• 4829'});entry(s,'Reload','Card reload',-(n+fee),fee,'Pending',now,ref);message='Reload submitted';}
  else if(action.type==='settle'||action.type==='refund') {const order=s.orders.find(o=>o.id===action.id);if(!order||order.status!=='Pending')throw Error('This reload has already been resolved.');if(action.type==='refund'){if(now<order.deadline)throw Error('This reload can be refunded after its 15-minute deadline.');order.status='Refunded';s.balance+=order.amount+order.fee;entry(s,'Refund','Reload amount and fee',order.amount+order.fee,0,'Completed',now);message='Amount and fee returned';}else{if(now>=order.deadline)throw Error('The reload deadline has passed. Request a refund.');order.status='Filled';s.card+=order.amount;message='Your card has been reloaded';}const event=s.activity.find(e=>e.id===order.id);if(event)event.status=order.status;}
  else if(action.type==='freeze') {s.frozen=true;s.auto=false;s.expires=0;entry(s,'Security','Card frozen and auto-reload permission revoked',0,0,'Completed',now);message='Card frozen. Auto-reload permission revoked.';}
  else if(action.type==='unfreeze'){s.frozen=false;entry(s,'Security','Card unfrozen',0,0,'Completed',now);message='Card active. Auto-reload remains off.';}
  else if(action.type==='rules') {const r=Object.fromEntries(Object.entries(action.rules).map(([k,v])=>[k,Number(v)]));if(Object.values(r).some(v=>!Number.isFinite(v)||v<=0))throw Error('Every limit must be greater than zero.');if(r.target<=r.floor)throw Error('Target balance must be above the balance floor.');if(r.maximum>r.daily)throw Error('Maximum per reload cannot exceed your daily cap.');if(r.daily>250)throw Error('Your current daily cap cannot exceed 250 USDC.');if(!Number.isInteger(r.days)||r.days>90)throw Error('Choose a permission duration from 1 to 90 whole days.');if(action.enabled&&s.frozen)throw Error('Unfreeze your card before enabling auto-reload.');s.rules=r;s.auto=!!action.enabled;s.expires=s.auto?now+r.days*86400000:0;entry(s,'Security',s.auto?'Auto-reload permission approved':'Reload preferences saved',0,0,'Completed',now);message=s.auto?'Auto-reload enabled for your card':'Reload preferences saved';}
  else if(action.type==='revoke') {s.auto=false;s.expires=0;entry(s,'Security','Auto-reload permission revoked',0,0,'Completed',now);message='Auto-reload turned off';}
  else if(action.type==='claim'){if(s.rewards<=0)throw Error('You have no cashback available to claim.');const n=s.rewards;s.rewards=0;s.balance+=n;entry(s,'Cashback','Weekly cashback claimed',n,0,'Completed',now);message=money(n)+' USDC added to your balance';}
  else if(action.type==='passkey'){const name=String(action.name||'').trim().slice(0,40);if(!name)throw Error('Give this passkey a name.');if(s.passkeys.includes(name))throw Error('A passkey already uses that name.');if(s.passkeys.length>=5)throw Error('You can keep up to five passkeys.');s.passkeys.push(name);message='Passkey added';}
  else if(action.type==='remove-passkey'){if(s.passkeys.length<=1)throw Error('Keep at least one passkey for account access.');s.passkeys=s.passkeys.filter(p=>p!==action.name);message='Passkey removed';}
  else if(action.type==='guardian'){const value=String(action.value||'').trim();if(value&&!/^0x[0-9a-fA-F]{40}$/.test(value))throw Error('Enter a valid 0x address with 40 hexadecimal characters.');s.guardian=value;message=value?'Recovery guardian saved':'Recovery guardian removed';}
  else if(action.type==='dismiss-notices'){s.notices=[];message='All notifications marked as read';}
  else throw Error('Unknown account action.');
  return {state:s,message};
}
export function rowsFor(s,query='',type='All',month=''){return [...s.activity].sort((a,b)=>b.date.localeCompare(a.date)).filter(e=>(type==='All'||e.type===type)&&(!month||e.date.startsWith(month))&&(`${e.label} ${e.id} ${e.type} ${e.status}`).toLowerCase().includes(query.toLowerCase()));}
export function automaticReload(state,now=Date.now()) {
  if(!state.auto)return null;
  if(now>=state.expires){const result=transact(state,{type:'revoke'},now);result.message='Your auto-reload permission has expired.';return result;}
  if(state.frozen||state.card>=Math.round(state.rules.floor*100)||state.orders.some(o=>o.status==='Pending'))return null;
  const day=new Date(now).toISOString().slice(0,10);
  const used=state.orders.filter(o=>o.automatic&&o.status!=='Refunded'&&new Date(o.created).toISOString().startsWith(day)).reduce((n,o)=>n+o.amount,0);
  const cents=Math.min(Math.round(state.rules.target*100)-state.card,Math.round(state.rules.maximum*100),Math.round(state.rules.daily*100)-used,25000);
  if(cents<=0||cents+Math.round(cents*.015)>state.balance)return null;
  const result=transact(state,{type:'reload',amount:(cents/100).toFixed(2)},now);result.state.orders[0].automatic=true;result.state.activity[0].label='Automatic card reload';result.message='Automatic reload submitted within your limits';return result;
}
export function csv(rows){const safe=x=>'"'+String(x).replace(/^[=+@]|^-(?![0-9])/,"'$&").replaceAll('"','""')+'"';return '\uFEFFDate,Reference,Type,Description,Amount USDC,Fee USDC,Status\r\n'+rows.map(e=>[e.date,e.id,e.type,e.label,(e.amount/100).toFixed(2),(e.fee/100).toFixed(2),e.status].map(safe).join(',')).join('\r\n');}
