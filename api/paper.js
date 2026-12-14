// Virtual fills only. Alpaca requests are GETs for data and calendar only.
const E = process.env, minute = 60000, day = 86400000;
const money = n => Math.round(n*100)/100;
const ny = t => new Intl.DateTimeFormat('sv-SE',{timeZone:'America/New_York',dateStyle:'short',timeStyle:'short'}).format(t);
async function request(url,options={}) {
  const r = await fetch(url,{...options,signal:AbortSignal.timeout(5500)});
  if(!r.ok) throw Error((options.body?'Redis':'Alpaca')+' HTTP '+r.status);
  return r.json();
}
async function redis(...args){
  const r=await request(E.KV_REST_API_URL,{method:'POST',headers:{Authorization:'Bearer '+E.KV_REST_API_TOKEN,'Content-Type':'application/json'},body:JSON.stringify(args)});
  if(r.error) throw Error('Redis error');
  return r.result;
}
async function data(path,params,calendar=false){
  return request((calendar?'https://paper-api.alpaca.markets':'https://data.alpaca.markets')+path+'?'+new URLSearchParams(params),{headers:{'APCA-API-KEY-ID':E.APCA_API_KEY_ID,'APCA-API-SECRET-KEY':E.APCA_API_SECRET_KEY}});
}
const fresh=(t,start)=> Date.parse(t)>=Math.max(start,Date.now()-90000)&&Date.parse(t)<=Date.now();
const reached=(p,spot)=>p.side==='call'?spot>=p.target:spot<=p.target;
async function stock(symbol,start){
  const t=(await data('/v2/stocks/trades/latest',{symbols:symbol,feed:'iex'})).trades?.[symbol];
  return t?.p>0&&fresh(t.t,start)?t.p:null;
}
async function tick(s){
  const now=Date.now(), local=ny(now), date=local.slice(0,10), time=local.slice(-5);
  if(time<'09:30'||time>='16:00')return 'خارج الجلسة';
  if(s.calendarDate!==date){
    s.days=await data('/v2/calendar',{start:date,end:new Date(now+16*day).toISOString().slice(0,10)},true);
    s.calendarDate=date;
  }
  const [today,,third]=s.days;
  if(today?.date!==date||time<today.open||time>=today.close)return 'السوق مغلق';
  const feed=s.feed, p=s.open;
  if(p){
    if(date>p.expiry)return 'انتهى العقد دون رصد البيع؛ المحاكاة متوقفة والنتيجة معلّقة';
    const [spot,r]=await Promise.all([stock(p.symbol,p.at),data('/v1beta1/options/quotes/latest',{symbols:p.code,feed})]);
    const q=r.quotes?.[p.code];
    const due=date>=p.deadline&& (date>p.deadline||time>=p.exitTime);
    if(!q||!fresh(q.t,p.at)||!(q.bp>0&&q.bs>0&&q.ap>=q.bp))return 'لا يوجد طلب شراء حديث؛ لم يُسجل بيع';
    if(ny(Date.now()).slice(-5)>=today.close)return 'انتهت الجلسة';
    p.bid=q.bp;p.quoteAt=q.t;p.spot=spot;
    if(!due&&(!spot||!reached(p,spot)))return spot?'متابعة العقد':'بانتظار سعر السهم';
    const net=money(q.bp*100-0.65);
    s.cash=money(s.cash+net);
    s.closed.unshift({...p,exit:Date.now(),reason:due?'مهلة الجلسات':'هدف السهم T1',pnl:money(net-p.cost)});
    s.open=null;
    return 'تم البيع الافتراضي';
  }
  if(!third)return 'تقويم غير مكتمل';
  const mins=t=>Number(t.slice(0,2))*60+Number(t.slice(3,5));
  if(mins(today.close)-mins(time)<=10)return 'توقف الدخول قرب الإغلاق';
  const ledger=JSON.parse(await redis('GET','wt_signal_ledger')||'{}');
  if(!ledger.records)return 'لم يصل سجل الإشارات';
  const candidates=ledger.records.filter(x=>{
    const candle=Number(x.id?.split('|').at(-1));
    return x.strategy==='intraday'&&x.status==='TRACKING'&&['buy','sell'].includes(x.direction)
      &&/^[A-Z]{1,6}$/.test(x.symbol)&&x.t1>0&&x.trackingFrom>=now-6*minute&&x.trackingFrom<=now
      &&x.signalAt>=now-6*minute&&candle+5*minute<=now&&candle>=now-11*minute
      &&x.trackingFrom>(s.closed[0]?.exit||0)&&!s.closed.some(p=>p.id===x.id);
  }).sort((a,b)=>b.score-a.score||b.trackingFrom-a.trackingFrom);
  for(const x of candidates.slice(0,2)){
    const symbol=x.symbol,side=x.direction==='buy'?'call':'put',target=x.t1;
    const spot=await stock(symbol,x.trackingFrom);
    if(!spot||reached({side,target},spot))continue;
    const chain=await data('/v1beta1/options/snapshots/'+symbol,{feed,type:side,limit:1000,
      strike_price_gte:money(spot*(side==='call'?1.02:.75)),strike_price_lte:money(spot*(side==='call'?1.25:.98)),
      expiration_date_gte:third.date,expiration_date_lte:new Date(now+10*day).toISOString().slice(0,10)});
    const choices=[];
    for(const [code,snap] of Object.entries(chain.snapshots||{})){
      const m=code.match(/^([A-Z]+)(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/);
      if(!m||m[1]!==symbol||m[5]!==side[0].toUpperCase())continue;
      const expiry='20'+m[2]+'-'+m[3]+'-'+m[4],strike=Number(m[6])/1000,q=snap.latestQuote;
      if(expiry<third.date||expiry>new Date(now+10*day).toISOString().slice(0,10)||!q||!fresh(q.t,x.trackingFrom)
        ||!(q.ap>=q.bp&&q.bp>0&&q.as>0&&q.bs>0&&q.ap<=.40))continue;
      const distance=(side==='call'?1:-1)*(strike-spot)/spot, spread=(q.ap-q.bp)/((q.ap+q.bp)/2);
      const cost=money(q.ap*100+.65);
      if(distance<.01999999||distance>.25||spread>.12||cost>s.cash)continue;
      choices.push({code,expiry,strike,spread,distance,cost,ask:q.ap,bid:q.bp,quoteAt:q.t});
    }
    const pick=choices.sort((a,b)=>a.distance-b.distance||a.spread-b.spread)[0];
    if(!pick||Date.now()-x.trackingFrom>6*minute||ny(Date.now()).slice(-5)>=today.close)continue;
    const end=mins(third.close)-10;
    s.open={...pick,at:Date.now(),spot,entrySpot:spot,symbol,side,target,id:x.id,mode:x.mode,signalAt:x.signalAt,
      deadline:third.date,exitTime:String(Math.floor(end/60)).padStart(2,'0')+':'+String(end%60).padStart(2,'0')};
    s.cash=money(s.cash-pick.cost);
    return 'تم الشراء الافتراضي';
  }
  return candidates.length?'لا يوجد عقد مطابق بسعر حديث أو فات الهدف':'بانتظار إشارة لحظية جديدة';
}
module.exports=async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  const feed=E.PAPER_FEED==='opra'?'opra':'indicative',key='wt_auto_paper_v1_'+feed;
  const send=(n,v)=>res.status(n).json(v);
  try{
    if(!E.KV_REST_API_URL||!E.KV_REST_API_TOKEN)return send(503,{error:'KV missing'});
    if(req.method==='GET'){
      const saved=JSON.parse(await redis('GET',key)||'null');
      return send(200,saved||{message:'بانتظار أول تشغيل',feed});
    }
    if(req.method!=='POST'||!E.PAPER_SECRET||req.headers.authorization!=='Bearer '+E.PAPER_SECRET)return send(401,{error:'Unauthorized'});
    if(!E.APCA_API_KEY_ID||!E.APCA_API_SECRET_KEY)return send(503,{error:'Alpaca paper credentials missing'});
    const token=require('node:crypto').randomUUID(), lock=key+':lock';
    if(!await redis('SET',lock,token,'NX','EX',50))return send(409,{error:'Busy'});
    const capital=Number(E.PAPER_CAPITAL||250);
    if(!(capital>=200&&capital<=300))return send(400,{error:'capital 200-300'});
    const s=JSON.parse(await redis('GET',key)||'null')||{capital,cash:capital,closed:[],feed};
    let status=200;
    try{s.message=await tick(s)}catch(err){
      status=502;s.message=/^(Redis|Alpaca) HTTP \d+$/.test(err.message)?err.message:'تعذر جلب البيانات';
    }
    s.updated=Date.now();
    const ok=await redis('EVAL',"if redis.call('get',KEYS[1]) == ARGV[1] then redis.call('set',KEYS[2],ARGV[2]);redis.call('del',KEYS[1]);return 1 end return 0",2,lock,key,token,JSON.stringify(s));
    if(!ok)return send(409,{error:'Lock expired'});
    return send(status,{message:s.message});
  }catch{return send(503,{error:'Storage unavailable'})}
};
