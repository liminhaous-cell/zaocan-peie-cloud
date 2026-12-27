window.onerror = function(m, s, l){
  var b = document.getElementById('err-box');
  if(b){ b.style.display='block'; b.textContent='脚本错误：'+m+'（第'+l+'行）'; }
};

var STORE_KEY = 'bf-system-v6';
var LEGACY_KEYS = ['bf-system-v5','bf-system-v4','bf-system-v3'];

/* ======================================================================
   GitHub 云端同步引擎（改造核心：把“编码链接搬运数据”换成云端 data.json）
   —— 换仓库时只改下面 4 行常量。
   —— 令牌（token）绝对不要写在这里，首次使用时在管理员页面上粘贴，
      只保存在你自己的浏览器 localStorage 里。
   ====================================================================== */
var GH_OWNER  = 'liminhaous-cell';        /* ← 你的 GitHub 用户名 */
var GH_REPO   = 'zaocan-peie-cloud';      /* ← 仓库名 */
var GH_BRANCH = 'main';                   /* ← 分支名 */
var GH_FILE   = 'data.json';              /* ← 云端数据文件名 */

var CFG_KEY = 'bf-cloud-cfg';             /* 令牌/仓库配置存在本机 */
var cloudSha = null;                      /* 云端文件当前版本号，写入时必须带上 */

/* ---------- 配置读写 ---------- */
function ghCfg(){
  var c = {owner:GH_OWNER, repo:GH_REPO, branch:GH_BRANCH, token:''};
  try{
    var d = JSON.parse(localStorage.getItem(CFG_KEY)||'{}')||{};
    ['owner','repo','branch','token'].forEach(function(k){ if(d[k]) c[k]=d[k]; });
  }catch(e){}
  return c;
}
function ghSaveCfg(patch){
  var c = ghCfg();
  Object.keys(patch).forEach(function(k){ if(patch[k]!==undefined && patch[k]!==null) c[k]=patch[k]; });
  try{ localStorage.setItem(CFG_KEY, JSON.stringify(c)); }catch(e){}
  return c;
}
function ghHasToken(){ return !!ghCfg().token; }
function ghMaskToken(t){ return t ? t.slice(0,7)+'…'+t.slice(-4) : '未填写令牌'; }

/* ---------- URL ---------- */
function ghApiUrl(){
  var c = ghCfg();
  return 'https://api.github.com/repos/'+c.owner+'/'+c.repo+'/contents/'+GH_FILE;
}
function ghRawUrl(){
  var c = ghCfg();
  return 'https://raw.githubusercontent.com/'+c.owner+'/'+c.repo+'/'+c.branch+'/'+GH_FILE+'?t='+Date.now();
}
/* 三个固定网址：取当前页面所在目录 + 文件名 */
function pageUrl(file){
  var dir = location.pathname.replace(/[^\/]*$/,'');
  return location.origin + dir + file;
}

/* ---------- UTF-8 与 base64（中文必须走 TextEncoder，不能直接 btoa） ---------- */
function utf8ToB64(str){
  var bytes = new TextEncoder().encode(str), bin = '';
  for(var i=0;i<bytes.length;i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}
function b64ToUtf8(b64){
  var bin = atob(String(b64).replace(/\s/g,''));
  var bytes = new Uint8Array(bin.length);
  for(var i=0;i<bin.length;i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/* ---------- 读取云端 data.json ---------- */
async function ghFetchJson(){
  var c = ghCfg();
  var headers = {Accept:'application/vnd.github+json'};
  if(c.token) headers.Authorization = 'Bearer ' + c.token;
  try{
    var r = await fetch(ghApiUrl()+'?ref='+encodeURIComponent(c.branch)+'&t='+Date.now(), {headers:headers, cache:'no-store'});
    if(r.ok){
      var j = await r.json();
      cloudSha = j.sha || null;
      return JSON.parse(b64ToUtf8(j.content));
    }
    if(r.status === 404){ cloudSha = null; return null; }        /* 文件还不存在 */
    if(r.status === 401){ throw new Error('令牌无效或已过期（401）'); }
    if(r.status === 403){ throw new Error('令牌权限不足或访问被限流（403）'); }
  }catch(e){
    if(e && e.message && e.message.indexOf('令牌')>=0) throw e;   /* 令牌问题直接抛出 */
    /* 其他网络问题：下面用 raw 兜底 */
  }
  var r2 = await fetch(ghRawUrl(), {cache:'no-store'});
  if(!r2.ok) throw new Error('读取云端失败 HTTP ' + r2.status);
  return JSON.parse(await r2.text());
}

/* ---------- 写入云端 data.json（读-改-写，冲突自动重试） ---------- */
async function ghPutJson(obj){
  var c = ghCfg();
  if(!c.token) throw new Error('没有填写令牌，无法写入云端');
  var content = utf8ToB64(JSON.stringify(obj, null, 1));
  var bodyStr = JSON.stringify({
    message: 'sync: ' + new Date().toLocaleString('zh-CN'),
    content: content,
    branch: c.branch,
    sha: cloudSha || undefined
  });
  for(var attempt = 0; attempt < 3; attempt++){
    var r = await fetch(ghApiUrl(), {
      method:'PUT',
      headers:{Authorization:'Bearer '+c.token, Accept:'application/vnd.github+json', 'Content-Type':'application/json'},
      body: bodyStr
    });
    if(r.ok){
      var j = await r.json();
      cloudSha = (j.content && j.content.sha) || null;
      return j;
    }
    if(r.status === 409 || r.status === 422){
      /* 别人刚改过：重新读一次拿最新 sha 再写 */
      var fresh = await ghFetchJson();
      bodyStr = JSON.stringify({
        message:'sync retry', content:content, branch:c.branch,
        sha: cloudSha || undefined
      });
      void fresh;
      continue;
    }
    if(r.status === 401) throw new Error('令牌无效或已过期（401）');
    if(r.status === 403) throw new Error('令牌权限不足，需要 Contents: Read and write（403）');
    throw new Error('写入云端失败 HTTP ' + r.status);
  }
  throw new Error('写入冲突，请稍后重试');
}

/* ---------- 本地状态 ↔ 云端文档 ---------- */
function serializeState(){
  return {
    version: 2,
    updatedAt: Date.now(),
    foods: state.foods,
    people: state.people,
    currentDate: state.currentDate,
    records: state.records,
    history: state.history
  };
}
function applyCloudData(d){
  if(!d || !Array.isArray(d.foods) || !Array.isArray(d.people)) return false;
  if(d.foods.length === 0) return false;              /* 云端还没初始化 */
  state.foods = d.foods.map(normalizeFood);
  state.people = d.people.map(normalizePerson);
  state.currentDate = d.currentDate || tomorrowStr();
  state.records = (d.records && typeof d.records === 'object') ? d.records : {};
  state.history = Array.isArray(d.history) ? d.history.map(normalizeHistory) : [];
  try{ localStorage.setItem(STORE_KEY, JSON.stringify(serializeState())); }catch(e){}
  return true;
}

/* ---------- 同步调度（防抖 + 串行，避免并发冲突） ---------- */
var syncInfo = {state:'idle', at:0, msg:''};
var _pushTimer = null, _pushing = false, _pending = false;

function fmtClock(t){
  var d = new Date(t);
  return String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0')+':'+String(d.getSeconds()).padStart(2,'0');
}
function setSyncBadge(st, msg){
  syncInfo.state = st;
  if(st === 'ok') syncInfo.at = Date.now();
  syncInfo.msg = msg || '';
  var el = document.getElementById('cloud-status');
  if(!el) return;
  var map = {idle:'未同步', syncing:'同步中…', ok:'已同步 '+fmtClock(syncInfo.at), error:'同步失败'};
  el.textContent = (map[st]||st) + (st === 'error' && msg ? '（'+msg+'）' : '');
  el.className = 'cloud-status ' + st;
}

function schedulePush(){
  if(!ghHasToken()) return;                 /* 没令牌（家人端）就不写云端 */
  clearTimeout(_pushTimer);
  _pushTimer = setTimeout(function(){ pushNow(); }, 1200);
}

async function pushNow(){
  if(!ghHasToken()) return false;
  if(_pushing){ _pending = true; return false; }
  _pushing = true;
  setSyncBadge('syncing');
  var ok = false;
  try{
    await ghPutJson(serializeState());
    setSyncBadge('ok');
    ok = true;
  }catch(e){
    setSyncBadge('error', e && e.message ? e.message : '未知错误');
  }finally{
    _pushing = false;
    if(_pending){ _pending = false; schedulePush(); }
  }
  return ok;
}

async function pullCloud(){
  try{
    setSyncBadge('syncing');
    var d = await ghFetchJson();
    if(!d){ setSyncBadge('ok'); return 'empty'; }   /* 云端还没有数据文件 */
    var applied = applyCloudData(d);
    setSyncBadge('ok');
    return applied ? 'ok' : 'empty';
  }catch(e){
    setSyncBadge('error', e && e.message ? e.message : '网络异常');
    return 'error';
  }
}

/* ---------- 右下角同步条 ---------- */
function mountToolbar(role){
  if(document.getElementById('cloud-bar')) return;
  var bar = document.createElement('div');
  bar.id = 'cloud-bar';
  bar.className = 'cloud-bar';
  bar.innerHTML = '<span id="cloud-status" class="cloud-status idle">未同步</span>'+
    '<button type="button" class="cloud-btn" id="cloud-refresh">🔄 刷新云端</button>';
  document.body.appendChild(bar);
  document.getElementById('cloud-refresh').addEventListener('click', async function(){
    var btn = this;
    btn.disabled = true;
    try{
      var res = await pullCloud();
      if(res === 'ok') rerenderRole(role);
    }finally{ btn.disabled = false; }
  });
}


var FOOD_CATEGORIES = [
  '包子类','烧卖类','粥类','糕点类','饼类',
  '饺子/馄饨类','糯米类','粗粮谷物类','西式早餐类'
];

var GENDERS = [
  {key:'male', label:'男', emoji:'👨'},
  {key:'female', label:'女', emoji:'👩'},
  {key:'other', label:'其他', emoji:'🧑'}
];

var DEFAULT_FOODS = [
  {id:'f1', name:'嵊州小笼包', brand:'良芯匠人', category:'包子类', satiety:0.55},
  {id:'f2', name:'灌汤小笼包', brand:'良芯匠人', category:'包子类', satiety:0.65},
  {id:'f3', name:'黄牛肉小笼包', brand:'良芯匠人', category:'包子类', satiety:0.6},
  {id:'f4', name:'香菇青菜包', brand:'良芯匠人', category:'包子类', satiety:2.0},
  {id:'f5', name:'鲜肉包', brand:'良芯匠人', category:'包子类', satiety:2.1},
  {id:'f6', name:'鲜美肉包', brand:'山姆会员店', category:'包子类', satiety:2.1},
  {id:'f7', name:'菜包', brand:'山姆会员店', category:'包子类', satiety:2.0},
  {id:'f8', name:'马蹄鲜肉包', brand:'三和四美', category:'包子类', satiety:2.15},
  {id:'f9', name:'鲜肉包', brand:'三和四美', category:'包子类', satiety:2.1},
  {id:'f10', name:'香菇菜包', brand:'三和四美', category:'包子类', satiety:2.0},
  {id:'f11', name:'鲜肉笋丁包', brand:'三和四美', category:'包子类', satiety:2.1},
  {id:'f12', name:'咸蛋黄烧卖', brand:'良芯匠人', category:'烧卖类', satiety:1.3},
  {id:'f13', name:'笋丁鲜肉烧卖', brand:'良芯匠人', category:'烧卖类', satiety:1.2},
  {id:'f14', name:'黑猪肉香菇糯米烧卖', brand:'良芯匠人', category:'烧卖类', satiety:1.3},
  {id:'f15', name:'牛肉烧卖', brand:'山姆会员店', category:'烧卖类', satiety:1.15},
  {id:'f16', name:'笋丁烧卖', brand:'山姆会员店', category:'烧卖类', satiety:1.25},
  {id:'f17', name:'糯米小烧卖', brand:'避风塘', category:'烧卖类', satiety:0.95},
  {id:'f18', name:'千层油糕', brand:'良芯匠人', category:'糕点类', satiety:1.55},
  {id:'f19', name:'红糖发糕', brand:'其他', category:'糕点类', satiety:1.8},
  {id:'f20', name:'白糖桂花糕', brand:'其他', category:'糕点类', satiety:1.55},
  {id:'f21', name:'鸡蛋软饼', brand:'良芯匠人', category:'饼类', satiety:1.45},
  {id:'f22', name:'鲜肉灌汤蒸饺', brand:'良芯匠人', category:'饺子/馄饨类', satiety:0.4},
  {id:'f23', name:'芥菜水饺', brand:'山姆会员店', category:'饺子/馄饨类', satiety:0.5},
  {id:'f24', name:'四彩水饺', brand:'山姆会员店', category:'饺子/馄饨类', satiety:0.5},
  {id:'f25', name:'虾皇水饺', brand:'湾仔码头', category:'饺子/馄饨类', satiety:0.4},
  {id:'f26', name:'玉米蔬菜猪肉水饺', brand:'湾仔码头', category:'饺子/馄饨类', satiety:0.5},
  {id:'f27', name:'西葫芦鸡蛋水饺', brand:'湾仔码头', category:'饺子/馄饨类', satiety:0.45},
  {id:'f28', name:'芥菜猪肉水饺', brand:'湾仔码头', category:'饺子/馄饨类', satiety:0.45},
  {id:'f29', name:'虾饺', brand:'避风塘', category:'饺子/馄饨类', satiety:0.48},
  {id:'f30', name:'玉米猪肉水饺', brand:'王饺子', category:'饺子/馄饨类', satiety:0.5},
  {id:'f31', name:'鲜香牛肉水饺', brand:'王饺子', category:'饺子/馄饨类', satiety:0.4},
  {id:'f32', name:'白菜猪肉水饺', brand:'王饺子', category:'饺子/馄饨类', satiety:0.45},
  {id:'f33', name:'芥菜猪肉水饺', brand:'王饺子', category:'饺子/馄饨类', satiety:0.45},
  {id:'f34', name:'猪肉扇贝马蹄水饺', brand:'王饺子', category:'饺子/馄饨类', satiety:0.45},
  {id:'f35', name:'芥菜杏鲍菇猪肉水饺', brand:'王饺子', category:'饺子/馄饨类', satiety:0.45},
  {id:'f36', name:'米馒头', brand:'良芯匠人', category:'糕点类', satiety:1.3},
  {id:'f37', name:'糯米糕', brand:'其他', category:'糕点类', satiety:1.55},
  {id:'f38', name:'芝士牛肉卷', brand:'山姆会员店', category:'西式早餐类', satiety:2.8},
  {id:'f39', name:'肉汤圆', brand:'湾仔码头', category:'糯米类', satiety:0.45},
  {id:'f40', name:'黑芝麻汤圆', brand:'湾仔码头', category:'糯米类', satiety:0.55},
  {id:'f1798294018644p1a7', name:'胡萝卜', brand:'自制', category:'粗粮谷物类', satiety:1.0},
  {id:'f1798294020647v1gl', name:'玉米', brand:'自制', category:'粗粮谷物类', satiety:2.6},
  {id:'f17982940409547af2', name:'红薯', brand:'自制', category:'粗粮谷物类', satiety:2.6},
  {id:'f1798294041493k6od', name:'南瓜', brand:'自制', category:'粗粮谷物类', satiety:1.2}
];

var DEFAULT_PEOPLE = [
  {id:'p1', name:'爸爸', gender:'male', defaultPrefs:[]},
  {id:'p2', name:'妈妈', gender:'female', defaultPrefs:['f3','f6']},
  {id:'p3', name:'昊昊', gender:'male', defaultPrefs:['f21']}
];

var state = {foods:[], people:[], currentDate:'', records:{}, history:[]};

/* ========== 工具 ========== */
function esc(s){
  return String(s).replace(/[&<>"']/g, function(c){
    return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];
  });
}
function fmt(n){
  if(typeof n!=='number'||!isFinite(n)) return '0';
  var r = Math.round(n*10)/10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}
function tomorrowStr(){
  var d = new Date(); d.setDate(d.getDate()+1);
  return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
}
function genderEmoji(g){
  var f = GENDERS.find(function(x){return x.key===g;});
  return f ? f.emoji : '🧑';
}
function foodById(id){
  for(var i=0;i<state.foods.length;i++){ if(state.foods[i].id===id) return state.foods[i]; }
  return null;
}
function foodEmoji(f){
  if(!f) return '🍽️';
  var n = f.name;
  if(n.indexOf('汤圆')>=0) return '🍡';
  if(n.indexOf('玉米')>=0) return '🌽';
  if(n.indexOf('红薯')>=0) return '🍠';
  if(n.indexOf('南瓜')>=0) return '🎃';
  if(n.indexOf('胡萝卜')>=0) return '🥕';
  if(n.indexOf('鸡蛋')>=0) return '🥚';
  if(n.indexOf('粥')>=0) return '🥣';
  if(f.category==='糕点类') return '🍰';
  if(f.category==='饼类') return '🥞';
  if(f.category==='烧卖类') return '🍢';
  if(f.category==='糯米类') return '🍡';
  if(f.category==='粗粮谷物类') return '🌽';
  if(f.category==='西式早餐类') return '🌯';
  if(f.category==='饺子/馄饨类') return '🥟';
  if(f.category==='包子类') return '🥟';
  return '🍽️';
}
function cookDevice(f){
  if(!f) return 'steam';
  if(f.category==='饺子/馄饨类') return 'pot';
  if(f.name.indexOf('汤圆')>=0) return 'pot';
  if(f.name.indexOf('牛肉卷')>=0) return 'oven';
  if(f.category==='西式早餐类') return 'oven';
  return 'steam';
}
function sumSat(ids, foods){
  if(!Array.isArray(ids)) return 0;
  var s = 0;
  for(var i=0;i<ids.length;i++){
    var f = foods.find(function(x){return x.id===ids[i];});
    if(f && typeof f.satiety==='number') s += f.satiety;
  }
  return s;
}
function enc(o){
  try{
    var bytes = new TextEncoder().encode(JSON.stringify(o));
    var bin = '';
    for(var i=0;i<bytes.length;i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  }catch(e){ return ''; }
}
function dec(str){
  try{
    str = str.replace(/-/g,'+').replace(/_/g,'/');
    while(str.length%4) str += '=';
    var bin = atob(str);
    var bytes = Uint8Array.from(bin, function(c){return c.charCodeAt(0);});
    return JSON.parse(new TextDecoder().decode(bytes));
  }catch(e){ return null; }
}
async function copyText(t){
  try{
    if(navigator.clipboard && navigator.clipboard.writeText){
      await navigator.clipboard.writeText(t);
      return true;
    }
  }catch(e){}
  try{
    var ta = document.createElement('textarea');
    ta.value = t; ta.style.position='fixed'; ta.style.left='-9999px';
    document.body.appendChild(ta); ta.select();
    var ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  }catch(e){ return false; }
}

/* ========== 存储 ========== */
function normalizeFood(f){
  var out = {
    id: f.id || ('f'+Date.now()+Math.random().toString(36).slice(2,6)),
    name: f.name || '未命名',
    brand: f.brand || '自制',
    category: f.category || '包子类',
    satiety: (typeof f.satiety==='number' && isFinite(f.satiety)) ? f.satiety : 1
  };
  if(FOOD_CATEGORIES.indexOf(out.category)<0) out.category='包子类';
  return out;
}
function normalizePerson(p){
  var g = p.gender || 'other';
  if(!GENDERS.some(function(x){return x.key===g;})) g='other';
  return {
    id: p.id || ('p'+Date.now()+Math.random().toString(36).slice(2,6)),
    name: p.name || '未命名',
    gender: g,
    defaultPrefs: Array.isArray(p.defaultPrefs) ? p.defaultPrefs : []
  };
}
function normalizeHistory(h){
  return {
    id: h.id || ('h'+Date.now()+Math.random().toString(36).slice(2,6)),
    date: h.date || tomorrowStr(),
    savedAt: h.savedAt || Date.now(),
    people: Array.isArray(h.people) ? h.people.map(function(p){
      return {
        name: p.name || '',
        gender: p.gender || 'other',
        appetite: typeof p.appetite==='number' ? p.appetite : 0,
        prefs: Array.isArray(p.prefs) ? p.prefs : [],
        prefsNames: Array.isArray(p.prefsNames) ? p.prefsNames : []
      };
    }) : []
  };
}

function loadStore(){
  var keys = [STORE_KEY].concat(LEGACY_KEYS);
  for(var i=0;i<keys.length;i++){
    try{
      var raw = localStorage.getItem(keys[i]);
      if(raw){
        var d = JSON.parse(raw);
        if(d && Array.isArray(d.foods) && Array.isArray(d.people)){
          state.foods = d.foods.map(normalizeFood);
          state.people = d.people.map(normalizePerson);
          state.currentDate = d.currentDate || tomorrowStr();
          state.records = (d.records && typeof d.records==='object') ? d.records : {};
          state.history = Array.isArray(d.history) ? d.history.map(normalizeHistory) : [];
          return;
        }
      }
    }catch(e){}
  }
  state.foods = DEFAULT_FOODS.map(normalizeFood);
  state.people = DEFAULT_PEOPLE.map(normalizePerson);
  state.currentDate = tomorrowStr();
  state.records = {};
  state.history = [];
}
function saveStore(){
  try{
    localStorage.setItem(STORE_KEY, JSON.stringify(serializeState()));
  }catch(e){
    if(e && e.name==='QuotaExceededError'){
      alert('存储空间已满！请先到「备份与恢复」导出备份，清理后重试。');
    } else {
      alert('保存失败：'+(e&&e.message?e.message:'未知错误'));
    }
  }
  schedulePush();          /* 本地存完立刻排队写云端（1.2 秒防抖） */
}
function getRecord(date){
  if(!state.records[date] || typeof state.records[date]!=='object'){
    state.records[date] = {entries:{}, chef:{avail:null, picks:{}, assigns:{}}};
  }
  var r = state.records[date];
  if(!r.entries || typeof r.entries!=='object') r.entries = {};
  if(!r.chef || typeof r.chef!=='object') r.chef = {avail:null, picks:{}, assigns:{}};
  if(r.chef.avail === undefined) r.chef.avail = null;
  if(!r.chef.picks || typeof r.chef.picks!=='object') r.chef.picks = {};
  if(!r.chef.assigns || typeof r.chef.assigns!=='object') r.chef.assigns = {};
  return r;
}
function ensureRecord(date){
  var r = getRecord(date);
  for(var i=0;i<state.people.length;i++){
    var p = state.people[i];
    if(!r.entries[p.id] || typeof r.entries[p.id]!=='object'){
      r.entries[p.id] = {appetite:3, prefs:(p.defaultPrefs||[]).slice(), updatedAt:null};
    } else {
      var e = r.entries[p.id];
      if(typeof e.appetite!=='number' || !isFinite(e.appetite)) e.appetite = 3;
      if(!Array.isArray(e.prefs)) e.prefs = [];
      if(e.updatedAt === undefined) e.updatedAt = null;
    }
  }
  return r;
}

/* ========== 状态判定 ========== */
function fullnessStatus(assigned, appetite){
  var diff = assigned - appetite;
  if(diff < -0.5) return {key:'low', text:'还没达到饱腹值（差 '+fmt(Math.abs(diff))+'）'};
  if(diff > 0.5) return {key:'high', text:'有点过饱了，需要减少（超 '+fmt(diff)+'）'};
  return {key:'ok', text:'正合适'};
}

/* ========== 时钟 ========== */
function tickClock(){
  var now = new Date();
  var s = now.getSeconds();
  var m = now.getMinutes() + s/60;
  var h = (now.getHours()%12) + m/60;
  document.querySelectorAll('.clock-hr').forEach(function(el){ el.setAttribute('transform', 'rotate('+(h*30)+' 30 30)'); });
  document.querySelectorAll('.clock-min').forEach(function(el){ el.setAttribute('transform', 'rotate('+(m*6)+' 30 30)'); });
  document.querySelectorAll('.clock-sec').forEach(function(el){ el.setAttribute('transform', 'rotate('+(s*6)+' 30 30)'); });
}
setInterval(tickClock, 1000);
tickClock();

/* ========== 设备与动画 ========== */
function triggerDeviceOpen(device){
  var el = document.querySelector('#sideRight .device[data-device="'+device+'"]');
  if(!el) return;
  el.classList.add('open-trigger');
  clearTimeout(el._openTimer);
  el._openTimer = setTimeout(function(){ el.classList.remove('open-trigger'); }, 950);
}
function flyToDevice(emoji, fromRect, device){
  var target = document.querySelector('#sideRight .device[data-device="'+device+'"]');
  if(!target || !fromRect) return;
  var tr = target.getBoundingClientRect();
  var el = document.createElement('div');
  el.className = 'fly-emoji';
  el.textContent = emoji;
  el.style.left = (fromRect.left + fromRect.width/2) + 'px';
  el.style.top = (fromRect.top + fromRect.height/2) + 'px';
  document.body.appendChild(el);
  requestAnimationFrame(function(){
    el.style.left = (tr.left + tr.width/2) + 'px';
    el.style.top = (tr.top + tr.height*0.35) + 'px';
    el.style.transform = 'translate(-50%,-50%) scale(0.45) rotate(25deg)';
    el.style.opacity = '0.15';
  });
  setTimeout(function(){ el.remove(); }, 700);
}
function flyFromDevice(emoji, device){
  var target = document.querySelector('#sideRight .device[data-device="'+device+'"]');
  if(!target) return;
  var tr = target.getBoundingClientRect();
  var el = document.createElement('div');
  el.className = 'fly-emoji';
  el.textContent = emoji;
  el.style.left = (tr.left + tr.width/2) + 'px';
  el.style.top = (tr.top + tr.height*0.35) + 'px';
  document.body.appendChild(el);
  requestAnimationFrame(function(){
    el.style.top = (tr.top - 50) + 'px';
    el.style.transform = 'translate(-50%,-50%) scale(0.5) rotate(-25deg)';
    el.style.opacity = '0';
  });
  setTimeout(function(){ el.remove(); }, 700);
}
function popNum(sign, device){
  var target = document.querySelector('#sideRight .device[data-device="'+device+'"]');
  if(!target) return;
  var tr = target.getBoundingClientRect();
  var pop = document.createElement('div');
  pop.className = 'pop-num ' + (sign > 0 ? 'plus' : 'minus');
  pop.textContent = (sign > 0 ? '+1' : '-1');
  pop.style.left = (tr.left + tr.width/2) + 'px';
  pop.style.top = (tr.top - 4) + 'px';
  document.body.appendChild(pop);
  setTimeout(function(){ pop.remove(); }, 1150);
}

/* ========== 侧栏显隐 ========== */
function setSideRails(show){
  document.getElementById('sideLeft').style.display = show ? 'flex' : 'none';
  document.getElementById('sideRight').style.display = show ? 'flex' : 'none';
}

/* ========== 历史 ========== */
function archiveCurrentDay(){
  var date = state.currentDate;
  var rec = ensureRecord(date);
  var snap = {
    id: 'h'+Date.now()+Math.random().toString(36).slice(2,6),
    date: date,
    savedAt: Date.now(),
    people: state.people.map(function(p){
      var e = rec.entries[p.id] || {appetite:3, prefs:[]};
      var prefsNames = (e.prefs||[]).map(function(id){
        var f = state.foods.find(function(x){return x.id===id;});
        return f ? f.name : '';
      }).filter(Boolean);
      return {
        name: p.name,
        gender: p.gender || 'other',
        appetite: typeof e.appetite==='number' ? e.appetite : 0,
        prefs: (e.prefs||[]).slice(),
        prefsNames: prefsNames
      };
    })
  };
  var idx = -1;
  for(var i=0;i<state.history.length;i++){
    if(state.history[i].date===date){ idx=i; break; }
  }
  if(idx>=0) state.history[idx]=snap;
  else state.history.unshift(snap);
  if(state.history.length>30) state.history = state.history.slice(0,30);
  saveStore();
}
function showHistoryDetail(id){
  var h = state.history.find(function(x){return x.id===id;});
  if(!h) return;
  var old = document.getElementById('history-modal');
  if(old) old.remove();
  var timeStr = '';
  try{
    var d = new Date(h.savedAt);
    timeStr = d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')+' '+String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');
  }catch(e){}
  var peopleHtml = h.people.map(function(p){
    var prefsText = p.prefsNames.length ? p.prefsNames.join(' + ') : '无';
    return '<div class="person-block">'+
      '<div class="person-head">'+
        '<div class="person-title">'+
          '<span class="pick-avatar" style="width:26px;height:26px;font-size:13px">'+genderEmoji(p.gender)+'</span>'+
          '<b>'+esc(p.name)+'</b>'+
        '</div>'+
      '</div>'+
      '<div class="muted">胃口 '+fmt(p.appetite)+' · 固定偏好：'+esc(prefsText)+'</div>'+
    '</div>';
  }).join('');
  var html = '<div class="modal-overlay" id="history-modal">'+
    '<div class="modal-content">'+
      '<div class="modal-header">'+
        '<div class="modal-title">📅 '+esc(h.date)+'</div>'+
        '<button class="modal-close" id="close-history" type="button">×</button>'+
      '</div>'+
      '<div class="muted" style="margin-bottom:10px">归档时间：'+esc(timeStr)+'</div>'+
      (peopleHtml || '<p class="muted">没有就餐者记录</p>')+
    '</div>'+
  '</div>';
  var div = document.createElement('div');
  div.innerHTML = html;
  document.body.appendChild(div.firstElementChild);
  document.getElementById('close-history').addEventListener('click', function(){
    var m = document.getElementById('history-modal');
    if(m) m.remove();
  });
  document.getElementById('history-modal').addEventListener('click', function(e){
    if(e.target.id==='history-modal') e.target.remove();
  });
}

/* ========== 管理员端 ========== */
function renderAdmin(){
  document.body.classList.remove('big-font');
  document.getElementById('mode-sub').textContent = '管理员端';
  setSideRails(false);
  var main = document.getElementById('main');
  if(!main) return;
  var date = state.currentDate;
  var rec = ensureRecord(date);
  var filledCount = 0;
  for(var i=0;i<state.people.length;i++){
    var e0 = rec.entries[state.people[i].id];
    if(e0 && e0.updatedAt) filledCount++;
  }

  var peopleStatusHtml = '';
  if(state.people.length===0){
    peopleStatusHtml = '<p class="muted">还没有就餐者，请先在下方添加。</p>';
  } else {
    peopleStatusHtml = state.people.map(function(p){
      var e = rec.entries[p.id] || {appetite:3, prefs:[], updatedAt:null};
      var fixed = sumSat(e.prefs, state.foods);
      var remaining = (Number(e.appetite)||0) - fixed;
      var done = !!e.updatedAt;
      var prefsNames = (e.prefs||[]).map(function(id){
        var f = state.foods.find(function(x){return x.id===id;});
        return f ? esc(f.name) : '';
      }).filter(Boolean);
      return '<div class="person-block">'+
        '<div class="person-head">'+
          '<div class="person-title">'+
            '<span class="pick-avatar" style="width:26px;height:26px;font-size:13px">'+genderEmoji(p.gender)+'</span>'+
            '<b>'+esc(p.name)+'</b>'+
            (done?'<span class="tag ok">已填</span>':'<span class="tag warn">未填</span>')+
          '</div>'+
          '<button class="btn small ghost" data-edit-entry="'+p.id+'" type="button">编辑</button>'+
        '</div>'+
        '<div class="muted">胃口 '+fmt(e.appetite)+' · 固定 '+fmt(fixed)+' · 剩余 '+fmt(remaining)+'</div>'+
        '<div class="muted">固定偏好：'+(prefsNames.length?prefsNames.join(' + '):'无')+'</div>'+
      '</div>';
    }).join('');
  }

  var peopleManageHtml = state.people.map(function(p){
    return '<div class="edit-card">'+
      '<div class="edit-row">'+
        '<span class="pick-avatar" style="width:28px;height:28px;font-size:14px">'+genderEmoji(p.gender)+'</span>'+
        '<input type="text" class="edit-name" value="'+esc(p.name)+'" data-pname="'+p.id+'">'+
        '<select class="edit-gender" data-pgender="'+p.id+'">'+
          GENDERS.map(function(g){
            return '<option value="'+g.key+'"'+(p.gender===g.key?' selected':'')+'>'+g.label+'</option>';
          }).join('')+
        '</select>'+
        '<button class="btn-del" data-del-person="'+p.id+'" type="button">🗑️</button>'+
      '</div>'+
    '</div>';
  }).join('');

  var groups = {};
  state.foods.forEach(function(f){
    var key = f.category;
    if(!groups[key]) groups[key]=[];
    groups[key].push(f);
  });
  var order = FOOD_CATEGORIES.concat(Object.keys(groups).filter(function(c){
    return FOOD_CATEGORIES.indexOf(c)<0;
  }));
  var foodsHtml = '';
  order.forEach(function(cat){
    if(!groups[cat]) return;
    var list = groups[cat];
    foodsHtml += '<div class="food-group-title">'+esc(cat)+'<span class="food-group-count">（'+list.length+'种）</span></div>';
    foodsHtml += list.map(function(f){
      return '<div class="edit-card">'+
        '<div class="edit-row">'+
          '<input type="text" class="edit-name" value="'+esc(f.name)+'" data-fname="'+f.id+'" placeholder="名称">'+
          '<input type="text" class="edit-brand" value="'+esc(f.brand)+'" data-fbrand="'+f.id+'" placeholder="品牌">'+
          '<select class="edit-category" data-fcategory="'+f.id+'">'+
            FOOD_CATEGORIES.map(function(c){
              return '<option value="'+c+'"'+(f.category===c?' selected':'')+'>'+c+'</option>';
            }).join('')+
          '</select>'+
          '<input type="number" class="edit-sat" step="0.05" min="0" value="'+fmt(f.satiety)+'" data-fsat="'+f.id+'" placeholder="饱腹">'+
          '<button class="btn-del" data-del-food="'+f.id+'" type="button">🗑️</button>'+
        '</div>'+
      '</div>';
    }).join('');
  });

  var historyHtml = '';
  if(state.history.length===0){
    historyHtml = '<p class="muted">还没有历史记录。生成厨师链接时会自动归档当天记录。</p>';
  } else {
    historyHtml = state.history.map(function(h){
      var timeStr = '';
      try{
        var d = new Date(h.savedAt);
        timeStr = d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')+' '+String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');
      }catch(e){}
      return '<div class="history-item">'+
        '<div class="history-info">'+
          '<div class="history-date">📅 '+esc(h.date)+'</div>'+
          '<div class="history-meta">'+h.people.length+' 位就餐者 · 归档于 '+esc(timeStr)+'</div>'+
        '</div>'+
        '<div class="history-actions">'+
          '<button class="btn small ghost" data-view-history="'+h.id+'" type="button">查看</button>'+
          '<button class="btn small red" data-del-history="'+h.id+'" type="button">删除</button>'+
        '</div>'+
      '</div>';
    }).join('');
  }

  main.innerHTML = ''+
    '<div class="card hero">'+
      '<h2>📅 正在编辑哪天的早餐</h2>'+
      '<div style="display:flex;align-items:center;gap:9px;flex-wrap:wrap">'+
        '<input type="date" class="date-input" id="date-picker" value="'+esc(date)+'">'+
        '<button class="btn small ghost" id="set-tomorrow" type="button">设为明天</button>'+
        '<button class="btn small red" id="clear-day" type="button">清除当天填写</button>'+
      '</div>'+
    '</div>'+
    '<div class="card">'+
      '<h2>📝 '+esc(date)+' 填写状态<span class="progress-badge">已填 '+filledCount+'/'+state.people.length+'</span></h2>'+
      peopleStatusHtml+
    '</div>'+
    '<div class="card">'+
      '<h2>🔗 三个固定网址</h2>'+
      '<p class="muted" style="margin:-4px 0 10px">收藏一次就够，数据自动从云端同步，不用再来回发链接。</p>'+
      '<div class="url-row"><span class="url-label">邀请填写端</span><code class="url-text">'+esc(pageUrl('invite.html'))+'</code><button class="btn small ghost" data-copy-url="'+esc(pageUrl('invite.html'))+'" type="button">复制</button></div>'+
      '<div class="url-row"><span class="url-label">厨师端</span><code class="url-text">'+esc(pageUrl('chef.html'))+'</code><button class="btn small ghost" data-copy-url="'+esc(pageUrl('chef.html'))+'" type="button">复制</button></div>'+
      '<div class="url-row"><span class="url-label">管理员端（本页）</span><code class="url-text">'+esc(pageUrl('admin.html'))+'</code><button class="btn small ghost" data-copy-url="'+esc(pageUrl('admin.html'))+'" type="button">复制</button></div>'+
      '<button class="btn ghost full" id="archive-day" type="button" style="margin-top:12px">📚 归档当天记录</button>'+
      '<div id="link-out"></div>'+
    '</div>'+
    '<div class="card">'+
      '<h2>👥 就餐者管理</h2>'+
      '<div class="edit-list">'+peopleManageHtml+'</div>'+
      '<button class="btn ghost full" id="add-person" type="button">＋ 添加就餐者</button>'+
    '</div>'+
    '<div class="card">'+
      '<h2>🍽️ 食物库<span class="progress-badge">共 '+state.foods.length+' 种</span></h2>'+
      '<div class="filter-bar">'+
        '<span class="muted">全部显示，按类别分组</span>'+
      '</div>'+
      foodsHtml+
      '<button class="btn ghost full" id="add-food" type="button" style="margin-top:10px">＋ 添加食物</button>'+
    '</div>'+
    '<div class="card">'+
      '<h2>📚 历史记录</h2>'+
      historyHtml+
    '</div>'+
    '<div class="card">'+
      '<h2>☁️ 云端同步<span class="progress-badge">'+esc(ghMaskToken(ghCfg().token))+'</span></h2>'+
      (ghHasToken()?'':
        '<div class="banner">第一次使用：把 GitHub 令牌粘贴到下面点「保存并同步」，才能把数据写进云端。</div>')+
      '<div class="edit-row" style="flex-wrap:wrap;gap:8px">'+
        '<input type="password" class="edit-name" id="gh-token" autocomplete="off" placeholder="粘贴 ghp_… 或 github_pat_… 令牌">'+
        '<input type="text" class="edit-brand" id="gh-repo" value="'+esc(ghCfg().repo)+'" placeholder="仓库名">'+
        '<button class="btn small" id="gh-save" type="button">保存并同步</button>'+
      '</div>'+
      '<div class="muted" id="gh-hint" style="margin-top:8px">仓库：'+esc(ghCfg().owner+'/'+ghCfg().repo)+' · 数据文件：'+esc(GH_FILE)+'</div>'+
    '</div>'+
    '<div class="card">'+
      '<h2>💾 备份与恢复</h2>'+
      '<p class="muted" style="margin:-4px 0 10px">数据存在本浏览器里，换设备或清缓存会丢。建议每周导出一次。</p>'+
      '<div style="display:flex;gap:8px;flex-wrap:wrap">'+
        '<button class="btn small" id="export-backup" type="button">导出备份</button>'+
        '<label class="btn small ghost" style="cursor:pointer">导入备份<input type="file" accept="application/json" id="import-backup" hidden></label>'+
      '</div>'+
      '<div id="backup-out"></div>'+
    '</div>';

  /* ===== 事件 ===== */
  document.getElementById('date-picker').addEventListener('change', function(e){
    state.currentDate = e.target.value || tomorrowStr();
    saveStore(); renderAdmin();
  });
  document.getElementById('set-tomorrow').addEventListener('click', function(){
    state.currentDate = tomorrowStr(); saveStore(); renderAdmin();
  });
  document.getElementById('clear-day').addEventListener('click', function(){
    if(!confirm('清除 '+date+' 的所有填写？')) return;
    if(state.records[date]) state.records[date].entries = {};
    saveStore(); renderAdmin();
  });
  main.querySelectorAll('[data-edit-entry]').forEach(function(btn){
    btn.addEventListener('click', function(){ openEntryEditor(btn.dataset.editEntry); });
  });

  main.querySelectorAll('[data-copy-url]').forEach(function(btn){
    btn.addEventListener('click', async function(){
      var ok = await copyText(btn.dataset.copyUrl);
      var out = document.getElementById('link-out');
      if(!out) return;
      if(ok) out.innerHTML = '<div class="toast">✅ 已复制：'+esc(btn.dataset.copyUrl)+'</div>';
      else out.innerHTML = '<div class="link-box">'+esc(btn.dataset.copyUrl)+'</div><p class="muted">复制失败，请手动选中复制</p>';
    });
  });

  var archiveBtn = document.getElementById('archive-day');
  if(archiveBtn) archiveBtn.addEventListener('click', function(){
    archiveCurrentDay();
    var out = document.getElementById('link-out');
    if(out) out.innerHTML = '<div class="toast">✅ 已归档 '+esc(state.currentDate)+' 的记录</div>';
    renderAdmin();
  });

  var ghSaveBtn = document.getElementById('gh-save');
  if(ghSaveBtn) ghSaveBtn.addEventListener('click', async function(){
    var tk = (document.getElementById('gh-token').value||'').trim();
    var rp = (document.getElementById('gh-repo').value||'').trim();
    if(!tk && !ghHasToken()){ alert('请先把 GitHub 令牌粘贴到输入框'); return; }
    var patch = {};
    if(tk) patch.token = tk;
    if(rp) patch.repo = rp;
    ghSaveCfg(patch);
    ghSaveBtn.disabled = true;
    ghSaveBtn.textContent = '连接中…';
    var res = await pullCloud();
    if(res === 'error'){
      alert('连不上云端：'+(syncInfo.msg||'请检查令牌与仓库名'));
    } else {
      await pushNow();
      alert('已连接云端并完成同步');
    }
    ghSaveBtn.disabled = false;
    ghSaveBtn.textContent = '保存并同步';
    renderAdmin();
  });

  main.querySelectorAll('[data-pname]').forEach(function(inp){
    inp.addEventListener('input', function(){
      var p = state.people.find(function(x){return x.id===inp.dataset.pname;});
      if(p){ p.name = inp.value.trim()||'未命名'; saveStore(); }
    });
  });
  main.querySelectorAll('[data-pgender]').forEach(function(sel){
    sel.addEventListener('change', function(){
      var p = state.people.find(function(x){return x.id===sel.dataset.pgender;});
      if(p){ p.gender = sel.value||'other'; saveStore(); renderAdmin(); }
    });
  });
  main.querySelectorAll('[data-del-person]').forEach(function(btn){
    btn.addEventListener('click', function(){
      if(!confirm('删除该就餐者？')) return;
      var id = btn.dataset.delPerson;
      state.people = state.people.filter(function(p){return p.id!==id;});
      Object.keys(state.records).forEach(function(d){
        if(state.records[d] && state.records[d].entries) delete state.records[d].entries[id];
      });
      saveStore(); renderAdmin();
    });
  });
  document.getElementById('add-person').addEventListener('click', function(){
    state.people.push({
      id: 'p'+Date.now()+Math.random().toString(36).slice(2,6),
      name: '新就餐者', gender:'other', defaultPrefs:[]
    });
    saveStore(); renderAdmin();
  });

  main.querySelectorAll('[data-fname]').forEach(function(inp){
    inp.addEventListener('input', function(){
      var f = state.foods.find(function(x){return x.id===inp.dataset.fname;});
      if(f){ f.name = inp.value.trim()||'未命名'; saveStore(); }
    });
  });
  main.querySelectorAll('[data-fbrand]').forEach(function(inp){
    inp.addEventListener('input', function(){
      var f = state.foods.find(function(x){return x.id===inp.dataset.fbrand;});
      if(f){ f.brand = inp.value.trim()||'自制'; saveStore(); }
    });
  });
  main.querySelectorAll('[data-fcategory]').forEach(function(sel){
    sel.addEventListener('change', function(){
      var f = state.foods.find(function(x){return x.id===sel.dataset.fcategory;});
      if(f){ f.category = sel.value||'包子类'; saveStore(); }
    });
  });
  main.querySelectorAll('[data-fsat]').forEach(function(inp){
    inp.addEventListener('input', function(){
      var f = state.foods.find(function(x){return x.id===inp.dataset.fsat;});
      if(f){
        var v = parseFloat(inp.value);
        f.satiety = (isFinite(v) && v>=0) ? v : 0;
        saveStore();
      }
    });
  });
  main.querySelectorAll('[data-del-food]').forEach(function(btn){
    btn.addEventListener('click', function(){
      if(!confirm('删除该食物？')) return;
      var id = btn.dataset.delFood;
      state.foods = state.foods.filter(function(f){return f.id!==id;});
      state.people.forEach(function(p){
        p.defaultPrefs = (p.defaultPrefs||[]).filter(function(x){return x!==id;});
      });
      Object.keys(state.records).forEach(function(d){
        var r = state.records[d];
        if(r && r.entries){
          Object.keys(r.entries).forEach(function(pid){
            var e = r.entries[pid];
            if(e && Array.isArray(e.prefs)) e.prefs = e.prefs.filter(function(x){return x!==id;});
          });
        }
      });
      state.history.forEach(function(h){
        h.people.forEach(function(pp){
          pp.prefs = (pp.prefs||[]).filter(function(x){return x!==id;});
          pp.prefsNames = (pp.prefsNames||[]).filter(function(n){
            return state.foods.some(function(f){return f.name===n;});
          });
        });
      });
      saveStore(); renderAdmin();
    });
  });
  document.getElementById('add-food').addEventListener('click', function(){
    state.foods.push({
      id: 'f'+Date.now()+Math.random().toString(36).slice(2,6),
      name: '新食物', brand:'自制', category:'包子类', satiety:1
    });
    saveStore(); renderAdmin();
  });

  main.querySelectorAll('[data-view-history]').forEach(function(btn){
    btn.addEventListener('click', function(){ showHistoryDetail(btn.dataset.viewHistory); });
  });
  main.querySelectorAll('[data-del-history]').forEach(function(btn){
    btn.addEventListener('click', function(){
      if(!confirm('删除这条历史记录？')) return;
      var id = btn.dataset.delHistory;
      state.history = state.history.filter(function(h){return h.id!==id;});
      saveStore(); renderAdmin();
    });
  });

  document.getElementById('export-backup').addEventListener('click', function(){
    try{
      var data = {
        foods: state.foods, people: state.people,
        currentDate: state.currentDate, records: state.records, history: state.history
      };
      var blob = new Blob([JSON.stringify(data, null, 2)], {type:'application/json'});
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = '早餐分配备份-'+new Date().toISOString().slice(0,10)+'.json';
      a.click();
      setTimeout(function(){ URL.revokeObjectURL(a.href); }, 1000);
      var out = document.getElementById('backup-out');
      if(out) out.innerHTML = '<div class="toast">✅ 备份文件已下载</div>';
    }catch(e){ alert('导出失败：'+(e&&e.message?e.message:'未知错误')); }
  });
  document.getElementById('import-backup').addEventListener('change', function(e){
    var file = e.target.files && e.target.files[0];
    if(!file) return;
    var reader = new FileReader();
    reader.onload = function(){
      try{
        var d = JSON.parse(reader.result);
        if(!d || !Array.isArray(d.foods) || !Array.isArray(d.people)) throw new Error('格式不对');
        state.foods = d.foods.map(normalizeFood);
        state.people = d.people.map(normalizePerson);
        state.currentDate = d.currentDate || tomorrowStr();
        state.records = d.records || {};
        state.history = Array.isArray(d.history) ? d.history.map(normalizeHistory) : [];
        saveStore(); renderAdmin();
        alert('备份已导入');
      }catch(err){ alert('备份文件格式不对'); }
    };
    reader.onerror = function(){ alert('读取文件失败'); };
    reader.readAsText(file);
  });
}

function openEntryEditor(pid){
  var p = state.people.find(function(x){return x.id===pid;});
  if(!p) return;
  var rec = ensureRecord(state.currentDate);
  var e = rec.entries[pid] || {appetite:3, prefs:[], updatedAt:null};
  var fixed = sumSat(e.prefs, state.foods);
  var remaining = (Number(e.appetite)||0) - fixed;
  var old = document.getElementById('entry-editor');
  if(old) old.remove();

  var groups = {};
  state.foods.forEach(function(f){
    if(!groups[f.category]) groups[f.category]=[];
    groups[f.category].push(f);
  });
  var order = FOOD_CATEGORIES.concat(Object.keys(groups).filter(function(c){
    return FOOD_CATEGORIES.indexOf(c)<0;
  }));
  var foodsHtml = '';
  order.forEach(function(cat){
    if(!groups[cat]) return;
    foodsHtml += '<div class="food-group-title">'+esc(cat)+'</div>'+
      '<div class="food-grid">'+
        groups[cat].map(function(f){
          return '<button class="food-chip '+(e.prefs.indexOf(f.id)>=0?'have':'miss')+'" data-edit-food="'+f.id+'" type="button">'+
            '<span class="food-name">'+esc(f.name)+'</span>'+
            '<span class="food-sat">'+esc(f.brand)+' · '+fmt(f.satiety)+'</span>'+
          '</button>';
        }).join('')+
      '</div>';
  });

  var modalHtml = '<div class="card" id="entry-editor" style="border:2px solid var(--primary);background:rgba(255,255,255,.94)">'+
    '<h2>编辑 '+esc(p.name)+'</h2>'+
    '<div class="person-head">'+
      '<div class="person-title">'+
        '<span class="pick-avatar">'+genderEmoji(p.gender)+'</span>'+
        '<b>'+esc(p.name)+'</b>'+
      '</div>'+
      '<div class="appetite-box">'+
        '<label>胃口</label>'+
        '<input type="number" step="0.5" min="0" id="edit-appetite" value="'+fmt(e.appetite)+'">'+
      '</div>'+
    '</div>'+
    '<div class="person-meta">固定 '+fmt(fixed)+' · 剩余 <b id="edit-remaining" class="'+(remaining<0?'warn':'ok')+'">'+fmt(remaining)+'</b></div>'+
    foodsHtml+
    '<div style="display:flex;gap:8px;margin-top:12px">'+
      '<button class="btn" id="edit-save" type="button">保存</button>'+
      '<button class="btn ghost" id="edit-cancel" type="button">取消</button>'+
    '</div>'+
  '</div>';
  var mainEl = document.getElementById('main');
  if(!mainEl) return;
  var wrap = document.createElement('div');
  wrap.innerHTML = modalHtml;
  var modal = wrap.firstElementChild;
  mainEl.prepend(modal);
  var prefs = new Set(e.prefs||[]);
  var appetiteInput = document.getElementById('edit-appetite');
  var remainingEl = document.getElementById('edit-remaining');
  function updateRemaining(){
    var ap = parseFloat(appetiteInput.value)||0;
    var fx = sumSat(Array.from(prefs), state.foods);
    var rem = ap - fx;
    remainingEl.textContent = fmt(rem);
    remainingEl.className = rem<0?'warn':'ok';
  }
  modal.querySelectorAll('[data-edit-food]').forEach(function(chip){
    chip.addEventListener('click', function(){
      var id = chip.dataset.editFood;
      if(prefs.has(id)) prefs.delete(id); else prefs.add(id);
      chip.classList.toggle('have');
      chip.classList.toggle('miss');
      updateRemaining();
    });
  });
  appetiteInput.addEventListener('input', updateRemaining);
  document.getElementById('edit-save').addEventListener('click', function(){
    e.appetite = parseFloat(appetiteInput.value)||0;
    e.prefs = Array.from(prefs);
    e.updatedAt = Date.now();
    rec.entries[pid] = e;
    saveStore(); modal.remove(); renderAdmin();
  });
  document.getElementById('edit-cancel').addEventListener('click', function(){ modal.remove(); });
}

/* ================= 邀请端 ================= */
function renderInvite(payload){
  document.body.classList.add('big-font');
  document.getElementById('mode-sub').textContent = '邀请填写端';
  setSideRails(true);
  var main = document.getElementById('main');
  if(!main) return;
  var selected = null;

  function render(){
    main.innerHTML = ''+
      '<div class="card hero">'+
        '<h2>☀️ 先选日期，再填胃口</h2>'+
        '<div style="display:flex;align-items:center;gap:9px;flex-wrap:wrap">'+
          '<input type="date" class="date-input" id="inv-date" value="'+esc(payload.date)+'">'+
        '</div>'+
        '<p class="muted" style="margin:8px 0 0">点一下你的名字，再填胃口和固定会吃的。</p>'+
      '</div>'+
      '<div class="card">'+
        '<h2>👤 选择身份</h2>'+
        payload.people.map(function(p){
          return '<div class="person-pick '+(selected===p.id?'on':'')+'" data-pick="'+p.id+'">'+
            '<span class="pick-avatar">'+genderEmoji(p.gender)+'</span>'+
            '<span class="person-name">'+esc(p.name)+'</span>'+
          '</div>';
        }).join('')+
      '</div>'+
      (selected ? renderInviteForm(payload, selected) : '');
    main.querySelectorAll('[data-pick]').forEach(function(el){
      el.addEventListener('click', function(){ selected = el.dataset.pick; render(); });
    });
    var invDateEl = document.getElementById('inv-date');
    if(invDateEl) invDateEl.addEventListener('change', function(){
      payload.date = invDateEl.value || payload.date;
      selected = null;
      render();
    });
    if(selected) bindInviteForm(payload, selected);
  }
  render();
}
function renderInviteForm(payload, pid){
  var p = payload.people.find(function(x){return x.id===pid;});
  if(!p) return '';
  var foodList = payload.foods || [];
  var groups = {};
  foodList.forEach(function(f){
    var cat = f.category || '其他';
    if(!groups[cat]) groups[cat] = [];
    groups[cat].push(f);
  });
  var order = FOOD_CATEGORIES.concat(['其他']);
  var groupsHtml = '';
  order.forEach(function(cat){
    if(!groups[cat]) return;
    groupsHtml += '<div class="food-group-title">'+esc(cat)+'</div>'+
      '<div class="food-grid">'+
        groups[cat].map(function(f){
          return '<button class="food-chip" data-inv-food="'+f.id+'" type="button">'+
            '<span class="food-name">'+esc(f.name)+'</span>'+
            '<span class="food-sat">'+esc(f.brand)+' · 饱腹'+fmt(f.satiety)+'</span>'+
          '</button>';
        }).join('')+
      '</div>';
  });
  return '<div class="card">'+
    '<h2>✍️ '+esc(p.name)+' 的填写</h2>'+
    '<div class="person-head">'+
      '<div class="person-title">'+
        '<span class="pick-avatar">'+genderEmoji(p.gender)+'</span>'+
        '<b>'+esc(p.name)+'</b>'+
      '</div>'+
      '<div class="appetite-box">'+
        '<label>胃口</label>'+
        '<input type="number" step="0.5" min="0" id="inv-appetite" value="3">'+
      '</div>'+
    '</div>'+
    '<div class="person-meta">固定 <b id="inv-fixed">0</b> · 剩余 <b id="inv-remaining" class="ok">3</b></div>'+
    groupsHtml+
    '<div id="inv-basket-card" class="basket-card" style="margin-top:14px">'+
      '<h2>🧺 我的菜篮</h2>'+
      '<div class="basket-items" id="basketItems"><span class="muted">还没有选任何食物</span></div>'+
      '<button class="btn full hot" id="sendOrder" type="button">🚁 发送订单</button>'+
    '</div>'+
    '<div id="inv-out"></div>'+
  '</div>';
}
function bindInviteForm(payload, pid){
  var main = document.getElementById('main');
  if(!main) return;
  var p = payload.people.find(function(x){return x.id===pid;});
  if(!p) return;
  var foodList = payload.foods || [];
  var foodMap = {};
  foodList.forEach(function(f){ foodMap[f.id] = f; });
  var prefs = new Set();
  var appetiteInput = document.getElementById('inv-appetite');
  var fixedEl = document.getElementById('inv-fixed');
  var remainingEl = document.getElementById('inv-remaining');
  var basketEl = document.getElementById('basketItems');

  function updateMeta(){
    var ap = parseFloat(appetiteInput.value)||0;
    var fx = sumSat(Array.from(prefs), foodList);
    var rem = ap - fx;
    fixedEl.textContent = fmt(fx);
    remainingEl.textContent = fmt(rem);
    remainingEl.className = rem<0?'warn':'ok';
  }

  function updateBasket(){
    if(prefs.size === 0){
      basketEl.innerHTML = '<span class="muted">还没有选任何食物</span>';
      return;
    }
    var html = '';
    prefs.forEach(function(id){
      var f = foodMap[id];
      if(!f) return;
      html += '<span class="basket-item">'+foodEmoji(f)+' '+esc(f.name)+'</span>';
    });
    basketEl.innerHTML = html;
  }

  main.querySelectorAll('[data-inv-food]').forEach(function(chip){
    chip.addEventListener('click', function(){
      var id = chip.dataset.invFood;
      var f = foodMap[id];
      var device = cookDevice(f);
      var rect = chip.getBoundingClientRect();
      if(prefs.has(id)){ prefs.delete(id); chip.classList.remove('on'); }
      else{
        prefs.add(id);
        chip.classList.add('on');
        flyToDevice(foodEmoji(f), rect, device);
        popNum(1, device);
        triggerDeviceOpen(device);
      }
      updateMeta();
      updateBasket();
    });
  });
  appetiteInput.addEventListener('input', updateMeta);
  updateBasket();

  var sendBtn = document.getElementById('sendOrder');
  if(sendBtn) sendBtn.addEventListener('click', async function(){
    var ap = parseFloat(appetiteInput.value)||0;
    var prefsArr = Array.from(prefs);
    var data = {
      date: payload.date, personId: pid, name: p.name,
      gender: p.gender||'other', appetite: ap, prefs: prefsArr
    };
    var out = document.getElementById('inv-out');

    if(ghHasToken()){
      /* 有令牌：直接写云端，自动同步 */
      sendBtn.disabled = true;
      sendBtn.textContent = '⏳ 正在提交…';
      var rec = getRecord(payload.date);
      rec.entries[pid] = {appetite: ap, prefs: prefsArr, updatedAt: Date.now()};
      saveStore();
      var ok = await pushNow();
      sendBtn.disabled = false;
      sendBtn.textContent = '🚁 发送订单';
      if(ok){
        if(out) out.innerHTML = '<div class="toast">✅ 已提交到云端</div>';
        playDelivery(prefsArr, foodMap, null);
      } else {
        if(out) out.innerHTML = '<div class="banner">提交失败：'+esc(syncInfo.msg||'网络异常')+'，请再点一次「发送订单」重试。</div>';
      }
    } else {
      /* 没有令牌：退回旧方式，生成一条回传链接交给管理员导入 */
      var encoded = enc(data);
      if(!encoded){ alert('生成失败，请重试'); return; }
      var url = location.href.split('#')[0] + '#submit=' + encoded;
      copyText(url);
      playDelivery(prefsArr, foodMap, url);
    }
  });
}

/* ================= 直升机送餐动画 ================= */
function playDelivery(ids, foodMap, linkUrl){
  var stage = document.getElementById('deliveryStage');
  var heli = stage.querySelector('.heli');
  var door = stage.querySelector('.heli-door');
  var walker = stage.querySelector('.walker');
  var basket = stage.querySelector('.basket');
  var panel = stage.querySelector('.delivery-panel');
  var basketFood = stage.querySelector('.basket-food');

  /* 重置 */
  heli.style.transition = 'none';
  heli.style.transform = 'translate(560px,-260px)';
  door.style.transition = 'none';
  door.style.transform = 'rotate(0deg)';
  walker.style.display = 'none';
  walker.style.transition = 'none';
  walker.style.opacity = '1';
  walker.style.transform = 'translate(560px,502px)';
  walker.classList.remove('walking');
  basket.style.transition = 'none';
  basket.style.transform = 'translate(240px,500px)';
  basket.style.opacity = '1';
  panel.classList.remove('on');
  panel.innerHTML = '';

  /* 装菜篮 */
  basketFood.innerHTML = '';
  var idx = 0;
  ids.forEach(function(id){
    var f = foodMap[id];
    if(!f) return;
    var t = document.createElementNS('http://www.w3.org/2000/svg','text');
    t.setAttribute('x', -20 + (idx%3)*18);
    t.setAttribute('y', -4 - Math.floor(idx/3)*14);
    t.setAttribute('font-size', '15');
    t.textContent = foodEmoji(f);
    basketFood.appendChild(t);
    idx++;
  });

  stage.classList.add('on');
  void heli.getBoundingClientRect();

  setTimeout(function(){
    heli.style.transition = 'transform 2.6s cubic-bezier(.32,.04,.24,1)';
    heli.style.transform = 'translate(560px,458px)';
  }, 120);

  setTimeout(function(){
    door.style.transition = 'transform .6s cubic-bezier(.3,.9,.4,1)';
    door.style.transform = 'rotate(-62deg)';
  }, 2900);

  setTimeout(function(){
    walker.style.display = '';
    walker.style.transition = 'none';
    walker.style.transform = 'translate(516px,502px)';
    walker.style.opacity = '1';
  }, 3500);

  setTimeout(function(){
    walker.classList.add('walking');
    walker.style.transition = 'transform 1.7s linear';
    walker.style.transform = 'translate(272px,502px)';
  }, 3700);

  setTimeout(function(){
    walker.classList.remove('walking');
    basket.style.transition = 'transform .45s cubic-bezier(.2,.9,.3,1)';
    basket.style.transform = 'translate(272px,452px)';
  }, 5550);

  setTimeout(function(){
    walker.classList.add('walking');
    walker.style.transition = 'transform 1.7s linear';
    walker.style.transform = 'translate(516px,502px)';
    basket.style.transition = 'transform 1.7s linear';
    basket.style.transform = 'translate(516px,452px)';
  }, 6100);

  setTimeout(function(){
    walker.classList.remove('walking');
    basket.style.transition = 'transform .7s cubic-bezier(.3,.9,.4,1), opacity .7s ease';
    basket.style.transform = 'translate(560px,436px) scale(.45)';
    basket.style.opacity = '0';
  }, 7950);

  setTimeout(function(){
    walker.style.transition = 'opacity .5s ease';
    walker.style.opacity = '0';
  }, 8300);

  setTimeout(function(){
    door.style.transition = 'transform .55s cubic-bezier(.3,.9,.4,1)';
    door.style.transform = 'rotate(0deg)';
  }, 8900);

  setTimeout(function(){
    heli.style.transition = 'transform 2.6s cubic-bezier(.3,.05,.3,1)';
    heli.style.transform = 'translate(560px,-300px)';
  }, 9700);

  setTimeout(function(){
    panel.innerHTML = '<div class="delivery-status">🚁 打包递送运送中…</div>';
    panel.classList.add('on');
  }, 10800);

  setTimeout(function(){
    if(linkUrl){
      panel.innerHTML =
        '<div class="delivery-status">🚁 打包递送运送中…</div>'+
        '<div class="delivery-link-tip">请帮忙把这份订单寄送出去～</div>'+
        '<div class="delivery-link-box">'+esc(linkUrl)+'</div>'+
        '<button class="btn full" id="copyDeliveryLink" type="button">📋 复制链接</button>';
      var btn = document.getElementById('copyDeliveryLink');
      if(btn) btn.addEventListener('click', async function(){
        var ok = await copyText(linkUrl);
        btn.textContent = ok ? '✅ 已复制链接' : '复制失败，请手动长按';
      });
    } else {
      panel.innerHTML =
        '<div class="delivery-status">✅ 订单已送到云端厨房</div>'+
        '<div class="delivery-link-tip">厨师那边刷新一下就能看到你的胃口和选择，不用再发链接啦～</div>';
    }
  }, 12000);
}

/* ================= 厨师端 ================= */
function renderSummaryBlock(title, gender, items, foods, isTotal){
  var list = foods.filter(function(f){ return (items[f.id]||0) > 0; });
  var iconHtml = gender ? '<span style="font-size:12px">'+genderEmoji(gender)+'</span>' : '';
  return '<div class="summary-block '+(isTotal?'total':'')+'">'+
    '<h3>'+iconHtml+esc(title)+'</h3>'+
    (list.length
      ? list.map(function(f){
          return '<div class="summary-item">'+
            '<span>'+esc(f.name)+'</span>'+
            '<b class="summary-count">×'+items[f.id]+'</b>'+
          '</div>';
        }).join('')
      : '<p class="muted">暂无</p>')+
  '</div>';
}

function renderChef(payload){
  document.body.classList.add('big-font');
  document.getElementById('mode-sub').textContent = '厨师端';
  setSideRails(true);
  var main = document.getElementById('main');
  if(!main) return;

  var foodMap = {};
  payload.foods.forEach(function(f){ foodMap[f.id] = f; });

  var chefKey = 'bf-chef-' + payload.date;
  var chef = {avail: [], picks: {}, assigns: {}};
  try{
    var raw = localStorage.getItem(chefKey);
    if(raw){
      var d = JSON.parse(raw);
      if(d && Array.isArray(d.avail)){
        chef.avail = d.avail.filter(function(id){ return !!foodMap[id]; });
      }
      if(d && d.picks && typeof d.picks==='object') chef.picks = d.picks;
      if(d && d.assigns && typeof d.assigns==='object') chef.assigns = d.assigns;
    }
  }catch(e){}

  var availSet = new Set(chef.avail);

  function saveChef(){
    try{
      localStorage.setItem(chefKey, JSON.stringify({
        avail: Array.from(availSet),
        picks: chef.picks,
        assigns: chef.assigns
      }));
    }catch(e){}
  }

  function render(){
    var availFoods = payload.foods.filter(function(f){ return availSet.has(f.id); });

    var results = payload.entries.map(function(e){
      var prefsF = (e.prefs||[]).map(function(id){ return foodMap[id]; }).filter(Boolean);
      var fixedHave = prefsF.filter(function(f){ return availSet.has(f.id); });
      var fixedMiss = prefsF.filter(function(f){ return !availSet.has(f.id); });
      var fixedSat = 0;
      fixedHave.forEach(function(f){ fixedSat += Number(f.satiety)||0; });

      var manual = chef.assigns[e.personId] || {};
      var manualItems = Object.keys(manual).map(function(id){
        var f = foodMap[id];
        return f ? {food: f, count: manual[id]} : null;
      }).filter(Boolean).filter(function(x){ return availSet.has(x.food.id); });
      var manualSat = 0;
      manualItems.forEach(function(x){ manualSat += (Number(x.food.satiety)||0) * x.count; });

      var assigned = fixedSat + manualSat;
      var remaining = (Number(e.appetite)||0) - assigned;
      var status = fullnessStatus(assigned, e.appetite);

      return {
        e: e, fixedHave: fixedHave, fixedMiss: fixedMiss, fixedSat: fixedSat,
        manualItems: manualItems, manualSat: manualSat,
        assigned: assigned, remaining: remaining, status: status
      };
    });

    var chefItems = {};
    Object.keys(chef.picks).forEach(function(id){
      var c = Number(chef.picks[id]) || 0;
      if(c > 0 && availSet.has(id)) chefItems[id] = c;
    });

    var total = {};
    results.forEach(function(r){
      r.fixedHave.forEach(function(f){ total[f.id] = (total[f.id]||0) + 1; });
      r.manualItems.forEach(function(x){ total[x.food.id] = (total[x.food.id]||0) + x.count; });
    });
    Object.keys(chefItems).forEach(function(id){
      total[id] = (total[id]||0) + chefItems[id];
    });

    var groups = {};
    payload.foods.forEach(function(f){
      (groups[f.category] = groups[f.category]||[]).push(f);
    });
    var order = FOOD_CATEGORIES.concat(Object.keys(groups).filter(function(c){
      return FOOD_CATEGORIES.indexOf(c)<0;
    }));

    var foodsHtml = '';
    order.forEach(function(cat){
      if(!groups[cat]) return;
      var list = groups[cat];
      foodsHtml += '<div class="food-group-title">'+esc(cat)+'<span class="food-group-count">（'+list.length+'种）</span></div>';
      foodsHtml += '<div class="food-grid">' + list.map(function(f){
        var isAvail = availSet.has(f.id);
        var isPin = payload.entries.some(function(e){ return (e.prefs||[]).indexOf(f.id) >= 0; });
        return '<button class="food-chip '+(isAvail?'have':'miss')+' '+(isPin?'pin':'')+'" data-food="'+f.id+'" type="button">'+
          '<span class="food-name">'+esc(f.name)+'</span>'+
          '<span class="food-sat">'+esc(f.brand)+' · '+fmt(f.satiety)+'</span>'+
        '</button>';
      }).join('') + '</div>';
    });

    var picksHtml = '';
    if(availFoods.length === 0){
      picksHtml = '<p class="muted">请先勾选今天有的食物</p>';
    } else {
      picksHtml = availFoods.map(function(f){
        var c = Number(chef.picks[f.id]) || 0;
        return '<div class="pick-row">'+
          '<div><div class="pick-name">'+esc(f.name)+'</div><div class="muted">'+esc(f.brand)+' · '+fmt(f.satiety)+'</div></div>'+
          '<div class="stepper">'+
            '<button type="button" data-pminus="'+f.id+'">−</button>'+
            '<span class="count">'+c+'</span>'+
            '<button type="button" data-pplus="'+f.id+'">+</button>'+
          '</div>'+
        '</div>';
      }).join('');
    }

    var personsHtml = results.map(function(r){
      var pct = Math.min(1, Math.max(0, r.assigned / Math.max(r.e.appetite, 0.1)));
      var emoji = genderEmoji(r.e.gender);

      var fixTags = '';
      if(r.fixedHave.length || r.fixedMiss.length){
        fixTags += '<div class="fix-line">固定：';
        r.fixedHave.forEach(function(f){ fixTags += '<span class="fix-tag have">'+esc(f.name)+' ✓</span>'; });
        r.fixedMiss.forEach(function(f){ fixTags += '<span class="fix-tag miss">'+esc(f.name)+' 缺</span>'; });
        fixTags += '</div>';
      }

      var allocHtml = '';
      if(availFoods.length === 0){
        allocHtml = '<div class="alloc-empty">今天还没有勾选任何食物</div>';
      } else {
        allocHtml = '<div class="alloc-grid">' + availFoods.map(function(f){
          var c = (chef.assigns[r.e.personId] && chef.assigns[r.e.personId][f.id]) || 0;
          return '<div class="alloc-chip '+(c>0?'on':'')+'" data-alloc-person="'+r.e.personId+'" data-alloc-food="'+f.id+'">'+
            '<span class="alloc-name">'+esc(f.name)+'</span>'+
            (c>0 ? '<span class="alloc-count">×'+c+'</span>' : '')+
            (c>0 ? '<button class="alloc-minus" data-alloc-minus="'+r.e.personId+'" data-alloc-minus-food="'+f.id+'" type="button">−</button>' : '')+
          '</div>';
        }).join('') + '</div>';
      }

      var clearBtn = (chef.assigns[r.e.personId] && Object.keys(chef.assigns[r.e.personId]).length > 0)
        ? '<button class="btn small red" data-clear="'+r.e.personId+'" type="button">清空</button>'
        : '';

      return '<div class="person-block '+r.status.key+'" data-person="'+r.e.personId+'">'+
        '<div class="person-head">'+
          '<div class="person-figure">'+
            '<div class="figure-head">'+emoji+'</div>'+
            '<div class="figure-body">'+
              '<div class="figure-fill '+r.status.key+'" style="height:'+(pct*100).toFixed(1)+'%"></div>'+
            '</div>'+
          '</div>'+
          '<div class="person-info">'+
            '<div class="person-name">'+esc(r.e.name)+'</div>'+
            '<div class="person-meta">胃口 '+fmt(r.e.appetite)+' · 已分 '+fmt(r.assigned)+' · 固定 '+fmt(r.fixedSat)+' · 手动 '+fmt(r.manualSat)+'</div>'+
            '<div class="fullness-text '+r.status.key+'">'+esc(r.status.text)+'</div>'+
          '</div>'+
        '</div>'+
        fixTags+
        '<div class="alloc-title">'+
          '<span>点食物加一份，点 − 减一份</span>'+
          clearBtn+
        '</div>'+
        allocHtml+
      '</div>';
    }).join('');

    var summaryHtml = '';
    results.forEach(function(r){
      var items = {};
      r.fixedHave.forEach(function(f){ items[f.id] = (items[f.id]||0) + 1; });
      r.manualItems.forEach(function(x){ items[x.food.id] = (items[x.food.id]||0) + x.count; });
      summaryHtml += renderSummaryBlock(r.e.name, r.e.gender, items, payload.foods, false);
    });
    summaryHtml += renderSummaryBlock('👨‍🍳 厨师', null, chefItems, payload.foods, false);
    summaryHtml += renderSummaryBlock('🍽️ 总计', null, total, payload.foods, true);

    var allOn = availSet.size === payload.foods.length && payload.foods.length > 0;

    main.innerHTML = ''+
      '<div class="card hero" style="text-align:center">'+
        '<div class="big-date">☀️ '+esc(payload.date)+'<span class="date-badge">早餐</span></div>'+
        '<p class="muted" style="margin:6px 0 0">勾选今天有的食物，再给每个人手动加</p>'+
      '</div>'+
      '<div class="card">'+
        '<h2 style="justify-content:space-between">'+
          '<span>📦 今天有的食物 <span class="muted">（已选 '+availSet.size+'/'+payload.foods.length+'）</span></span>'+
          '<button class="btn small ghost" id="btn-all" type="button">'+(allOn?'全不选':'全选')+'</button>'+
        '</h2>'+
        (availSet.size===0 ? '<div class="hint">还没有勾选任何食物，点卡片切换。固定菜没勾选会标红。</div>' : '')+
        foodsHtml+
      '</div>'+
      '<div class="card">'+
        '<h2>👨‍🍳 厨师自选</h2>'+
        picksHtml+
      '</div>'+
      '<div class="card">'+
        '<h2>🍽️ 就餐者分配</h2>'+
        personsHtml+
      '</div>'+
      '<div class="card">'+
        '<h2>📋 总计清单</h2>'+
        summaryHtml+
      '</div>'+
      '<button class="btn full hot" id="startCook" type="button">🔥 开始烧制</button>';

    /* ===== 事件绑定 ===== */
    main.querySelectorAll('[data-food]').forEach(function(btn){
      btn.addEventListener('click', function(){
        var id = btn.dataset.food;
        if(availSet.has(id)){
          availSet.delete(id);
          delete chef.picks[id];
        } else {
          availSet.add(id);
        }
        Object.keys(chef.assigns).forEach(function(pid){
          var m = chef.assigns[pid];
          Object.keys(m).forEach(function(fid){
            if(!availSet.has(fid)) delete m[fid];
          });
          if(Object.keys(m).length === 0) delete chef.assigns[pid];
        });
        saveChef();
        render();
      });
    });
    var allBtn = document.getElementById('btn-all');
    if(allBtn) allBtn.addEventListener('click', function(){
      if(allOn){
        availSet.clear();
        chef.picks = {};
        chef.assigns = {};
      } else {
        availSet = new Set(payload.foods.map(function(f){ return f.id; }));
      }
      saveChef();
      render();
    });

    main.querySelectorAll('[data-pplus]').forEach(function(btn){
      btn.addEventListener('click', function(){
        var id = btn.dataset.pplus;
        var f = foodMap[id];
        var device = cookDevice(f);
        var rect = btn.getBoundingClientRect();
        chef.picks[id] = (Number(chef.picks[id])||0) + 1;
        saveChef();
        render();
        flyToDevice(foodEmoji(f), rect, device);
        popNum(1, device);
        triggerDeviceOpen(device);
      });
    });
    main.querySelectorAll('[data-pminus]').forEach(function(btn){
      btn.addEventListener('click', function(){
        var id = btn.dataset.pminus;
        var cur = Number(chef.picks[id])||0;
        if(cur <= 0) return;
        var f = foodMap[id];
        var device = cookDevice(f);
        chef.picks[id] = cur - 1;
        if(chef.picks[id] === 0) delete chef.picks[id];
        saveChef();
        render();
        flyFromDevice(foodEmoji(f), device);
        popNum(-1, device);
        triggerDeviceOpen(device);
      });
    });

    main.querySelectorAll('[data-alloc-food]').forEach(function(chip){
      chip.addEventListener('click', function(e){
        if(e.target.closest && e.target.closest('[data-alloc-minus]')) return;
        var pid = chip.dataset.allocPerson;
        var fid = chip.dataset.allocFood;
        var f = foodMap[fid];
        var device = cookDevice(f);
        var rect = chip.getBoundingClientRect();
        if(!chef.assigns[pid]) chef.assigns[pid] = {};
        chef.assigns[pid][fid] = (chef.assigns[pid][fid]||0) + 1;
        saveChef();
        render();
        flyToDevice(foodEmoji(f), rect, device);
        popNum(1, device);
        triggerDeviceOpen(device);
      });
    });
    main.querySelectorAll('[data-alloc-minus]').forEach(function(btn){
      btn.addEventListener('click', function(e){
        e.stopPropagation();
        var pid = btn.dataset.allocMinus;
        var fid = btn.dataset.allocMinusFood;
        if(!chef.assigns[pid]) return;
        var f = foodMap[fid];
        var device = cookDevice(f);
        var cur = chef.assigns[pid][fid] || 0;
        if(cur <= 1){ delete chef.assigns[pid][fid]; }
        else { chef.assigns[pid][fid] = cur - 1; }
        if(Object.keys(chef.assigns[pid]).length === 0) delete chef.assigns[pid];
        saveChef();
        render();
        flyFromDevice(foodEmoji(f), device);
        popNum(-1, device);
        triggerDeviceOpen(device);
      });
    });
    main.querySelectorAll('[data-clear]').forEach(function(btn){
      btn.addEventListener('click', function(){
        var pid = btn.dataset.clear;
        delete chef.assigns[pid];
        saveChef();
        render();
      });
    });

    var startBtn = document.getElementById('startCook');
    if(startBtn) startBtn.addEventListener('click', function(){
      var list = Object.keys(total).map(function(id){
        return {food: foodMap[id], count: total[id]};
      }).filter(function(x){ return x.food && x.count > 0; });
      showCookStage(list, payload.foods);
    });
  }

  render();
}

/* ================= 烧制舞台 ================= */
function showCookStage(items, allFoods){
  var stage = document.getElementById('cookStage');
  var scene = document.getElementById('cookScene');
  var panel = document.getElementById('cookPanel');

  if(items.length === 0){
    alert('还没有任何要烧的东西');
    return;
  }

  scene.innerHTML = '';

  /* 厨师 */
  var chefDiv = document.createElement('div');
  chefDiv.className = 'cook-chef';
  var chefSvg = document.querySelector('#sideLeft .rail-chef svg');
  if(chefSvg) chefDiv.appendChild(chefSvg.cloneNode(true));
  scene.appendChild(chefDiv);

  /* 设备 */
  var devsDiv = document.createElement('div');
  devsDiv.className = 'cook-devices';
  ['steam','pot','oven'].forEach(function(dv){
    var src = document.querySelector('#sideRight .device[data-device="'+dv+'"]');
    if(!src) return;
    var clone = src.cloneNode(true);
    clone.classList.remove('open-trigger');
    devsDiv.appendChild(clone);
  });
  scene.appendChild(devsDiv);

  /* 冒出食物 */
  items.forEach(function(it, i){
    var el = document.createElement('div');
    el.className = 'cook-food';
    el.textContent = foodEmoji(it.food);
    el.style.left = (8 + (i % 6) * 15) + '%';
    el.style.animationDelay = (i * 0.16) + 's';
    scene.appendChild(el);
  });

  /* 面板 */
  var html = '<h3>🔥 需要烧制</h3>';
  items.forEach(function(it, i){
    html += '<div class="cook-item" style="animation-delay:'+(0.45 + i*0.08)+'s">'+
      '<span class="ci-emoji">'+foodEmoji(it.food)+'</span>'+
      '<span class="ci-name">'+esc(it.food.name)+'</span>'+
      '<span class="ci-count">×'+it.count+'</span>'+
    '</div>';
  });
  html += '<button class="btn ghost cook-close" id="cookClose" type="button">收起</button>';
  panel.innerHTML = html;

  stage.classList.add('on');

  var closeBtn = document.getElementById('cookClose');
  if(closeBtn) closeBtn.addEventListener('click', function(){
    stage.classList.remove('on');
  });

  /* 设备开盖动画 */
  setTimeout(function(){
    scene.querySelectorAll('.device').forEach(function(d, i){
      setTimeout(function(){ d.classList.add('open-trigger'); }, i * 200);
    });
  }, 700);
}

/* ================= 启动（改造版：三端统一从云端取数据） ================= */
var CUR_ROLE = 'admin';

function detectMode(){
  var h = location.hash.slice(1);
  if(h.indexOf('invite=')===0) return {mode:'invite', data:h.slice(7), legacy:true};
  if(h.indexOf('chef=')===0) return {mode:'chef', data:h.slice(5), legacy:true};
  if(h.indexOf('submit=')===0) return {mode:'submit', data:h.slice(7), legacy:true};
  var r = (window.APP_ROLE||'admin').toLowerCase();
  if(['admin','invite','chef'].indexOf(r)<0) r = 'admin';
  return {mode:r};
}

function plainFoods(){
  return state.foods.map(function(f){
    return {id:f.id, name:f.name, brand:f.brand, category:f.category, satiety:f.satiety};
  });
}
function invitePayload(date){
  return {
    date: date,
    people: state.people.map(function(p){ return {id:p.id, name:p.name, gender:p.gender}; }),
    foods: plainFoods()
  };
}
function chefPayload(date){
  var rec = ensureRecord(date);
  return {
    date: date,
    foods: plainFoods(),
    entries: state.people.map(function(p){
      var e = rec.entries[p.id] || {appetite:3, prefs:[]};
      return {
        personId: p.id, name: p.name, gender: p.gender||'other',
        appetite: e.appetite, prefs: e.prefs || []
      };
    })
  };
}
function rerenderRole(role){
  if(role === 'chef'){ renderChef(chefPayload(state.currentDate || tomorrowStr())); return; }
  if(role === 'invite'){ renderInvite(invitePayload(state.currentDate || tomorrowStr())); return; }
  renderAdmin();
}

function handleSubmit(data){
  if(!data || !data.date || !data.personId){
    document.getElementById('main').innerHTML = '<div class="card"><p class="muted">回传数据不完整</p></div>';
    return;
  }
  var rec = getRecord(data.date);
  rec.entries[data.personId] = {
    appetite: Number(data.appetite)||0,
    prefs: Array.isArray(data.prefs) ? data.prefs : [],
    updatedAt: Date.now()
  };
  saveStore();
  try{ history.replaceState(null, '', location.pathname+location.search); }catch(e){}
  renderAdmin();
  if(ghHasToken()) pushNow();
  setTimeout(function(){ alert('已导入 '+(data.name||'')+' 的填写'); }, 150);
}

async function init(){
  loadStore();                       /* 先用本地缓存渲染，秒开 */
  var m = detectMode();

  /* —— 兼容旧的编码链接（已经发出去的 #invite= / #chef= / #submit= 还能用） —— */
  if(m.legacy && m.mode === 'invite'){
    var p1 = dec(m.data);
    if(!p1 || !p1.people){ document.getElementById('main').innerHTML = '<div class="card"><p class="muted">邀请链接无效或已损坏</p></div>'; return; }
    if(!p1.foods) p1.foods = plainFoods();
    mountToolbar('invite'); CUR_ROLE = 'invite';
    await pullCloud();
    renderInvite(p1);
    return;
  }
  if(m.legacy && m.mode === 'chef'){
    var p2 = dec(m.data);
    if(!p2 || !Array.isArray(p2.foods) || !Array.isArray(p2.entries)){ document.getElementById('main').innerHTML = '<div class="card"><p class="muted">厨师链接无效或已损坏</p></div>'; return; }
    mountToolbar('chef'); CUR_ROLE = 'chef';
    renderChef(p2);
    return;
  }
  if(m.mode === 'submit'){
    CUR_ROLE = 'admin';
    mountToolbar('admin');
    handleSubmit(dec(m.data));
    return;
  }

  /* —— 新的固定网址模式 —— */
  CUR_ROLE = m.mode;
  mountToolbar(CUR_ROLE);

  if(CUR_ROLE === 'admin'){
    renderAdmin();                   /* 管理员端：先用本地缓存秒出界面 */
    var res = await pullCloud();     /* 再拉云端最新覆盖 */
    if(res === 'empty' && ghHasToken()){
      await pushNow();               /* 云端还没数据：把本地初始数据推上去 */
    }
    renderAdmin();                   /* 用云端数据重绘 */
  } else {
    /* 填写端/厨师端：先拉云端，再一次性渲染（避免把手填的内容冲掉） */
    await pullCloud();
    rerenderRole(CUR_ROLE);
  }
}

window.addEventListener('hashchange', function(){ location.reload(); });
init();
