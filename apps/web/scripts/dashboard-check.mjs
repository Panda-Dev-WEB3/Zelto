// Checks for the dashboard's view model (src/dashboard/model.js): money precision, API data -> view state,
// cashback claimability, filtering and CSV. Run by `bun run check` after the build.
import assert from 'node:assert/strict';
import {activityFrom,amount,capLine,claimable,csv,decimalToCents,ordersFrom,PAUSED_COPY,PER_RELOAD_COPY,PRICE_CHANGED_COPY,priceChanged,quoteBlocker,requoted,REGION_COPY,reloadBlocker,rowsFor,rulesInput,unitsToCents,viewState,zeltoNumber} from '../src/dashboard/model.js';

// amounts typed by the user
assert.equal(amount('12.5'),'12.50');assert.equal(amount(' 0.01 '),'0.01');assert.equal(amount('100'),'100.00');
for(const bad of ['-1','1.001','NaN','','0','0.00','1e3','12,50','99999999'])assert.throws(()=>amount(bad),undefined,bad);

// on-chain units and API decimals never round up
assert.equal(unitsToCents('20190000'),2019);assert.equal(unitsToCents(19999n),1);assert.equal(unitsToCents('9999'),0);
assert.equal(decimalToCents('12.349999'),1234);assert.equal(decimalToCents('-3.50'),-350);assert.equal(decimalToCents('7'),700);

const now=Date.parse('2026-12-05T12:00:00Z'),iso=ms=>new Date(ms).toISOString(),H=3600000;
const history=[
 {id:'reload-2',type:'reload',at:iso(now-H),status:'open',amount:'20.000000',fee:'0.190000',orderId:'2',deadline:iso(now-H+900000),tx:'0xab',auto:false},
 {id:'reload-1',type:'reload',at:iso(now-5*H),status:'filled',amount:'10.000000',fee:'0.120000',orderId:'1',deadline:iso(now-5*H+900000),tx:'0xcd',auto:true},
 {id:'cashback-3',type:'cashback',at:iso(now-2*H),status:'claimed',amount:'1.250000',fee:'0',orderId:null,deadline:null,tx:'0xef',auto:false},
 {id:'card-9',type:'card',at:iso(now-3*H),status:'success',amount:'-4.20',fee:'0',orderId:null,deadline:null,tx:null,auto:false,merchant:'=HYPERLINK("x")',kind:'purchase'},
 {id:'card-8',type:'card',at:iso(now-4*H),status:'success',amount:'10.00',fee:'0',orderId:null,deadline:null,tx:null,auto:false,merchant:null,kind:'topup'},
];
const activity=activityFrom(history);
assert.deepEqual(activity.map(a=>[a.type,a.amount,a.fee,a.status]),[['Reload',-2019,19,'Pending'],['Reload',-1012,12,'Filled'],['Cashback',125,0,'Completed'],['Card',-420,0,'Completed'],['Card',1000,0,'Completed']]);
assert.equal(activity[1].label,'Automatic card reload');assert.equal(activity[4].label,'Card credit');
const orders=ordersFrom(activity);
assert.deepEqual(orders.map(o=>[o.id,o.amount-o.fee,o.status,o.auto]),[['2',2000,'Pending',false],['1',1000,'Filled',true]]);
assert.equal(orders[0].deadline,now-H+900000);

// cashback: only posted, past the challenge window, not expired, not claimed, with a share for this account
const ep=(epoch,o)=>({epoch,status:'posted',claimableAt:iso(now-H),expiresAt:iso(now+30*24*H),mine:{amount:'0.500000'},claimed:null,...o});
const epochs=[ep('5'),ep('4',{claimableAt:iso(now+H)}),ep('3',{claimed:{amount:'1.25'}}),ep('2',{status:'vetoed'}),ep('1',{expiresAt:iso(now-1)}),ep('0',{mine:null}),ep('6',{status:'submitted',claimableAt:null,expiresAt:null}),ep('7',{mine:{amount:'0.250000'}})];
assert.deepEqual(claimable(epochs,now).map(e=>e.epoch),['5','7']);

const s=viewState({account:{address:'0x1111111111111111111111111111111111111111',number:'48271936',tier:2},balance:{usdc:'80000000',cardCents:'1580',pendingReloads:'20190000',frozen:false},card:{status:'issued',last4:'4242',cardRef:'0x01',frozen:false},history,epochs},now);
assert.equal(s.balance,8000);assert.equal(s.card,1580);assert.equal(s.pendingReloads,2019);assert.equal(s.rewards,75);assert.equal(s.claimable.length,2);assert.equal(s.orders.length,2);
assert.equal(viewState({account:{},balance:{usdc:'0',cardCents:null,pendingReloads:'0',frozen:true},card:null,history:[],epochs:[]},now).card,null);
// the chain's clock wins over the device's: epoch 4 opens once the chain passes its claimableAt
const ahead=viewState({account:{},balance:{usdc:'0',cardCents:null,pendingReloads:'0',frozen:false,chainTime:iso(now+2*H)},card:null,history:[],epochs},now);
assert.deepEqual(ahead.claimable.map(e=>e.epoch),['5','4','7']);assert.equal(ahead.now,now+2*H);

// filtering and CSV (formula injection neutralised)
assert.equal(rowsFor(activity,'','Card').length,2);assert.equal(rowsFor(activity,'automatic').length,1);assert.equal(rowsFor(activity,'neverexists').length,0);
assert.deepEqual(rowsFor(activity).map(a=>a.id),['reload-2','cashback-3','card-9','card-8','reload-1']);
assert.equal(rowsFor(activity,'','All',iso(now).slice(0,7)).length,5);assert.equal(rowsFor(activity,'','All','2020-01').length,0);
const out=csv(rowsFor(activity));assert.ok(out.includes(`"'=HYPERLINK(""x"")"`));assert.ok(out.includes('"-20.19"'));assert.ok(out.startsWith('﻿Date,'));
assert.ok(csv([{date:'d',id:'i',type:'Card',label:'-cmd',amount:1,fee:0,status:'x'}]).includes(`"'-cmd"`));
// M8b: payments in activity, Zelto numbers, auto-reload form limits, optional state defaults
const pays=activityFrom([
 {id:'pay-1',type:'paid',at:iso(now),status:'settled',amount:'-5.000000',fee:'0',tx:'0x1',counterparty:12345674},
 {id:'pay-2',type:'received',at:iso(now),status:'settled',amount:'2.500000',fee:'0',tx:'0x2',counterparty:null},
]);
assert.deepEqual(pays.map(a=>[a.type,a.label,a.amount]),[['Payment','Paid 1234 5674',-500],['Payment','Received from a Zelto account',250]]);
assert.equal(rowsFor(pays,'','Payment').length,2);
assert.equal(zeltoNumber('12345674'),'1234 5674');assert.equal(zeltoNumber(12345674),'1234 5674');assert.equal(zeltoNumber(null),'');
const limits={minReload:'5',minPerReload:'7.00',perReload:'500',perAccountDay:'1000',maxTarget:'10000',maxDays:90};
const rules={floor:'50',target:'150',maxPerReload:'150',dailyCap:'300',days:'90'};
assert.deepEqual(rulesInput(rules,limits),{floor:'50.00',target:'150.00',maxPerReload:'150.00',dailyCap:'300.00',days:90});
for(const bad of [{target:'50'},{target:'10000.01'},{maxPerReload:'4.99'},{maxPerReload:'6.99'},{maxPerReload:'500.01',dailyCap:'900'},{dailyCap:'100'},{dailyCap:'1000.01'},{days:'0'},{days:'91'},{days:'1.5'},{floor:'-1'}])
 assert.throws(()=>rulesInput({...rules,...bad},limits),undefined,JSON.stringify(bad));
// the caps include costs and fees: the smallest maximum is the total of a minimum reload
assert.throws(()=>rulesInput({...rules,maxPerReload:'6.99'},limits),{message:'Each reload must allow at least $7.00, fees included.'});
assert.equal(rulesInput({...rules,maxPerReload:'7'},limits).maxPerReload,'7.00');
assert.equal(PER_RELOAD_COPY(limits),'Up to $500.00 per reload and $1,000.00 a day, fees included. Each reload needs at least $7.00 with fees.');
const bare=viewState({account:{},balance:{usdc:'0',cardCents:null,pendingReloads:'0',frozen:false},card:null,history:[],epochs:[]},now);
assert.equal(bare.autoreload,null);assert.deepEqual(bare.passkeys,{passkeys:[],canAdd:false,available:false});assert.deepEqual(bare.months,[]);

// M9a: reload hold, region, today's cap (copy is fixed by the spec)
assert.equal(PAUSED_COPY,'Reloads are paused on this account. Contact Zelto support.');
assert.equal(REGION_COPY,"Card ordering and reloads aren't available in your region.");
assert.equal(reloadBlocker({held:true,regionBlocked:true}),PAUSED_COPY);
assert.equal(reloadBlocker({held:false,regionBlocked:true}),REGION_COPY);
assert.equal(reloadBlocker({held:false,regionBlocked:false}),null);
assert.equal(capLine(25000),'You can reload $250.00 more today');
const q={amount:'300000000',capLeft:'250000000',held:false,blocked:false};
assert.equal(quoteBlocker(q),'You can reload $250.00 more today.');
assert.equal(quoteBlocker({...q,amount:'250000000'}),null);
assert.equal(quoteBlocker({...q,held:true,capLeft:'0'}),PAUSED_COPY);
assert.equal(quoteBlocker({...q,amount:'5000000',blocked:true}),REGION_COPY);
const heldView=viewState({account:{},balance:{usdc:'0',cardCents:null,pendingReloads:'0',frozen:false,held:true,regionBlocked:false,capLeft:'0'},card:null,history:[],epochs:[]},now);
assert.equal(heldView.held,true);assert.equal(heldView.regionBlocked,false);assert.equal(heldView.capLeft,0);
const capNull=viewState({account:{},balance:{usdc:'0',cardCents:null,pendingReloads:'0',frozen:false,capLeft:null},card:null,history:[],epochs:[]},now);
assert.equal(capNull.capLeft,null);
const capSome=viewState({account:{},balance:{usdc:'0',cardCents:null,pendingReloads:'0',frozen:false,capLeft:'123450000'},card:null,history:[],epochs:[]},now);
assert.equal(capSome.capLeft,12345);
assert.equal(capLine(capSome.capLeft),'You can reload $123.45 more today');
assert.equal(bare.held,false);assert.equal(bare.regionBlocked,false);assert.equal(bare.capLeft,null);

// Task 12b: the reload op is signed only for the amount and total the quote showed
assert.equal(PRICE_CHANGED_COPY,'The price changed. Review the new total.');
const shown={amount:'100000000',cost:'4870000',fee:'1500000',total:'106370000',usd:'100.00',capLeft:'1000000000'};
assert.equal(priceChanged(shown,{amount:'100000000',cost:'4870000',fee:'1500000',total:'106370000'}),false);
assert.equal(priceChanged(shown,{amount:'100000000',cost:'4870000',fee:'1500000',total:'106370001'}),true); // total moved
assert.equal(priceChanged(shown,{amount:'100000001',cost:'4870000',fee:'1500000',total:'106370000'}),true); // amount moved
assert.equal(priceChanged(shown,{amount:'0100000000',cost:'4870000',fee:'1500000',total:'106370000'}),false); // same value
assert.equal(priceChanged(shown,{amount:'100000000'}),true); // no total: refuse
assert.equal(priceChanged({},{amount:'100000000',total:'106370000'}),true); // nothing was shown: refuse
// after a change the dialog shows the new price (and keeps the rest of the quote)
assert.deepEqual(requoted(shown,{amount:'100000000',cost:'5000000',fee:'1500000',total:'106500000',claims:[]}),{...shown,cost:'5000000',total:'106500000'});

console.log('Dashboard checks passed: amount input, unit rounding, API history -> activity and orders, cashback claimability, view state, filtering, CSV, payments, Zelto numbers, auto-reload limits, reload hold, region, today\'s cap, price binding.');
