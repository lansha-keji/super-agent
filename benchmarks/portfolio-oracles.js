// Independent replay models used only by the post-run verifier.
const ordered=(a,b)=>a<b?-1:a>b?1:0;
const positive=n=>Number.isSafeInteger(n) && n>0;

function statuses(events,apply,before=()=>{}) {
  const seen=new Set();
  return events.map(event=>{
    before(event);
    if(seen.has(event.id))return 'duplicate';
    seen.add(event.id);
    return apply(event)?'ok':'rejected';
  });
}

function rail({stations,seats,events}) {
  const bookings=new Map();
  const status=statuses(events,e=>{
    if(e.op==='cancel')return bookings.delete(e.ref);
    if(!['move','book'].includes(e.op) || (e.op==='move')!==bookings.has(e.ref))return false;
    if(!positive(e.qty) || !Number.isInteger(e.from) || !Number.isInteger(e.to) ||
       e.from<0 || e.to>=stations || e.from>=e.to)return false;
    const occupied=new Set();
    for(const row of bookings.values()){
      if(row.ref!==e.ref && row.from<e.to && e.from<row.to)for(const seat of row.seats)occupied.add(seat);
    }
    const vacant=Array.from({length:seats},(_,i)=>i+1).filter(i=>!occupied.has(i));
    if(vacant.length<e.qty)return false;
    bookings.set(e.ref,{ref:e.ref,from:e.from,to:e.to,seats:vacant.slice(0,e.qty)});
    return true;
  });
  const active=[...bookings.values()].sort((a,b)=>ordered(a.ref,b.ref));
  const load=Array.from({length:stations-1},(_,i)=>active.reduce((sum,b)=>sum+(b.from<=i && i<b.to?b.seats.length:0),0));
  return {status,active,load};
}

function royalty({splits,events}) {
  const sales=new Map(), reversed=new Set();
  const status=statuses(events,e=>{
    if(e.op==='reverse'){
      if(!sales.has(e.ref) || reversed.has(e.ref))return false;
      reversed.add(e.ref);return true;
    }
    if(e.op!=='sale' || sales.has(e.ref) || !Object.hasOwn(splits,e.contract) ||
        !/^[A-Z]{3}$/.test(e.currency) || typeof e.cents!=='string' || !/^\d+$/.test(e.cents))return false;
    const weights=splits[e.contract], total=weights.reduce((sum,r)=>sum+BigInt(r.weight),0n), amount=BigInt(e.cents);
    const lines=weights.map(({owner,weight})=>{
      const product=amount*BigInt(weight);
      return {owner,amount:product/total,remainder:product%total};
    }).sort((a,b)=>ordered(b.remainder,a.remainder)||ordered(a.owner,b.owner));
    const extra=amount-lines.reduce((sum,r)=>sum+r.amount,0n);
    for(let i=0;i<Number(extra);i++)lines[i].amount++;
    sales.set(e.ref,{currency:e.currency,lines});
    return true;
  });
  const values=new Map();
  for(const [ref,{currency,lines}] of sales)for(const line of lines){
    const key=JSON.stringify([currency,line.owner]);
    values.set(key,(values.get(key)??0n)+(reversed.has(ref)?0n:line.amount));
  }
  const balances=[...values].map(([key,value])=>{
    const [currency,owner]=JSON.parse(key);return {currency,owner,cents:String(value)};
  }).sort((a,b)=>ordered(a.currency,b.currency)||ordered(a.owner,b.owner));
  return {status,balances,open:[...sales.keys()].filter(ref=>!reversed.has(ref)).sort()};
}

function depot({events}) {
  const lots=new Map(), waste=new Map(), shipped=new Map();
  const add=(map,key,qty)=>map.set(key,(map.get(key)??0)+qty);
  const discard=row=>{add(waste,row.sku,row.qty);row.qty=0;};
  const status=statuses(events,e=>{
    if(e.op==='receive'){
      if(lots.has(e.lot) || !positive(e.qty) || !Number.isInteger(e.expires) || e.expires<=e.day)return false;
      lots.set(e.lot,{lot:e.lot,sku:e.sku,expires:e.expires,qty:e.qty});return true;
    }
    if(e.op==='recall'){
      const row=lots.get(e.lot);
      if(!row?.qty)return false;
      discard(row);return true;
    }
    if(e.op!=='ship'||!positive(e.qty))return false;
    const remaining=[...lots.values()].filter(row=>row.sku===e.sku && row.qty)
      .sort((a,b)=>a.expires-b.expires||ordered(a.lot,b.lot));
    if(remaining.reduce((sum,row)=>sum+row.qty,0)<e.qty)return false;
    let need=e.qty;
    for(const row of remaining){const take=Math.min(row.qty,need);row.qty-=take;need-=take;}
    add(shipped,e.sku,e.qty);return true;
  },e=>{for(const row of lots.values())if(row.qty && row.expires<=e.day)discard(row);});
  const totals=map=>[...map].sort(([a],[b])=>ordered(a,b)).map(([sku,qty])=>({sku,qty}));
  return {status,stock:[...lots.values()].filter(v=>v.qty).sort((a,b)=>ordered(a.lot,b.lot)),waste:totals(waste),shipped:totals(shipped)};
}

export function auditReference(job,{cases}) {
  const reference={rail,royalty,depot}[job.key];
  const totals={ok:0,rejected:0,duplicate:0,metric:0};
  const runs=cases.map(({name,data})=>{
    const result=reference(data);
    for(const status of result.status)totals[status]++;
    totals.metric+=job.key==='rail'?result.load.reduce((a,b)=>a+b,0):
      job.key==='royalty'?result.open.length:result.waste.reduce((a,b)=>a+b.qty,0);
    return {name,result};
  });
  return {runs,totals};
}

export function hiddenCases(job) {
  let seed=2070311;
  const rand=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return (seed>>>8)%n;};
  const pick=values=>values[rand(values.length)];
  const random=Array.from({length:48},(_,k)=>{
    const data=structuredClone(job.sample);
    data.events=[];
    for(let i=0;i<36;i++){
      const id= i && rand(7)===0 ? 'E'+rand(i) : 'E'+i;
      const ref=pick(['b','c','a','__proto__','A','toString']);
      if(job.key==='rail'){
        const from=rand(data.stations+1)-1;
        data.events.push({id,ref,op:pick(['book','move','book','cancel','other']),from,to:from+rand(5),qty:pick([0,1,1,2,3,1.5])});
      }else if(job.key==='royalty'){
        data.events.push({id,ref,op:pick(['sale','sale','sale','reverse','reverse']),contract:pick(['x','y','x','toString']),
          currency:pick(['CNY','USD','EUR','usd']),cents:pick(['0','1','9','10000000000000000000000000000001','-2','3.5',3])});
      }else{
        const day=Math.floor(i/4);
        data.events.push({id,day,op:pick(['receive','receive','ship','ship','recall']),lot:pick(['a','b','Z','d','B','__proto__']),
          sku:pick(['ice','tea','a']),qty:pick([1,2,3,4,8,-1]),expires:day+rand(6)});
      }
    }
    return {name:'hidden-'+k,data};
  });
  // Check every intermediate state of the public business sequence as well.
  // A later cancellation could otherwise hide a broken rollback or allocation.
  const prefixes=job.sample.events.map((_,i)=>({name:'prefix-'+i,data:{...job.sample,events:job.sample.events.slice(0,i+1)}}));
  return [...random,...prefixes];
}
