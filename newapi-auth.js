'use strict';
const XT_API='https://direct.jaykou.com/v1';   // v3.7.105 锁死：客户版只能走此中转（直连域名，绕开 Cloudflare 100s 超时），其他地址一律忽略
const XT_DS='https://api.deepseek.com';
const XT_DS_MODEL='deepseek-flash';
const XT_IMAGE='image-2.5-1K';   // v3.7.123 换默认：2026-12-02 凌晨实测 edits 端点 image-2.5-1K 127s（b64 本体）最快、gpt-image-url 152s、GPT-Image2-1K-URL 200s 超时已挂；原默认 GPT-Image2-1K-URL 保留在兜底链
const XT_URL_IMAGE='gpt-image-url';   // v3.7.136 异步模式专用：结果落盘 pool.jaykou.com 图链(~115KB)而非 1.5MB b64——2026-12-02 晚实测 25s/张与 b64 同速，客户管道流量降约 6 倍（200张 330MB→53MB）
const XT_TITLE='GPT-Astra-0.07';   // v3.7.105 锁死：思考/识图/改标题默认走 New API，¥0.007/次最省；GPT-6.2-ASTRA 保留备选
const xtKeyError={401:'New API 令牌无效，请重新绑定。',402:'New API 额度不足。',403:'New API 拒绝请求，请检查令牌权限或账户额度。',429:'New API 当前限流，请稍后重试。',
 // v3.7.125 生图 400 已不再自动重试（防重复扣费）：号池憋包几分钟回 400 时原请求往往已出图已扣费
 400:'生图请求被上游拒绝（HTTP 400）。注意：上游拥堵憋包后回的 400，原图可能已生成并扣费——请到 New API 使用日志核实后再点「🩹 补图」，不要连续重跑重复扣费。',
 // v3.7.96 Cloudflare 5xx 明确化：不自动重试（重试可能重复扣费），只讲清「图可能已生成并扣费」+ 让用户点补图
 520:'网关收到无效响应，请稍后点「🩹 补图」重试这一张。',521:'源站拒绝网关连接，请稍后点「🩹 补图」重试这一张。',522:'网关连接源站超时，请稍后点「🩹 补图」重试这一张。',523:'网关找不到源站，请稍后点「🩹 补图」重试这一张。',
 524:'网关等待生图超时：图可能已生成并扣费。请到 New API 使用日志核实，不要重复点生图，直接点「🩹 补图」补这一张即可。',
 525:'网关与源站 SSL 握手失败，请稍后点「🩹 补图」重试这一张。',526:'网关 SSL 证书校验失败，请稍后点「🩹 补图」重试这一张。',
 // v3.7.101 常见 5xx 明确化：实测 Jaykou 网关 502(Server disconnected)/503(model_not_found) 高发，旧文案只有一个 HTTP 码，客户看不懂
 500:'网关内部错误。请到 New API 日志核实是否扣费后再重试，勿连续重跑。',
 502:'网关转发失败（上游断开或拥堵，实测此通道 502 高发）。生图可能未完成：先到 New API 日志核实是否扣费，再决定重试或点「🩹 补图」，不要连续重跑重复扣费。',
 503:'该模型当前无可用通道（多半已下架或通道掉线）。请到设置页点「读取模型」，换用推荐模型 image-2.5-1K 后保存，不要用旧模型反复重试。',
 504:'网关等待上游超时：图可能已生成并扣费。请到 New API 日志核实后点「🩹 补图」补这一张，不要重复生图。'};
function xtOwnerSettings(sender, runtime){
 return sender.id===runtime.id&&sender.url===runtime.getURL('newapi-settings.html');
}
function xtLocalStore(){
 // The keys live at the extension origin, not in ERP-origin storage or a content script.
 let opened;
 return async (mode,value)=>{
  if(!opened)opened=new Promise((resolve,reject)=>{
   const q=indexedDB.open('xitumao-newapi-connection',1);
   q.onupgradeneeded=()=>q.result.createObjectStore('settings');
   q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);
  }).catch(e=>{opened=null;throw e;});
  const db=await opened;
  return new Promise((resolve,reject)=>{
   const tx=db.transaction('settings',mode==='get'?'readonly':'readwrite'),os=tx.objectStore('settings');
   const req=mode==='get'?os.get('connection'):mode==='clear'?os.delete('connection'):os.put(value,'connection');
   tx.oncomplete=()=>resolve(req.result);
   tx.onerror=tx.onabort=()=>reject(tx.error);
  });
 };
}
function xtNewApi(store=xtLocalStore(),request=(...args)=>fetch(...args)){
 const sharedText=id=>!/(?:image|flux|imagen|dall.e|video|veo|sora|suno|audio|whisper|tts|embedding|rerank|moderation|seedance|banana|^sd-|^wan-)/i.test(id);
 // v3.7.103 锁死：客户版只能走指定中转 XT_API，忽略任何自定义地址（防止填错/乱填导致失败）
 function normBase(u){
  return XT_API;
 }
 const gateName=base=>base===XT_DS?'DeepSeek':(base===XT_API?'Jaykou':'生图网关');
 // ===== v3.7.30 站点池：平滑加权轮询 + 故障切换 + 冷却 =====
 const xtPoolCd={},xtPoolStat={},xtPoolCur={};
 // v3.7.55 拆成「全部站点」与「启用站点」两层：面板要显示关掉的站，否则用户再也打不开，再保存就永久丢失
 function xtPoolNorm(s){
  return {name:String(s.name||new URL(s.base).host),base:s.base,key:s.key,model:s.model||XT_IMAGE,
   weight:Math.max(1,Number(s.weight)||1),on:s.on!==false,cost:Number(s.cost)||0,spoofOrigin:s.spoofOrigin||'',note:s.note||'',hide:!!s.hide,
   req:(s.req||s.format||'').startsWith('json')?'json':'form',outFmt:s.outFmt||'',outComp:Number(s.outComp)||70,conc:Number(s.conc)||0};
 }
 function xtPoolAll(conn){
  // v3.7.95 修复：原来 poolOn===false（总开关关闭）时这里直接返回空数组，设置页拿到的列表也变空，
  // 用户再点一次「保存站点池」就把整张表清空了（与 v3.7.55「显示全部站点防止保存丢失」的意图冲突）。
  // 这里只负责列出站点，是否参与生成交给 xtPoolList 判断。
  const preset=(typeof XT_POOL_PRESET!=='undefined'&&Array.isArray(XT_POOL_PRESET))?XT_POOL_PRESET:[];
  const list=(Array.isArray(conn?.pool)&&conn.pool.length)?conn.pool:preset;
  return list.filter(s=>s&&typeof s.base==='string'&&typeof s.key==='string').map(xtPoolNorm);
 }
 function xtPoolList(conn){
  if(conn&&conn.poolOn===false)return [];
  return xtPoolAll(conn).filter(s=>s.on!==false);
 }
 function xtPoolPick(list){
  // 平滑加权轮询：权重状态必须按站点名持久化（每次 xtPoolList 都是新对象）
  const now=Date.now(),alive=list.filter(s=>(xtPoolCd[s.name]||0)<=now),use=alive.length?alive:list;
  let total=0,pick=null,pickCur=-Infinity;
  for(const s of use){
   const c=(xtPoolCur[s.name]||0)+s.weight;
   xtPoolCur[s.name]=c;total+=s.weight;
   if(c>pickCur){pickCur=c;pick=s;}
  }
  xtPoolCur[pick.name]=pickCur-total;
  return pick;
 }
 function xtPoolOrder(list){
  const first=xtPoolPick(list);
  return [first].concat(list.filter(s=>s!==first).sort((a,b)=>b.weight-a.weight));
 }
function xtHttpErr(msg,status){const e=Error(msg);e.status=status;return e;}
function xtPoolFailover(e){
 // v3.7.94 修复：401/402/403/429 等被 ask() 转成中文文案（不含「HTTP 4xx」），原正则匹配不到 → 权重模式不切站直接整单失败
 const st=e&&e.status;
 if(typeof st==='number'&&(st===401||st===402||st===403||st===404||st===408||st===429||st>=500))return true;
 return /HTTP (?:401|402|403|404|408|429|5\d\d)|failed to fetch|networkerror|timeout|超时|无法连接|ERR_/i.test(String(e&&e.message||e));
}
 // v3.7.85 网络层失败识别：fetch 直接抛 TypeError（DNS/连不上/被墙），报错文案是「无法连接/Failed to fetch/ERR_」
 const xtNetRe=/failed to fetch|networkerror|无法连接|ERR_|timeout|超时|network/i;
 function xtAllNetDown(errs,poolLen){
  return poolLen>0&&errs.length>0&&errs.every(x=>xtNetRe.test(x));
 }
 function xtPoolHdr(st){ return st&&st.spoofOrigin?{Origin:st.spoofOrigin,Referer:st.spoofOrigin+'/'}:undefined; }
 async function errBody(res){   // v3.7.27 带上网关错误响应体，排障一目了然
  try{const t=await res.text();return (t&&t.length<400)?('｜响应：'+t.slice(0,250)):'';}catch{ return ''; }
 }
 async function ask(base,path,key,body,hdr,signal,noRetry){
  const res=await askOnce(base,path,key,body,hdr,signal);
  // v3.7.125 生图防重复扣费（2026-12-02 凌晨账单实锤）：客户 17 链接(170张)被打出 690 个请求(536成功计费+154失败)，
  // 690/170≈4.06 = 1原始+3重试，正好撞满旧上限。根因：号池憋包 5m49s 后回 400（原请求在上游已出图已扣费），
  // 插件却把 400 列进重试名单又发 3 次 → 重试的也成功也扣费，同一张图扣 2~4 次。
  // 修复：生图 /images/edits ①400 不再重试（真参数错重试也没用；憋包 400 重试必重复扣费）②重试上限 3→1。
  const RETRYABLE=path==='/images/edits'?[408,429,500,502,503,504]:[400,408,429,500,502,503,504];
  const MAXTRY=path==='/images/edits'?1:3;
  // v3.7.98：测试生图传 noRetry=true——失败就立刻报错，不默默等 3+6+9s 再重试一轮（测试最怕"卡几分钟"）
  // v3.7.106：改标题 /chat/completions 也自动重试——上游并发被生图占满时 chat 常排队超时，
  // 原来只有生图重试、chat 一超时就静默丢标题（客户实测「标题没洗/英文标题没填」的根因之一）
  if(!noRetry&&!res.ok&&(path==='/images/edits'||path==='/chat/completions')&&RETRYABLE.includes(res.status)){
   let last=res,tries=0;
   for(let i=0;i<MAXTRY;i++){
    if(signal&&signal.aborted)throw Error('已取消');
    await new Promise(r=>setTimeout(r,5000+i*5000));
    const retry=await askOnce(base,path,key,body,hdr,signal);
    if(retry.ok)return retry.json();
    last=retry;tries=i+1;
    if(!RETRYABLE.includes(retry.status))break;
   }
   throw xtHttpErr(gateName(base)+'：'+(xtKeyError[last.status]||('请求失败（HTTP '+last.status+'，已自动重试 '+tries+' 次）。'))+(await errBody(last)),last.status);
  }
  if(!res.ok)throw xtHttpErr(gateName(base)+'：'+(xtKeyError[res.status]||('请求失败（HTTP '+res.status+'）。'))+(await errBody(res)),res.status);
  return res.json();
 }
 async function askOnce(base,path,key,body,hdr,signal){
  if(base!==XT_API&&base!==XT_DS&&!(typeof base==='string'&&base.startsWith('https://')))throw Error('不支持的 API 域名。');
  if(typeof key!=='string'||!/^sk-[A-Za-z0-9_-]{10,252}$/.test(key))throw Error('请填写 '+gateName(base)+' 自己签发的 sk- 模型密钥。');
  const headers=Object.assign({},hdr||{},{Authorization:'Bearer '+key});
  let method='GET';
  if(body!=null){
   method='POST';
   if(!(body instanceof FormData)){headers['Content-Type']='application/json';body=JSON.stringify(body);}
  }
  return await request(base+path,{method,body,headers,credentials:'omit',redirect:'error',signal:xtSignal(path==='/images/edits'?180000:path==='/chat/completions'?120000:method==='GET'?10000:45000,signal)});   // v3.7.129 生图超时 260s→180s：单 key 2 路时正常 20~60s 出图，180s 还没回基本是排队/憋死，早点释放槽位
 }
 // v3.7.32 SW 保活：有生图在飞时每 20s 心跳一次，防止 MV3 service worker 空闲被杀
 // （被杀的典型症状：页面报 “message channel closed before a response was received”）
 let xtKaTimer=null,xtKaN=0;
 function xtKeepAlive(on){
  xtKaN+=on?1:-1;
  if(xtKaN>0&&!xtKaTimer){try{xtKaTimer=setInterval(function(){try{chrome.runtime.getPlatformInfo(function(){});}catch(e){}},20000);}catch(e){xtKaTimer=null;}}
  if(xtKaN<=0&&xtKaTimer){clearInterval(xtKaTimer);xtKaTimer=null;}
 }
 // 超时 + 竞速取消 合并成一个 signal
 function xtSignal(ms,extra){
  const t=AbortSignal.timeout(ms);
  if(!extra)return t;
  if(typeof AbortSignal.any==='function')return AbortSignal.any([t,extra]);
  const c=new AbortController(),kill=()=>{try{c.abort();}catch(e){}};
  t.addEventListener('abort',kill);extra.addEventListener('abort',kill);
  if(extra.aborted)kill();
  return c.signal;
 }
 async function modelIds(base,key){
  const data=(await ask(base,'/models',key))?.data;
  if(!Array.isArray(data))throw Error('接口未返回模型列表。');
  return [...new Set(data.map(x=>x?.id).filter(x=>typeof x==='string'&&x.length<=128))];
 }
 async function imageModels(key,base,image){
  base=base||XT_API;image=image||XT_IMAGE;
  const ids=await modelIds(base,key);
  if(!ids.includes(image))throw Error(gateName(base)+' 未开放生图模型 '+image+'，请检查令牌分组或改用可用模型。');
  return ids;
 }
function config(c){
 // v3.7.103 锁死：默认走 New API（jaykou），思考/识图模型默认 XT_TITLE，base 恒为 XT_API
 const source=c?.source==='deepseek'?'deepseek':'jaykou';
 return {source,dsConfigured:!!c?.dsKey,imageConfigured:!!c?.key,connected:!!(c?.key&&c?.title&&(source!=='deepseek'||c?.dsKey)),
   title:c?.title||(source==='deepseek'?XT_DS_MODEL:XT_TITLE),image:c?.image||XT_IMAGE,base:XT_API,
   asyncMode:c?.asyncMode!==false};   // v3.7.138 异步模式（服务器代跑）默认开启：没动过开关（undefined）视为开，仅显式关闭才为 false
}
function readKeys(c,input,source,dsInput,title,base,image){
 const useDs=source==='deepseek';
 // v3.7.94 修复两处：①原实现返回全新对象，connect() 里 store('set',c) 是整条覆盖写入（IndexedDB put），
 // 会把 pool/poolOn/poolMode 等已保存字段一起抹掉 → 站点池被清空。改用 {...c,...} 继承旧配置。
 // ②v3.7.103：base 恒锁死为 XT_API（normBase 已忽略自定义地址），思考模型默认 XT_TITLE。
 return Object.assign({},c,{key:input||c?.key,source:useDs?'deepseek':'jaykou',
  dsKey:useDs?(dsInput||c?.dsKey):c?.dsKey,
  title:useDs?(title||c?.title||XT_DS_MODEL):(title||c?.title||XT_TITLE),
  base:XT_API,image:image||c?.image||XT_IMAGE});
}
 async function titleCall(c,messages,testing=false){
  const ds=c.source==='deepseek';
  if(!c.title)throw Error('请先选择一个改标题模型。');
  const body={model:c.title,messages,stream:false};
  if(ds)body.thinking={type:'disabled'};
  if(testing)body.max_tokens=32;
  const r=await ask(ds?XT_DS:c.base||XT_API,'/chat/completions',ds?c.dsKey:c.key,body);
  // v3.7.106 实测：GPT-Astra 系列输出正文可能带 <escape> 前缀（网关层包裹），不剥掉会污染标题与匹配
  const title=String(r?.choices?.[0]?.message?.content||'').replace(/<\/?escape>/gi,'').trim();
  if(!title)throw Error('标题模型没有返回正文。');
  return title;
 }
async function genAt(st,input,prompt,signal,noRetry,reqId,refUrl){
 xtKeepAlive(true);
 try{ return await genAt2(st,input,prompt,signal,noRetry,reqId,refUrl); }
 finally{ xtKeepAlive(false); }
}
 // v3.7.54 JSON 请求格式：sub2api/nbility/codekey 等网关只收 JSON body（images 对象数组），multipart 会 400
 async function blobB64(blob){
  const buf=new Uint8Array(await blob.arrayBuffer());
  let bin='';
  for(let i=0;i<buf.length;i+=32768)bin+=String.fromCharCode(...buf.subarray(i,i+32768));
  return btoa(bin);
 }
 // v3.7.121 死模型兜底链：上游频繁下架/砍通道（GPT-Image2-1K 整个消失、pool 在 edits 端点挂死），
 // 配置的模型一死就整单报废。改为：报「No available channel / model_not_found / not available for this group」
 // 这类「模型不存在」级错误时，按链自动换下一个模型重试（这类错误不会扣费，重试无损失）。
 const XT_IMG_FB=['image-2.5-1K','gpt-image-url','GPT-Image2-1K-URL'];   // v3.7.126 摘掉 gpt-image-2-5-pool：它在 /images/edits 端点挂死 240s+ 不回包，作兑底只会让客户每张白等 7 分钟；留它只活在文生图端点而插件不走
const xtModelDeadRe=/No available channel|not available for this group|model_not_found|模型不存在|"not found"/i;
 // v3.7.133 异步模式（服务器代跑）：提交拿 task_id，客户端只轮询，不在本地握长连接。
 // 上游 gate.py 2026-11-24 已上线 POST /v1/async/images/edits + GET /v1/async/tasks/{id}，
 // 异步任务复用同一套闸门（全局/单key），只是「等待」发生在服务端。
 // 解决的真实痛点：同步模式下客户端要握 30~190s 长连接，断线/VPN抖动/浏览器休眠/SW被杀
 // 都会让已生成的图作废（钱已扣、图拿不回）。异步模式下结果存在服务端，凭 task_id 取。
 // 端点不存在（客户自建网关/老版本）时自动降级同步，不影响出图。
 var xtAsyncOn=false,xtAsyncOff={};   // xtAsyncOn 由配置决定；xtAsyncOff 记住哪些 base 不支持异步，避免每张白试
 async function xtAsyncGen(base,key,body,hdr,signal){
  var auth={Authorization:'Bearer '+key};
  var res=await request(base+'/async/images/edits',{method:'POST',
   headers:Object.assign({},hdr||{},auth,{'Content-Type':'application/json'}),
   body:JSON.stringify(body),credentials:'omit',redirect:'error',signal:xtSignal(60000,signal)});
  if(res.status===404||res.status===405||res.status===501){
   // 网关没有异步端点（客户自建网关/老版本）→ 静默降级同步，不影响出图
   xtAsyncOff[base]=1;var e0=Error('async-unsupported');e0.xtNoAsync=1;throw e0;
  }
  if(!res.ok)throw xtHttpErr(gateName(base)+'：'+(xtKeyError[res.status]||('异步提交失败（HTTP '+res.status+'）。'))+(await errBody(res)),res.status);
  var sj=await res.json().catch(function(){return null;});
  var tid=sj&&(sj.task_id||sj.taskId);
  if(!tid){xtAsyncOff[base]=1;var e1=Error('async-unsupported');e1.xtNoAsync=1;throw e1;}
  var end=Date.now()+600000,iv=1200;   // 最长等 10 分钟（上游队列超时 150s + 生图 180s，留足余量）
  while(Date.now()<end){
   if(signal&&signal.aborted)throw Error('已取消');
   await new Promise(function(r){setTimeout(r,iv);});
   iv=Math.min(5000,Math.round(iv*1.3));   // 1.2s→1.6→2→2.6→3.4→4.4→5s 封顶，省流量也够及时
   var pr=await request(base+'/async/tasks/'+encodeURIComponent(tid),{method:'GET',
    headers:auth,credentials:'omit',redirect:'error',signal:xtSignal(20000,signal)});
   if(pr.status===404)throw Error('异步任务已失效（网关重启或超过结果保留时间）。已生成的图不受影响，点「🩹 补图」重试即可。');
   if(!pr.ok)continue;   // 轮询偶发 5xx 不判死，继续等
   var p=await pr.json().catch(function(){return null;});
   if(!p)continue;
   var stt=String(p.status||p.state||'').toLowerCase();
   if(stt==='done'||stt==='success'||stt==='succeeded'){
    var rs=p.result||p.response||{};
    // 上游结构实测：{result:{http_status:200, body_size, body_json:{created,data:[{b64_json|url}]}}}
    // body_json 是主路径；body 兼容其它实现；都没有就用结果本体
    var inner=(rs.body_json!==undefined&&rs.body_json!==null)?rs.body_json
      :((rs.body!==undefined&&rs.body!==null)?rs.body:rs);
    if(typeof inner==='string'){try{inner=JSON.parse(inner);}catch(e2){}}
    var code=Number(rs.http_status||rs.status||rs.status_code||0);
    if(code&&code>=400)throw xtHttpErr(gateName(base)+'：上游生图失败（HTTP '+code+'）',code);
    if(inner&&typeof inner==='object')return inner;
    throw Error('异步任务已完成但没有图片数据。已生成的图不受影响，可点「🩹 补图」。');
   }
   if(stt==='failed'||stt==='error'){
    var er=(p.error||(p.result&&p.result.error))||{};
    var emsg=typeof er==='string'?er:(er.message||er.type||'');
    throw Error('上游生图失败：'+String(emsg||'未知原因').slice(0,160));
   }
  }
  throw Error('异步任务等待超时（10 分钟）。已生成的图不受影响，可点「🩹 补图」。');
 }
async function genAt2(st,input,prompt,signal,noRetry,reqId,refUrl){
  const t0=Date.now();   // v3.7.98 分段计时：拆出生图/图链下载耗时，定位「测试要 75 秒」
  const base=st.base||XT_API,image=st.model||XT_IMAGE,key=st.key;
  if(!(input instanceof Blob)||!input.size||input.size>20*1024*1024)throw Error('参考图为空或超过大小上限。');
 // v3.7.130 幂等键（上游 gate.py 2026-12-02 上线）：同一张图的全部重试/换模型/补图复用同一个 X-Request-ID，
 // 网关见重复 ID 直接返回首次结果、不进队列、不重复计费（TTL 600s）——「超时重发双倍扣费」的根治方案。
 const hdr=Object.assign({},xtPoolHdr(st)||{},(reqId?{'X-Request-ID':String(reqId).slice(0,64)}:{}));
  const mime='image/'+(input.type==='image/jpeg'?'jpeg':'png');
  const fb=[image,...XT_IMG_FB.filter(m=>m!==image)];
  let r;
  // v3.7.133 统一出口：异步模式优先（服务器代跑），不支持则回落同步
  const postEdit=async function(mdl,mk){
   if(xtAsyncOn&&!xtAsyncOff[base]){
    try{
     // v3.7.137 URL 透传：参考图有公网图链时直接给网关代拉，客户端跳过 b64 编码+上传（上行归零）。
     // 网关拉不动（防盗链/404）会报 400 → 走下面的静默回落同步 multipart，最坏=现状不会更差。
     const imgArg=/^https?:\/\/[\w.-]+/i.test(refUrl||'')?refUrl:('data:'+mime+';base64,'+await blobB64(input));
     // v3.7.136 走网关 json-bridge：data URL 由网关转 multipart 转发上游；模型固定 XT_URL_IMAGE，
     // 结果是 poolfiles 图链（客户只下载 ~115KB 小图），不再回传 1.5MB b64。
     return await xtAsyncGen(base,key,{model:XT_URL_IMAGE,prompt:String(prompt||'').slice(0,18000),
      image:imgArg,n:1,size:'1024x1024'},hdr,signal);
    }catch(eA){
     // 端点不支持(404/405/501) 或 提交体被拒(400，含 URL 型模型无通道) → 静默回落同步，
     // 由同步路径把真实错误报给客户；只对网络/超时/5xx 才往上抛。
     if(!((eA&&eA.xtNoAsync)||(eA&&eA.status===400)))throw eA;
    }
   }
   return await ask(base,'/images/edits',key,mk(),hdr,signal,noRetry);
  };
  for(let mi=0;mi<fb.length;mi++){
   const m=fb[mi];
   try{
    if(st.req==='json'){
     const b64=await blobB64(input);
     const body={model:m,prompt:String(prompt||'').slice(0,18000),images:[{image_url:'data:'+mime+';base64,'+b64}],n:1,size:'1024x1024'};
     // v3.7.77 收敛请求参数（用户拍板）：上游只负责按 size 出 1K 图，格式/压缩一律回传后本地 xtRecompress 做——
     // 少一个参数少一个报错点，上游报错就是整单卡点
     r=await postEdit(m,function(){return body;});
    } else {
     const form=new FormData();
     form.set('model',m);form.set('image',input,'reference.'+(input.type==='image/jpeg'?'jpg':'png'));
     form.set('prompt',String(prompt||'').slice(0,18000));form.set('size','1024x1024');form.set('n','1');
     // v3.7.78 请求瘦到最简：只有 model/image/prompt/size/n 五个字段，上游只负责出 1K 图。
     // b64 或图链都接（两条解析路径都在），返回什么用什么，不再向上游要任何格式/压缩参数——
     // 参数越多报错点越多，之前"一直报错"的大头就是这些可有可无的参数撞上各家网关的兼容性差异
     r=await postEdit(m,function(){return form;});
    }
    if(mi>0){
     // v3.7.121 兜底换模型成功：主连接（无站名）自动把新模型写回配置，下次不再撞死模型
     try{ if(!st.name){const c=await store('get'); if(c&&c.image!==m){c.image=m;await store('set',c);}} }catch{}
     r.__fbFrom=image; r.__fbTo=m;   // 日志可见「模型 X 已下架，自动换 Y 出图」
    }
    break;
   }catch(e){
    if(mi<fb.length-1&&xtModelDeadRe.test(String(e&&e.message||e))){
     console.warn('[洗图猫] 模型 '+m+' 无可用通道，自动换下一个：'+fb[mi+1]);
     continue;
    }
    throw e;
   }
  }
  const genMs=Date.now()-t0;   // 生图接口耗时
  const row=r?.data?.[0], b64=row?.b64_json;
  if(typeof b64==='string'&&b64.length&&b64.length<=28*1024*1024)
   return {dataUrl:'data:image/'+(b64.startsWith('/9j/')?'jpeg':'png')+';base64,'+b64,_genMs:genMs,_dlMs:0};
  if(typeof row?.url==='string'){
   let url;try{url=new URL(row.url,base+'/');}catch{throw Error('网关返回了无效图链。');}
   // v3.7.42 放宽：站点常用外站图床（如 jaykou 只回图链、不支持 b64），安全下载转 Base64——禁内网地址、免凭证、限大小
   if(!/^https?:$/i.test(url.protocol))throw Error('网关返回了无效图链。');
   if(/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.|\[::1\]|172\.(1[6-9]|2\d|3[01])\.)/i.test(url.hostname))throw Error('接口返回了内网图链，未访问。');
   // v3.7.95 修复「生图成功扣费但回传失败」：jaykou 图链几乎都会 302 跳到 OSS/CDN，
   // 原来 redirect:'error' 一遇跳转就让 fetch 抛 TypeError('Failed to fetch')，被 background 的
   // xtError 兜底成「无法连接站点（网络层失败）」——图其实已生成、钱也已扣，纯属下载环节误报，
   // 客户会误以为断网反复重跑、越跑越扣钱。改为 follow 跟随跳转，并把下载失败单独报清楚。
   let asset=null,dlErr='';
   try{ asset=await request(url.href,{method:'GET',credentials:'omit',redirect:'follow',signal:AbortSignal.timeout(60000)}); }
   catch(eD){ dlErr=String(eD&&eD.message||eD); }
   if(!asset)throw Error('图已生成并扣费，但下载图链失败（'+url.hostname+'：'+dlErr.slice(0,100)+'）。请勿重复生图，稍后点「🩹 补图」或把此错误发给管理员。');
   const mime=(asset.headers.get('content-type')||'').split(';')[0].trim();
   if(!asset.ok||!/^image\/(?:jpeg|png|webp)$/.test(mime)||!asset.body)
    throw Error('图已生成但图链返回的不是图片（'+url.hostname+'，HTTP '+asset.status+'，类型 '+mime.slice(0,40)+'）。勿重复生图，可稍后补图。');
   const reader=asset.body.getReader(),parts=[];let n=0;
   try{
    while(true){const v=await reader.read();if(v.done)break;n+=v.value.length;
     if(n>20*1024*1024)throw Error('接口返回图片过大。');parts.push(v.value);}
   }finally{await reader.cancel().catch(()=>{});}
   let binary=''; for(const part of parts)for(let i=0;i<part.byteLength;i+=32768)binary+=String.fromCharCode(...part.subarray(i,i+32768));
   return {dataUrl:'data:'+mime+';base64,'+btoa(binary),srcUrl:url.href,_genMs:genMs,_dlMs:Date.now()-t0-genMs};
  }
  if(r?.task_id||r?.taskId||row?.task_id||row?.taskId||/queued|processing|running|pending/i.test(String(r?.status||'')))
   throw Error('网关返回了异步任务，尚没有图片。请先查生成记录和扣费，不要重复点测试。');
  throw Error('网关返回成功响应，但没有图片数据或图链。未提交妙手。');
 }
 async function generate(key,input,prompt,base,image,noRetry,reqId,refUrl){
  try{const c=await store('get');xtAsyncOn=!!(c&&c.asyncMode!==false);}catch(e){}   // v3.7.138 默认开：测试同样走客户的真实模式
  return genAt({name:'',key,base:base||XT_API,model:image||XT_IMAGE},input,prompt,undefined,noRetry,reqId,refUrl);
 }
 async function poolRace(input,prompt,reqId,refUrl){
  const c=await store('get'),pool=xtPoolList(c);
  if(!pool.length)return poolGenerate(input,prompt,reqId,refUrl);
  const ctrl=new AbortController(),t0=Date.now();
  const runs=pool.map(st=>genAt(st,input,prompt,ctrl.signal,false,reqId,refUrl).then(r=>{
   ctrl.abort();   // 先到先用，取消其余在飞请求
   xtPoolStat[st.name]={ok:(xtPoolStat[st.name]?.ok||0)+1,fail:xtPoolStat[st.name]?.fail||0,ms:Date.now()-t0,at:Date.now(),bytes:Math.round((r.dataUrl||'').length*0.75),win:true};
   return Object.assign({},r,{station:st.name,race:true,ms:Date.now()-t0});   // v3.7.68 ms 传回页面，日志可显示每张图在哪个站耗时多少
  }).catch(e=>{
   if(!ctrl.signal.aborted)
    xtPoolStat[st.name]={ok:xtPoolStat[st.name]?.ok||0,fail:(xtPoolStat[st.name]?.fail||0)+1,ms:Date.now()-t0,at:Date.now(),err:String(e&&e.message||e).slice(0,120)};
   throw e;
  }));
  try{ return await Promise.any(runs); }
  catch(agg){
   const errs=(agg&&agg.errors||[]).map(e=>String(e&&e.message||e)).filter(x=>x&&!/已取消|abort/i.test(x));
   pool.forEach(s=>{xtPoolCd[s.name]=Date.now()+30000;});
   // v3.7.85 全站网络层失败时给出可自救的明确诊断，不再笼统报「无法连接」
   if(xtAllNetDown(errs,pool.length))throw Error('站点池 '+pool.length+' 个站全部网络不通（'+String(errs[0]).slice(0,60)+'）。九成是 VPN/加速器把请求拦了：到「接口设置 → ③ VPN 分流保护」一键开启即可继续用（开着 VPN 不受影响）；或彻底关闭 VPN/代理软件后点「🩹 补图」重试。仍不行就到「接口设置→站点池→📡 一键读取全部模型」体检，把结果发给管理员。');
   throw Error(errs[0]||'所有站点都失败了，稍后重试。');
  }
 }
 async function poolGenerate(input,prompt,reqId,refUrl){
  const c=await store('get'),pool=xtPoolList(c);
  if(!pool.length){
   if(!c?.key)throw Error('请先配置生图令牌。');
   return generate(c.key,input,prompt,c.base||XT_API,c.image||XT_IMAGE,false,reqId,refUrl);
  }
  let last=null,netN=0;
  for(const st of xtPoolOrder(pool)){
   const t0=Date.now();
   try{
    const r=await genAt(st,input,prompt,undefined,false,reqId,refUrl);
    xtPoolStat[st.name]={ok:(xtPoolStat[st.name]?.ok||0)+1,fail:xtPoolStat[st.name]?.fail||0,ms:Date.now()-t0,at:Date.now(),bytes:Math.round((r.dataUrl||'').length*0.75)};
    return Object.assign({},r,{station:st.name,ms:Date.now()-t0});   // v3.7.68
   }catch(e){
    last=e;
    if(xtNetRe.test(String(e&&e.message||e)))netN++;   // v3.7.85
    xtPoolCd[st.name]=Date.now()+45000;
    xtPoolStat[st.name]={ok:xtPoolStat[st.name]?.ok||0,fail:(xtPoolStat[st.name]?.fail||0)+1,ms:Date.now()-t0,at:Date.now(),err:String(e&&e.message||e).slice(0,140)};
    if(!xtPoolFailover(e))break;   // 内容/审核类错误不换站，避免重复扣费
   }
  }
  // v3.7.85 全站都栽在网络层（非 HTTP 业务码）：明确告知是这台电脑到站点池不通，并给体检入口
  if(netN===pool.length)throw Error('站点池 '+pool.length+' 个站全部网络不通（'+String(last&&last.message||'').slice(0,60)+'）。九成是 VPN/加速器把请求拦了：到「接口设置 → ③ VPN 分流保护」一键开启即可继续用（开着 VPN 不受影响）；或彻底关闭 VPN/代理软件后点「🩹 补图」重试。仍不行就到「接口设置→站点池→📡 一键读取全部模型」体检，把结果发给管理员。');
  throw last||Error('站点池没有可用站点。');
 }
 function xtPoolPublic(conn){
  const now=Date.now();
  return xtPoolAll(conn).map(s=>({name:s.name,base:s.base,model:s.model,weight:s.weight,on:s.on!==false,cost:s.cost||0,note:s.note||'',hide:!!s.hide,
   spoofOrigin:s.spoofOrigin||'',   // v3.7.95：后台据此重建 Origin/Referer 伪装规则（客户版预设为空，必须从已保存池读）
   req:s.req,outFmt:s.outFmt,outComp:s.outComp,conc:s.conc,
   cooling:Math.max(0,Math.round(((xtPoolCd[s.name]||0)-now)/1000)),stat:xtPoolStat[s.name]||null}));
 }
 return {
  async status(){const c=await store('get'),s=config(c),pool=xtPoolPublic(c);s.pool=pool;s.poolMode=(c&&c.poolMode==='race')?'race':'weighted';   // v3.7.97 默认权重分流
   if(pool.length){s.imageConfigured=true;s.connected=s.connected||pool.length>0;}
   return s;},
  async list(input){
   const c=await store('get'), key=input||c?.key;
   return {models:(await imageModels(key,c?.base,c?.image)).filter(sharedText),image:c?.image||XT_IMAGE};
  },
  // v3.7.53 先读取模型再选择：不校验目标模型是否存在，原样返回网关可用模型清单
  async modelList(base,keyIn){
   const c=await store('get');
   const b=normBase(base||c?.base||XT_API);
   const k=keyIn||c?.key;
   if(!k)throw Error('请先填写 sk- 模型令牌，再读取模型。');
   const ids=await modelIds(b,k);
   const isImg=id=>/gpt-image|dall|image|imagen|flux|banana|seedream|seedance|kolors|qwen-image|^sd[-_.]|midjourney|mj[-_]/i.test(id);
   const img=ids.filter(isImg), txt=ids.filter(x=>!isImg(x)&&sharedText(x));
   return {base:b, ids, image:img, text:txt, current:c?.image||XT_IMAGE};
  },
  async connect(input,title,source='jaykou',dsInput,base,image){
   const saved=await store('get');
   const c=readKeys(saved,input,source,dsInput,title,base,image);
   const pool=xtPoolList(saved);
   if(pool.length){
    // v3.7.65 二选一：已配置站点池（竞速/权重）时生图走站点池，不再要求填生图网关地址/密钥
    // v3.7.80 改标题也不再强制：没填 DeepSeek 同样能保存（生图正常，只是标题不改/SKU 图走主图兜底）；填了才校验
    // v3.7.86 修复：存量 jaykou 令牌 + 没选标题模型时，之前会误报「Jaykou 令牌未开放可选标题模型」把保存拦死——
    // 现在只有用户真的填了标题模型（c.title）才校验，否则一律放行（生图走站点池，改标题可选）
    if(c.source==='deepseek'&&c.dsKey){
     const ids=await modelIds(XT_DS,c.dsKey);
     if(ids.includes(c.title)){} else if(ids.includes(XT_DS_MODEL)){c.title=XT_DS_MODEL;}
     else if(ids.includes('deepseek-chat')){c.title='deepseek-chat';}
     else throw Error('DeepSeek 密钥未开放可用标题模型（'+c.title+' / deepseek-chat 均未开放）。');
    } else if(c.key&&c.title){
     const ids=await imageModels(c.key,c.base,c.image);
     if(c.base===XT_API&&!ids.filter(sharedText).includes(c.title)){
      throw Error('该令牌未开放所选思考模型 '+c.title+'。请点「读取可用文本模型」重选（推荐 GPT-Astra-0.07），或清空思考模型（生图不受影响）。');
     }
    }
    await store('set',c);
    return config(c);
   }
   if(!c.key)throw Error('生图还没配置好：站点池没保存（去「站点池」页签点「保存站点池」，导入 JSON 后会自动保存），且生图网关密钥也没填。两样配一样就行。');
   const ids=await imageModels(c.key,c.base,c.image);
   if(c.source==='deepseek'){
    const ids=await modelIds(XT_DS,c.dsKey);
    if(ids.includes(c.title)){} else if(ids.includes(XT_DS_MODEL)){c.title=XT_DS_MODEL;}
    else if(ids.includes('deepseek-chat')){c.title='deepseek-chat';}
    else throw Error('DeepSeek 密钥未开放可用标题模型（'+c.title+' / deepseek-chat 均未开放）。');
   }else if(c.base===XT_API&&(!c.title||!ids.filter(sharedText).includes(c.title))){
    throw Error('该令牌未开放可选思考模型：请点「读取可用文本模型」选一个（推荐 GPT-Astra-0.07），新 API 本身就能做思考/识图，无需 DeepSeek。');
   }
   await store('set',c);
   return config(c);
  },
  async diagnose(){
   const c=await store('get'), report=async work=>{try{await work();return {ok:true};}catch(e){return {ok:false,error:e.message||'连接失败'};}};
   const pool=xtPoolList(c);
   const image=pool.length
    ? await report(async()=>{const bad=[];for(const st of pool){try{await modelIds(st.base,st.key);}catch(e){bad.push(st.name+'：'+(e.message||''));}}if(bad.length)throw Error(bad.join('；'));})
    : await report(()=>imageModels(c?.key,c?.base,c?.image));
   const title=await report(async()=>{
    if(!c?.title)throw Error('尚未保存改标题配置。');
    const ds=c.source==='deepseek';
    if(!(await modelIds(ds?XT_DS:c.base||XT_API,ds?c.dsKey:c.key)).includes(c.title))throw Error('标题模型未开放。');
   });
   return {image,title};
  },
  async disconnect(){await store('clear');return config(null);},
  // v3.7.138 异步模式开关（服务器代跑）：默认开启（没存过配置视为开）。开启后生图改为「提交→轮询」，
  // 客户端不再握 30~190s 长连接，断线/VPN抖动/浏览器休眠不会让已扣费的图作废。
  async setAsync(on){
   const c=(await store('get'))||{};
   c.asyncMode=!!on;
   await store('set',c);
   xtAsyncOn=!!on;if(!on)xtAsyncOff={};
   return {asyncMode:c.asyncMode};
  },
  async chat(messages){
   const c=await store('get');
   if(!config(c).connected&&!c?.title)throw Error('思考模型未配置：生图不受影响，标题会保持原样；需要改标题/看图分析时到「接口设置」点「读取可用文本模型」选一个（走你的 New API，无需 DeepSeek）。');
   return titleCall(c,messages);
  },
  async image(input,prompt,reqId,refUrl){
   const c=await store('get');
   xtAsyncOn=!!(c&&c.asyncMode!==false);   // v3.7.138 异步模式开关（默认开启，设置页可关；网关不支持时自动静默降级同步）
   // v3.7.97 默认权重分流（一张图只走1站，省钱）；客户只有一个令牌时无站点池，两种模式都回退直连，不受影响。要竞速需显式设 'race'。
   return (c&&c.poolMode==='race')?poolRace(input,prompt,reqId,refUrl):poolGenerate(input,prompt,reqId,refUrl);
  },
  async testTitle(input,source,dsInput,title){
   const c=readKeys(await store('get'),input,source,dsInput,title);
   return {sample:await titleCall(c,[{role:'user',content:'只输出一个不超过10个字的中文商品标题：蓝色收纳盒。不要加解释。'}],true),model:c.title};
  },
  async pool(){ const c=await store('get'); return {mode:(c&&c.poolMode==='race')?'race':'weighted',list:xtPoolPublic(c)}; },   // v3.7.97 默认权重分流
  async setPool(list,on,mode){
   const c=(await store('get'))||{};
   // v3.7.94 修复：xtPoolPublic 返回的列表不含 key（脱敏），设置页 loadPool 用它填充 poolCache，
   // 用户再点一次「保存站点池」时整表 key 都是 undefined → 原 filter 把每一条都丢掉 → 站点池被清空。
   // 这里按站点名把已保存的 key 补回来；补不到 key 的（新增未填）才丢弃。
   const oldKey={};
   // 注意用 c.pool 全量（含已关闭的站）：xtPoolAll 在 poolOn===false 时返回空数组，会拿不到旧 key
   (c&&Array.isArray(c.pool)?c.pool:xtPoolAll(c)).forEach(s=>{ oldKey[String(s.name||'')]=s.key; oldKey[String(s.base||'')]=s.key; });
   const clean=Array.isArray(list)?list.map(s=>{
     if(!s||typeof s.base!=='string'||!s.base)return null;
     let k=(typeof s.key==='string'&&s.key)?s.key:(oldKey[String(s.name||'')]||oldKey[s.base]||'');
     if(typeof k!=='string'||!k)return null;
     if(!/^sk-[A-Za-z0-9_-]{10,252}$/.test(k))return null;
     return {name:String(s.name||new URL(s.base).host),base:s.base,key:k,model:s.model||XT_IMAGE,weight:Math.max(1,Math.min(100,Number(s.weight)||1)),
      on:s.on!==false,spoofOrigin:s.spoofOrigin||'',note:s.note||'',cost:Number(s.cost)||0,hide:!!s.hide,
      req:String(s.req||s.format||'').startsWith('json')?'json':'form',outFmt:s.outFmt||'',outComp:Number(s.outComp)||70,conc:Number(s.conc)||0};
   }).filter(Boolean):[];
   await store('set',Object.assign({},c,{pool:clean,poolOn:on!==false,poolMode:mode==='weighted'?'weighted':'race'}));
   return {mode:mode==='weighted'?'weighted':'race',list:xtPoolPublic(await store('get'))};
  },
  async testImage(input,ref,base,image){
   const pr='将参考图改成简洁蓝白两色平面图，保留 QA 测试标记，不添加人物、商品或其他信息。';
   // v3.7.98：测试场景不走自动重试（失败立刻报错，不默默等 3+6+9s）；正常跑单仍保留重试
   if(input)return generate(input,ref,pr,base||XT_API,image||XT_IMAGE,true);
   return (await store('get'))?.poolMode==='race'?poolRace(ref,pr):poolGenerate(ref,pr);   // v3.7.97 默认权重分流
  }
 };
}
