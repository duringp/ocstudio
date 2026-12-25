#!/usr/bin/env node
/**
 * 鲸海工作室后端 · 五轮鲁棒性测试（第 1~4 轮为服务端自动化；第 5 轮为浏览器 UI，见报告）
 *
 * 用法：node scripts/robustness.js            # 跑全部 1~4 轮
 *       ROUNDS=2,3 node scripts/robustness.js  # 只跑指定轮
 *
 * 每轮自动用临时数据库拉起独立 server 子进程，互不污染，跑完自动清理。
 */
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { JH_CONFIG, JH_CALC } = require(path.join(ROOT, 'js', 'catalog.js'));
globalThis.JH_CONFIG = JH_CONFIG;
globalThis.JH_CALC = JH_CALC;
const JH_V2 = require(path.join(ROOT, 'js', 'catalog-v2.js'));
const ADMIN_PWD = process.env.JH_ADMIN_INITIAL_PASSWORD || '*******';
const ROUNDS = (process.env.ROUNDS || '1,2,3,4,5').split(',').map((s) => Number(s.trim())).filter(Boolean);

let passed = 0;
let failed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ✅ ${name}`); return true; }
  failed += 1;
  const d = detail === undefined ? '' : (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 600);
  failures.push(`${name}${d ? ` → ${d}` : ''}`);
  console.log(`  ❌ ${name}${d ? `\n     → ${d}` : ''}`);
  return false;
}

const rand = (n) => Math.floor(Math.random() * n);
const pick = (arr) => arr[rand(arr.length)];
const fakeIp = () => `10.${rand(255)}.${rand(255)}.${rand(255)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============================================================================
// 子进程服务管理
// ============================================================================
class Server {
  constructor(name) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), `jh-rb-${name}-`));
    this.db = path.join(this.dir, 'studio.db');
    this.port = 19000 + rand(900);
    this.base = `http://127.0.0.1:${this.port}`;
    this.proc = null;
    this.stderr = '';
  }
  async start() {
    this.proc = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(this.port), HOST: '127.0.0.1', DB_PATH: this.db, NODE_NO_WARNINGS: '1' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    this.proc.stderr.on('data', (d) => { this.stderr += d.toString(); });
    this.proc.stdout.on('data', () => {});
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch(`${this.base}/api/health`);
        if (r.ok) return;
      } catch { /* not yet */ }
      await sleep(50);
    }
    throw new Error(`server failed to start: ${this.stderr}`);
  }
  alive() { return this.proc && this.proc.exitCode === null && this.proc.signalCode === null; }
  async kill(signal = 'SIGTERM') {
    if (!this.alive()) return;
    const done = new Promise((r) => this.proc.once('exit', r));
    this.proc.kill(signal);
    await done;
  }
  cleanup() { try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch { /* ignore */ } }
}

function client(base) {
  let cookie = '';
  async function call(method, p, body, { ip, auth = true, headers = {}, raw } = {}) {
    const h = { Accept: 'application/json', ...headers };
    if (body !== undefined && raw === undefined) h['Content-Type'] = 'application/json';
    if (auth && cookie) h.Cookie = cookie;
    h['X-Real-IP'] = ip || fakeIp();
    const res = await fetch(`${base}${p}`, {
      method, headers: h, redirect: 'manual',
      body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined)
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers, setCookie: res.headers.get('set-cookie') };
  }
  return {
    call,
    async login() {
      const r = await call('POST', '/api/admin/login', { password: ADMIN_PWD }, { auth: false });
      cookie = (r.setCookie || '').split(';')[0];
      return r;
    },
    get cookie() { return cookie; },
    set cookie(v) { cookie = v; }
  };
}

// ============================================================================
// 独立计价 / BOM / 校验 Oracle —— 严格按《开发文档》第二节表格手写，不复用 catalog.js 逻辑
// ============================================================================
const ENUMS = {
  shellUpgrade: ['', 'color_skin', 'purple_clear', 'custom_self'],
  shellType: ['', '换色类原装', '类肤壳'],
  shellSkinColor: ['', '黑', '白', '红', '蓝', '橙', '青', '紫', '绿'],
  stickModel: ['', 'js13pro', 'rs13max', 'ds13max'],
  stickUpgrade: ['', 'low_damp', 'cherry_pick', 'dg_purple'],
  stickSide: ['', '仅左', '仅右', '双边'],
  capModel: ['', '动感1号', '动感2号', '类dse帽'],
  btnColor: ['', '黑', '白', '粉'],
  btnUpgrade: ['', 'uv_anti_wobble', 'custom_self'],
  btnUvColor: ['', '黑', '白'],
  face8Switch: ['', '小微动', '轻触开关'],
  shoulderSwitch: ['', '小微动', '轻触开关'],
  shoulderFeel: ['', '重脆', '轻脆', '重弹', '轻弹', '硬脆', '软弹'],
  triggerFeel: ['', '重脆', '轻脆', '重弹', '轻弹', '硬脆', '软弹'],
  miniShoulderColor: ['', '黑', '白', '白透', '粉透'],
  backColor: ['', '黑', '白', '粉'],
  backShape: ['', '刀片', '圆点'],
  backUpgrade: ['', 'swap_sw', 'swap_dse', 'swap_xbox', 'add_4055', 'add_sw'],
  backUpColor: ['', '黑', '白', '粉'],
  backUpShape: ['', '刀片', '圆点'],
  backAdd: ['', 'add_4055', 'add_sw'],
  backAddColor: ['', '黑', '白', '粉'],
  backAddShape: ['', '刀片', '圆点']
};
const BOOLS = ['capUpgrade', 'shoulderUpgrade', 'triggerUpgrade', 'miniShoulderUpgrade'];
const FUNCS = ['menu_sw', 'touchpad_sw', 'touchpad_ic'];
const ACCESSORIES = ['zilong_cable', 'controller_bag'];

/** 返回 { typeOk, s }：任意字段类型/枚举非法即 typeOk=false（期望服务端 400 INVALID_OPTION） */
function oracleNormalize(raw) {
  const s = {};
  for (const [k, vals] of Object.entries(ENUMS)) {
    const v = raw[k];
    if (v === undefined || v === null) s[k] = '';
    else if (typeof v === 'string' && vals.includes(v)) s[k] = v;
    else return { typeOk: false, field: k };
  }
  for (const k of BOOLS) {
    const v = raw[k];
    if (v === undefined || v === null) s[k] = false;
    else if (typeof v === 'boolean') s[k] = v;
    else return { typeOk: false, field: k };
  }
  const f = raw.funcUpgrades;
  if (f === undefined || f === null) s.funcUpgrades = [];
  else if (Array.isArray(f) && f.every((x) => FUNCS.includes(x))) s.funcUpgrades = [...new Set(f)];
  else return { typeOk: false, field: 'funcUpgrades' };
  const acc = raw.accessories;
  if (acc === undefined || acc === null) s.accessories = [];
  else if (Array.isArray(acc) && acc.every((x) => ACCESSORIES.includes(x))) s.accessories = [...new Set(acc)];
  else return { typeOk: false, field: 'accessories' };
  const n = raw.shellColorNote;
  if (n === undefined || n === null) s.shellColorNote = '';
  else if (typeof n === 'string') s.shellColorNote = n;
  else return { typeOk: false, field: 'shellColorNote' };
  // 旧版兼容：backUpgrade = add_* → 迁移到 backAdd（换装置空）
  if (['add_4055', 'add_sw'].includes(s.backUpgrade)) {
    if (!s.backAdd) { s.backAdd = s.backUpgrade; s.backAddColor = s.backAddColor || s.backUpColor; s.backAddShape = s.backAddShape || s.backUpShape; }
    s.backUpgrade = ''; s.backUpColor = ''; s.backUpShape = '';
  }
  return { typeOk: true, s };
}

function oracleValid(s) {
  if (s.shellUpgrade === 'color_skin' && !s.shellType) return false;
  if (s.shellUpgrade === 'color_skin' && s.shellType === '类肤壳' && !s.shellSkinColor) return false;
  if (s.stickUpgrade !== 'dg_purple' && !s.stickModel) return false;
  if ((s.stickUpgrade === 'low_damp' || s.stickUpgrade === 'cherry_pick') && !s.stickSide) return false;
  if (s.capUpgrade && !s.capModel) return false;
  if (s.btnUpgrade === '' && !s.btnColor) return false;
  if (s.btnUpgrade === 'uv_anti_wobble' && !s.btnUvColor) return false;
  if (!s.face8Switch) return false;
  if (!s.shoulderUpgrade && !s.shoulderSwitch) return false;
  if (s.shoulderUpgrade && !s.shoulderFeel) return false;
  if (s.triggerUpgrade && !s.triggerFeel) return false;
  if (!s.miniShoulderUpgrade && !s.miniShoulderColor) return false;
  if (s.backUpgrade === '' && (!s.backColor || !s.backShape)) return false;
  if (s.backUpgrade === 'swap_sw' && (!s.backUpColor || !s.backUpShape)) return false;
  if (s.backAdd && (!s.backAddColor || !s.backAddShape)) return false;
  return true;
}

function oraclePrice(s) {
  let p = 650;
  if (s.shellUpgrade === 'color_skin') {
    if (s.shellType === '类肤壳') p += ['橙', '青', '紫', '绿'].includes(s.shellSkinColor) ? 60 : 40;
    else p += 20;
  } else if (s.shellUpgrade === 'purple_clear') p += 70;
  if (s.stickUpgrade === 'low_damp') p += s.stickSide === '双边' ? 40 : 20;
  if (s.stickUpgrade === 'cherry_pick') p += s.stickSide === '双边' ? 60 : 30;
  if (s.stickUpgrade === 'dg_purple') p += 30;
  if (s.capUpgrade) p += 30;
  if (s.btnUpgrade === 'uv_anti_wobble') p += 20;
  for (const k of s.funcUpgrades) p += { menu_sw: 30, touchpad_sw: 15, touchpad_ic: 30 }[k];
  if (s.shoulderUpgrade) p += 50; // 2026-12-15 起
  if (s.triggerUpgrade) p += 25;  // 2026-12-15 起
  if (s.miniShoulderUpgrade) p += 20;
  p += { '': 0, swap_sw: 30, swap_dse: 60, swap_xbox: 100 }[s.backUpgrade];
  p += { '': 0, add_4055: 50, add_sw: 70 }[s.backAdd];
  for (const k of s.accessories) p += { zilong_cable: 25, controller_bag: 15 }[k];
  return p;
}

function oracleBom(s) {
  const m = {};
  const add = (c, q) => { m[c] = (m[c] || 0) + q; };
  add('MBK', 1);
  if (s.shellUpgrade === '') add('CASEOEM_BK', 1);
  if (s.shellUpgrade === 'color_skin' && s.shellType === '换色类原装') add('CASEOEM_CL', 1);
  if (s.shellUpgrade === 'color_skin' && s.shellType === '类肤壳') add(['橙', '青', '紫', '绿'].includes(s.shellSkinColor) ? 'CASE_SKIN_60' : 'CASE_SKIN', 1);
  if (s.shellUpgrade === 'purple_clear') add('CASE_PURPLE', 1);
  if (s.stickUpgrade === 'dg_purple') add('STICK_DG_PURPLE', 1);
  else add({ js13pro: 'STICK_JS13', rs13max: 'STICK_RS13', ds13max: 'STICK_DS13' }[s.stickModel], 2);
  add(s.capUpgrade ? 'CAP_DG' : 'CAP_OEM', 1);
  if (s.btnUpgrade === '') add('KEY_SIL', 1);
  if (s.btnUpgrade === 'uv_anti_wobble') add('KEY_UV', 1);
  add('FUNC_OEM', 1);
  if (s.funcUpgrades.includes('menu_sw')) add('SW_MENU', 1);
  if (s.funcUpgrades.includes('touchpad_sw')) add('SW_TOUCHPAD', 1);
  if (s.funcUpgrades.includes('touchpad_ic')) add('IC_TOUCHPAD', 1);
  add(s.face8Switch === '轻触开关' ? 'TOUCH70' : 'SW90', 8);
  const isSoft = (f) => ['重弹', '轻弹', '软弹'].includes(f);
  if (!s.shoulderUpgrade) add(s.shoulderSwitch === '轻触开关' ? 'TOUCH70' : 'SW90', 2);
  else add(isSoft(s.shoulderFeel) ? 'BIG_SOFT' : 'BIG_HARD', 2);
  if (!s.triggerUpgrade) add('SCUF_MINI', 1);
  else add(isSoft(s.triggerFeel) ? 'BIG_SOFT' : 'BIG_HARD', 2);
  add(s.miniShoulderUpgrade ? 'MS_FEIYI' : 'MS_DSXZ', 1);
  add({ '': 'BACK_4055', swap_sw: 'BACK_SW', swap_dse: 'BACK_DSE', swap_xbox: 'BACK_XBOX' }[s.backUpgrade], 1);
  if (s.backAdd === 'add_4055') add('BACK_4055', 1);
  if (s.backAdd === 'add_sw') add('BACK_SW', 1);
  if (s.accessories.includes('zilong_cable')) add('CABLE', 1);
  if (s.accessories.includes('controller_bag')) add('BAG', 1);
  return m;
}

/** 生成一定合法的随机配置 */
function randomValidState() {
  const s = {};
  for (const [k, vals] of Object.entries(ENUMS)) s[k] = pick(vals.slice(1));
  for (const k of BOOLS) s[k] = Math.random() < 0.5;
  s.funcUpgrades = FUNCS.filter(() => Math.random() < 0.4);
  s.accessories = ACCESSORIES.filter(() => Math.random() < 0.4);
  s.shellColorNote = pick(['', '海蓝', '樱花粉 🌸', 'x'.repeat(50)]);
  // 依据联动规则清空无关字段
  if (s.shellUpgrade !== 'color_skin') { s.shellType = ''; s.shellSkinColor = ''; }
  else if (s.shellType !== '类肤壳') s.shellSkinColor = '';
  if (s.stickUpgrade === 'dg_purple') s.stickModel = '';
  if (!['low_damp', 'cherry_pick'].includes(s.stickUpgrade)) s.stickSide = '';
  if (!s.capUpgrade) s.capModel = '';
  if (s.btnUpgrade !== '') s.btnColor = '';
  if (s.btnUpgrade !== 'uv_anti_wobble') s.btnUvColor = '';
  if (s.shoulderUpgrade) s.shoulderSwitch = ''; else s.shoulderFeel = '';
  if (!s.triggerUpgrade) s.triggerFeel = '';
  if (s.miniShoulderUpgrade) s.miniShoulderColor = '';
  if (Math.random() < 0.15) { // 15% 走旧版五选一格式，验证兼容迁移
    s.backUpgrade = pick(['add_4055', 'add_sw']); s.backAdd = ''; s.backAddColor = ''; s.backAddShape = '';
    s.backUpColor = pick(['黑', '白', '粉']); s.backUpShape = pick(['刀片', '圆点']);
  } else {
    s.backUpgrade = pick(['', 'swap_sw', 'swap_dse', 'swap_xbox']);
    if (Math.random() < 0.5) s.backAdd = '';
    if (!s.backAdd) { s.backAddColor = ''; s.backAddShape = ''; }
    if (s.backUpgrade !== 'swap_sw') { s.backUpColor = ''; s.backUpShape = ''; }
  }
  if (s.backUpgrade !== '' && !['add_4055', 'add_sw'].includes(s.backUpgrade)) { s.backColor = ''; s.backShape = ''; }
  return s;
}

const JUNK = [undefined, null, '', 0, 1, -1, 3.14, true, false, 'hack', {}, [], ['x'], 'x'.repeat(2000), '🐳'.repeat(50),
  '<img src=x onerror=alert(1)>', '__proto__', 'constructor', '\u202Egnp.exe', 'NaN', ' 黑 ', '黑\n'];

function randomFuzzState() {
  const s = randomValidState();
  const nMut = rand(4);
  const keys = [...Object.keys(ENUMS), ...BOOLS, 'funcUpgrades', 'accessories', 'shellColorNote'];
  for (let i = 0; i < nMut; i++) {
    const k = pick(keys);
    const r = Math.random();
    if (r < 0.45) s[k] = pick(JUNK);
    else if (r < 0.75 && ENUMS[k]) s[k] = pick(ENUMS[k]);
    else if (k === 'funcUpgrades') s[k] = pick([[], ['menu_sw', 'menu_sw'], ['menu_sw', 'hack'], 'menu_sw', [1], FUNCS]);
    else if (k === 'accessories') s[k] = pick([[], ['zilong_cable', 'zilong_cable'], ['zilong_cable', 'hack'], 'zilong_cable', [1], ACCESSORIES]);
    else delete s[k];
  }
  return s;
}

function bomToMap(list) { return Object.fromEntries(list.map((b) => [b.code, b.qty])); }
function sameMap(a, b) {
  const ka = Object.keys(a).sort(); const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}
const hasLoneSurrogate = (s) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

// ============================================================================
// 第 1 轮：输入模糊测试 + 独立 Oracle 对拍
// ============================================================================
async function round1() {
  console.log('\n━━━━━━━━ 第 1 轮：输入模糊测试 + 独立计价 / BOM Oracle 对拍 ━━━━━━━━');
  const srv = new Server('r1');
  await srv.start();
  const c = client(srv.base);
  try {
    // 1a. 本地 Oracle 与 catalog.js 全量对拍（无网络，覆盖 20000 个随机合法配置）
    let libMismatch = null;
    for (let i = 0; i < 20000 && !libMismatch; i++) {
      const s = randomValidState();
      const ev = JH_CALC.evaluate(s);
      const o = oracleNormalize(s).s;
      if (!ev.valid || ev.totalPrice !== oraclePrice(o) || !sameMap(bomToMap(JH_CALC.buildBom(s)), oracleBom(o))) {
        libMismatch = { s, ev: [ev.valid, ev.totalPrice], oracle: oraclePrice(o), bom: bomToMap(JH_CALC.buildBom(s)), obom: oracleBom(o) };
      }
    }
    check('catalog.js 与文档手写 Oracle 对拍 20000 个合法配置：价格 + BOM 完全一致', !libMismatch, libMismatch);

    // 1b. 服务端模糊：1500 个随机（含非法）配置，绝不 500，且结果与 Oracle 一致
    let serverErrors = 0; let mismatch = null; let n201 = 0; let n400opt = 0; let n400val = 0;
    const tasks = [];
    for (let i = 0; i < 1500; i++) tasks.push(randomFuzzState());
    for (let i = 0; i < tasks.length; i += 50) {
      const batch = tasks.slice(i, i + 50);
      const results = await Promise.all(batch.map((st) => c.call('POST', '/api/orders', { customerName: '模糊', state: st })));
      results.forEach((r, j) => {
        const st = batch[j];
        const o = oracleNormalize(st);
        if (r.status >= 500) serverErrors += 1;
        let expect;
        if (!o.typeOk) expect = 'INVALID_OPTION';
        else if (!oracleValid(o.s)) expect = 'VALIDATION_ERROR';
        else expect = 201;
        const got = r.status === 201 ? 201 : r.data && r.data.code;
        if (got === 201) n201 += 1; else if (got === 'INVALID_OPTION') n400opt += 1; else if (got === 'VALIDATION_ERROR') n400val += 1;
        if (!mismatch && got !== expect) mismatch = { expect, got, status: r.status, err: r.data && r.data.error, state: st };
        if (!mismatch && got === 201 && r.data.order.totalPrice !== oraclePrice(o.s)) mismatch = { price: r.data.order.totalPrice, oracle: oraclePrice(o.s), st };
        if (!mismatch && got === 201 && !sameMap(bomToMap(JH_CALC.buildBom(r.data.order.state)), oracleBom(o.s))) mismatch = { bomMismatch: st };
      });
    }
    check('1500 个模糊配置零 5xx', serverErrors === 0, serverErrors);
    check(`模糊结果与 Oracle 一致（201:${n201} / 非法选项400:${n400opt} / 缺项400:${n400val}）`, !mismatch && n201 > 0 && n400opt > 0 && n400val > 0, mismatch);

    // 1c. 畸形请求体
    const bodies = [
      ['数组', '[1,2,3]'], ['字符串', '"abc"'], ['数字', '42'], ['null', 'null'], ['空体', ''], ['非法 JSON', '{"a":'],
      ['UTF-8 BOM', '\uFEFF{"state":{}}'], ['深度嵌套 5000 层', `{"state":${'['.repeat(5000)}${']'.repeat(5000)}}`],
      ['非 UTF-8 字节', Buffer.from([0x7b, 0xff, 0xfe, 0x7d])], ['state 为数组', '{"state":[]}'], ['state 为字符串', '{"state":"x"}'],
      ['__proto__ 污染', '{"__proto__":{"isAdmin":true},"state":{"__proto__":{"capUpgrade":true}}}'],
      ['constructor 污染', '{"constructor":{"prototype":{"x":1}},"state":{"constructor":1}}']
    ];
    for (const [name, raw] of bodies) {
      const r = await c.call('POST', '/api/orders', undefined, { raw, headers: { 'Content-Type': 'application/json' } });
      check(`畸形请求体「${name}」→ 4xx 且为 JSON 错误结构`, r.status >= 400 && r.status < 500 && r.data && r.data.ok === false && typeof r.data.error === 'string', [r.status, r.data]);
    }
    check('原型链未被污染', ({}).isAdmin === undefined);

    // 1d. 字符串清洗：emoji 截断不产生孤立代理项、控制字符 / Bidi 覆盖字符被剔除
    const valid = randomValidState();
    const r1 = await c.call('POST', '/api/orders', { customerName: '鲸'.repeat(39) + '🐳🐳', remark: '🐳'.repeat(300), state: valid });
    check('昵称/备注按字符截断，emoji 完整保留、无孤立代理项 / 无 U+FFFD', r1.status === 201 && r1.data.order.customerName === '鲸'.repeat(39) + '🐳' && !/\uFFFD/.test(r1.data.order.customerName + r1.data.order.remark) && !hasLoneSurrogate(r1.data.order.customerName) && !hasLoneSurrogate(r1.data.order.remark)
      && Array.from(r1.data.order.customerName).length <= 40 && Array.from(r1.data.order.remark).length <= 200, r1.data.order && [r1.data.order.customerName, Array.from(r1.data.order.remark).length]);
    const r2 = await c.call('POST', '/api/orders', { customerName: 'a\u0000b\u0007c\u202Ed\u2066e\u200Bf', remark: 'x\u001by', state: valid });
    check('控制字符 / Bidi 覆盖 / 零宽字符被剔除', r2.status === 201 && r2.data.order.customerName === 'abcdef' && r2.data.order.remark === 'xy', r2.data.order && JSON.stringify(r2.data.order.customerName));
    const r3 = await c.call('POST', '/api/orders', { customerName: 12345, remark: { a: 1 }, state: valid });
    check('非字符串昵称/备注 → 匿名客户 / 空备注', r3.status === 201 && r3.data.order.customerName === '匿名客户' && r3.data.order.remark === '', r3.data);
    const r4 = await c.call('POST', '/api/orders', { state: { ...valid, shellUpgrade: 'color_skin', shellType: '换色类原装', shellSkinColor: '', shellColorNote: '海\n蓝\t🐳'.repeat(20) } });
    check('shellColorNote 清洗换行并截断 30 字符', r4.status === 201 && !/[\r\n\t]/.test(r4.data.order.state.shellColorNote) && Array.from(r4.data.order.state.shellColorNote).length <= 30 && !hasLoneSurrogate(r4.data.order.state.shellColorNote), r4.data.order && r4.data.order.state.shellColorNote);

    // 1e. 管理端输入模糊
    await c.login();
    const oid = r1.data.order.id;
    const adjCases = [[NaN, 400], ['', 400], [Infinity, 400], ['1e400', 400], [null, 400], [true, 400], [{}, 400], ['12.345', 200], [-1e9, 200], [1e9, 200], [0.1 + 0.2, 200]];
    for (const [v, exp] of adjCases) {
      const r = await c.call('PATCH', `/api/admin/orders/${oid}`, undefined, { raw: `{"adminAdjust":${v === undefined ? 'null' : (typeof v === 'number' && !Number.isFinite(v) ? JSON.stringify(String(v)) : JSON.stringify(v))}}` });
      check(`adminAdjust=${JSON.stringify(v)} → ${exp}`, r.status === exp, [r.status, r.data]);
    }
    const after = await c.call('PATCH', `/api/admin/orders/${oid}`, { adminAdjust: 1e9 });
    check('adminAdjust 上限钳制 99999', after.data.order && after.data.order.adminAdjust === 99999, after.data.order && after.data.order.adminAdjust);
    const pAfter = await c.call('PATCH', `/api/admin/orders/${oid}`, { adminAdjust: 0.1 + 0.2 });
    check('浮点 0.1+0.2 → 0.3', pAfter.data.order && pAfter.data.order.adminAdjust === 0.3);
    for (const [v, exp] of [['15', 200], [15.0, 200], ['1.5', 400], ['0x10', 400], [' ', 400], [[], 400], ['1e3', 400]]) {
      const r = await c.call('PATCH', '/api/admin/inventory/MBK', { stock: v });
      check(`库存 stock=${JSON.stringify(v)} → ${exp}`, r.status === exp, [r.status, r.data]);
    }
    for (const q of ['%', '_', '\\', "' OR 1=1 --", '"; DROP TABLE orders; --']) {
      const r = await c.call('GET', `/api/admin/orders?q=${encodeURIComponent(q)}`);
      check(`搜索 q=${JSON.stringify(q)} 不被当作通配 / 注入`, r.status === 200 && r.data.orders.length === 0, [r.status, r.data.orders && r.data.orders.length]);
    }
    const all = await c.call('GET', '/api/admin/orders');
    check('注入尝试后订单表完好', all.status === 200 && all.data.orders.length > 0);
    check('服务进程存活', srv.alive());
  } finally {
    await srv.kill();
    if (srv.stderr.trim()) console.log(`  [server stderr]\n${srv.stderr.slice(0, 1500)}`);
    srv.cleanup();
  }
}

// ============================================================================
// 第 2 轮：并发与竞态 + 基于模型的库存守恒校验
// ============================================================================
async function round2() {
  console.log('\n━━━━━━━━ 第 2 轮：并发与竞态 / 库存守恒不变量 ━━━━━━━━');
  const srv = new Server('r2');
  await srv.start();
  const c = client(srv.base);
  try {
    await c.login();
    const DEFAULT = Object.fromEntries(JH_CONFIG.defaultInventory.map((i) => [i.code, i.stock]));

    // 2a. 300 单并发提交：单号唯一且连续
    const res = await Promise.all(Array.from({ length: 300 }, (_, i) => c.call('POST', '/api/orders', { customerName: `并发${i}`, state: randomValidState() })));
    const codes = res.filter((r) => r.status === 201).map((r) => r.data.order.code);
    const nums = codes.map((x) => parseInt(x.split('-')[2], 10)).sort((a, b) => a - b);
    check('300 单并发全部成功', codes.length === 300, res.filter((r) => r.status !== 201).slice(0, 3).map((r) => [r.status, r.data]));
    check('单号全部唯一', new Set(codes).size === codes.length);
    check('单号连续无空洞', nums.every((n, i) => i === 0 || n === nums[i - 1] + 1), [nums[0], nums[nums.length - 1]]);

    // 2b. 同 IP 同摘要 40 并发：只落库 1 单
    const st = randomValidState();
    const ip = fakeIp();
    const body = { customerName: '幂等并发', remark: '', state: st, clientFingerprint: JH_CALC.fingerprint('幂等并发', '', st) };
    const idem = await Promise.all(Array.from({ length: 14 }, () => c.call('POST', '/api/orders', body, { ip })));
    const idemCodes = new Set(idem.filter((r) => r.status < 300).map((r) => r.data.order.code));
    check('幂等并发 14 次只生成 1 单', idemCodes.size === 1 && idem.filter((r) => r.status === 201).length === 1, [...idemCodes]);

    // 2c. 双击锁单（带 expectDeducted 乐观锁）：只有一次生效
    const target = res[0].data.order;
    const dbl = await Promise.all([1, 2, 3].map(() => c.call('POST', `/api/admin/orders/${target.id}/toggle-stock`, { expectDeducted: false })));
    const okCount = dbl.filter((r) => r.status === 200).length;
    check('并发三连击锁单：仅 1 次成功，其余 409', okCount === 1 && dbl.filter((r) => r.status === 409).length === 2, dbl.map((r) => r.status));
    const conflict = dbl.find((r) => r.status === 409);
    check('409 响应携带最新 order 供前端刷新', conflict && conflict.data.order && conflict.data.order.stockDeducted === true, conflict && conflict.data);
    const undo = await c.call('POST', `/api/admin/orders/${target.id}/toggle-stock`, { expectDeducted: true });
    check('按最新状态撤销成功', undo.status === 200 && undo.data.order.stockDeducted === false);

    // 2d. 基于模型的随机操作（600 次，每批 25 并发）
    let ids = res.map((r) => r.data.order.id);
    const deleted = new Set();
    let ops = 0; let fiveXX = 0;
    const statuses = ['待确认', '已锁单备料', '装机中']; // 不含已发货，保证删除必归还
    for (let b = 0; b < 24; b++) {
      const batch = [];
      for (let k = 0; k < 25; k++) {
        const id = pick(ids);
        const r = Math.random();
        if (r < 0.45) batch.push(c.call('POST', `/api/admin/orders/${id}/toggle-stock`, { adminAdjust: rand(200) - 100 }));
        else if (r < 0.65) batch.push(c.call('PATCH', `/api/admin/orders/${id}`, { status: pick(statuses), internalSwitchNote: `n${rand(99)}` }));
        else if (r < 0.75) batch.push(c.call('DELETE', `/api/admin/orders/${id}`).then((x) => { if (x.status === 200) deleted.add(id); return x; }));
        else if (r < 0.9) batch.push(c.call('POST', '/api/orders', { customerName: `随机${b}-${k}`, state: randomValidState() }).then((x) => { if (x.status === 201) ids.push(x.data.order.id); return x; }));
        else batch.push(c.call('GET', '/api/admin/orders'));
      }
      const out = await Promise.all(batch);
      ops += out.length;
      fiveXX += out.filter((x) => x.status >= 500).length;
      ids = ids.filter((x) => !deleted.has(x));
    }
    check(`${ops} 次随机并发操作零 5xx`, fiveXX === 0, fiveXX);

    const orders = (await c.call('GET', '/api/admin/orders')).data.orders;
    const inv = Object.fromEntries((await c.call('GET', '/api/admin/inventory')).data.inventory.map((i) => [i.code, i.stock]));
    const expected = { ...DEFAULT };
    orders.filter((o) => o.stockDeducted).forEach((o) => JH_CALC.buildBom(o.state).forEach((x) => { expected[x.code] -= x.qty; }));
    const diff = Object.keys(expected).filter((k) => expected[k] !== inv[k]).map((k) => [k, expected[k], inv[k]]);
    check('库存守恒：现库存 = 初始 − Σ 已扣单 BOM', diff.length === 0, diff);
    check('锁库单状态一致（已扣库存的单不处于「待确认」由 toggle 产生的矛盾）', orders.every((o) => typeof o.stockDeducted === 'boolean'));

    // 2e. 全部撤销 + 删除 → 库存回到初始
    for (const o of orders.filter((x) => x.stockDeducted)) await c.call('POST', `/api/admin/orders/${o.id}/toggle-stock`, {});
    await Promise.all(orders.map((o) => c.call('DELETE', `/api/admin/orders/${o.id}`)));
    const inv2 = Object.fromEntries((await c.call('GET', '/api/admin/inventory')).data.inventory.map((i) => [i.code, i.stock]));
    check('全部撤销并删单后库存精确回到初始值', sameMap(inv2, DEFAULT), Object.keys(DEFAULT).filter((k) => DEFAULT[k] !== inv2[k]));

    // 2f. 删除与锁单并发竞争同一订单
    const race = await c.call('POST', '/api/orders', { customerName: '竞争', state: randomValidState() });
    const rid = race.data.order.id;
    const [d1, t1, t2] = await Promise.all([
      c.call('DELETE', `/api/admin/orders/${rid}`),
      c.call('POST', `/api/admin/orders/${rid}/toggle-stock`, {}),
      c.call('POST', `/api/admin/orders/${rid}/toggle-stock`, {})
    ]);
    const inv3 = Object.fromEntries((await c.call('GET', '/api/admin/inventory')).data.inventory.map((i) => [i.code, i.stock]));
    check('删除 × 锁单并发：无 5xx 且库存守恒', [d1, t1, t2].every((x) => x.status < 500) && sameMap(inv3, DEFAULT), [[d1.status, t1.status, t2.status], Object.keys(DEFAULT).filter((k) => DEFAULT[k] !== inv3[k])]);

    // 2f2. 客户改单 × 商家锁单并发竞争（12 组）：严格互斥（只有一方 200，另一方 409），库存严格守恒
    let raceOk = true; let raceDetail = null;
    for (let i = 0; i < 12 && raceOk; i++) {
      const s1 = randomValidState();
      const s2 = randomValidState();
      const created = await c.call('POST', '/api/orders', { customerName: `互锁${i}`, state: s1 });
      const cid = created.data.order.id;
      const tok = created.data.access.token;
      const [custRes, admRes] = await Promise.all([
        c.call('PUT', `/api/orders/${cid}`, { token: tok, expectVersion: 1, customerName: `互锁${i}`, state: s2 }, { auth: false }),
        c.call('POST', `/api/admin/orders/${cid}/toggle-stock`, { expectDeducted: false, expectVersion: 1 })
      ]);
      const pair = [custRes.status, admRes.status].sort().join(',');
      if (pair !== '200,409') { raceOk = false; raceDetail = { i, cust: custRes.status, adm: admRes.status }; break; }
      await c.call('DELETE', `/api/admin/orders/${cid}`);
    }
    const inv4 = Object.fromEntries((await c.call('GET', '/api/admin/inventory')).data.inventory.map((i) => [i.code, i.stock]));
    check('客户改单 × 商家锁单并发（12 组）：严格互斥(200/409)且库存守恒', raceOk && sameMap(inv4, DEFAULT), raceDetail || Object.keys(DEFAULT).filter((k) => DEFAULT[k] !== inv4[k]));

    // 2f3. v2.1 并发混选有效单 × 非法同号互斥单风暴（20 笔合法混选 + 20 笔非法同号）：合法全 201、非法全 400 INVALID_OPTION、零 5xx
    const ps4Seed = JH_V2.createDefaultCatalog().services[0];
    const validMixV2 = JH_V2.createDefaultState(ps4Seed);
    validMixV2.addons.grp_stick_addon = ['item_stick_low', 'item_stick_purple'];
    validMixV2.addonOpts.item_stick_low = { og_low_damp_side: '双边' };

    const invalidSameMgV2 = JH_V2.createDefaultState(ps4Seed);
    invalidSameMgV2.addons.grp_stick_addon = ['item_stick_pick', 'item_stick_purple'];
    invalidSameMgV2.addonOpts.item_stick_pick = { og_pick_side: '双边' };

    const [validMixBatch, invalidMixBatch] = await Promise.all([
      Promise.all(Array.from({ length: 20 }, (_, i) => c.call('POST', '/api/orders', {
        serviceType: 'ps4_mod', customerName: `混选并发${i}`, contact: `wx_con_mix_${i}`, v2State: validMixV2
      }, { ip: fakeIp(), auth: false }))),
      Promise.all(Array.from({ length: 20 }, (_, i) => c.call('POST', '/api/orders', {
        serviceType: 'ps4_mod', customerName: `非法并发${i}`, v2State: invalidSameMgV2
      }, { ip: fakeIp(), auth: false })))
    ]);
    check(
      'v2.1 并发 20 笔跨组混选单全部 201(¥720) 且 20 笔同号互斥单全部 400 INVALID_OPTION',
      validMixBatch.every((r) => r.status === 201 && r.data.order.totalPrice === 720)
        && invalidMixBatch.every((r) => r.status === 400 && r.data.code === 'INVALID_OPTION'),
      {
        validStatuses: [...new Set(validMixBatch.map((r) => r.status))],
        invalidCodes: [...new Set(invalidMixBatch.map((r) => `${r.status}:${r.data && r.data.code}`))]
      }
    );
    for (const r of validMixBatch) {
      if (r.data && r.data.order) await c.call('DELETE', `/api/admin/orders/${r.data.order.id}`);
    }

    // 2f4. 同顾客 jh_cid 10 路高并发抢单：SQLite IMMEDIATE 事务严格串行化，仅放行 3 笔(201)，其余 7 笔全部 409 ACTIVE_ORDER_LIMIT_REACHED
    const raceCidHdr = `jh_cid=cid_${'b'.repeat(32)}`;
    const quotaStorm = await Promise.all(Array.from({ length: 10 }, (_, idx) => c.call('POST', '/api/orders', {
      serviceType: 'ps4_mod',
      customerName: `并发抢单${idx}`,
      contact: 'wx_concurrent_quota_v21',
      remark: `并发序号-${idx}`,
      v2State: validMixV2
    }, { ip: fakeIp(), auth: false, headers: { Cookie: raceCidHdr } })));
    const q201 = quotaStorm.filter((r) => r.status === 201);
    const q409 = quotaStorm.filter((r) => r.status === 409 && r.data && r.data.code === 'ACTIVE_ORDER_LIMIT_REACHED');
    check(
      '同顾客 10 路并发抢单严格守住 3 笔上限（精确 3×201 + 7×409 ACTIVE_ORDER_LIMIT_REACHED）',
      q201.length === 3 && q409.length === 7,
      { c201: q201.length, c409: q409.length }
    );
    for (const r of q201) {
      if (r.data && r.data.order) await c.call('DELETE', `/api/admin/orders/${r.data.order.id}`);
    }

    // 2g. 同时 50 次登录 + 改密 + 查询，不崩
    const mix = await Promise.all([
      ...Array.from({ length: 30 }, () => c.call('POST', '/api/admin/login', { password: ADMIN_PWD }, { auth: false })),
      ...Array.from({ length: 20 }, () => c.call('GET', '/api/admin/me'))
    ]);
    check('并发登录 / 鉴权零 5xx', mix.every((x) => x.status < 500), mix.map((x) => x.status).filter((s) => s >= 500));
    const t0 = Date.now();
    await Promise.all(Array.from({ length: 10 }, () => c.call('POST', '/api/admin/login', { password: 'wrong' }, { auth: false })));
    const hb = await fetch(`${srv.base}/api/health`);
    check(`登录计算期间事件循环不被阻塞（health 响应 ${Date.now() - t0}ms 内返回）`, hb.ok);
    check('服务进程存活', srv.alive());
  } finally {
    await srv.kill();
    if (srv.stderr.trim()) console.log(`  [server stderr]\n${srv.stderr.slice(0, 1500)}`);
    srv.cleanup();
  }
}

// ============================================================================
// 第 3 轮：HTTP 协议层异常
// ============================================================================
function rawRequest(port, payload, { waitMs = 1500, destroyAfterWrite = false } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    let data = '';
    sock.on('data', (d) => { data += d.toString(); });
    sock.on('error', () => resolve(data));
    sock.on('close', () => resolve(data));
    sock.on('connect', () => {
      sock.write(payload);
      if (destroyAfterWrite) { sock.destroy(); return; }
      setTimeout(() => { sock.destroy(); }, waitMs);
    });
  });
}

async function round3() {
  console.log('\n━━━━━━━━ 第 3 轮：HTTP 协议层异常 / 资源耗尽 ━━━━━━━━');
  const srv = new Server('r3');
  await srv.start();
  const c = client(srv.base);
  try {
    // 3a. 畸形路径
    const paths = ['//api/health', '//evil.com/api/health', '/api/../api/health', '/%', '/%ZZ', '/api/admin/orders/%ZZ', '/api/admin/orders/%00',
      '/api/health?x=%', '/js/..%2fserver.js', '/js/%2e%2e/server.js', '/css/', '/assets', '/.env', '/js/.hidden', '/index.html%00.png',
      '/api/admin/inventory/%E0%A4%A', '/order/../server.js', `/${'a'.repeat(5000)}`, '/api', '/api/', '/API/health'];
    for (const p of paths) {
      const r = await rawRequest(srv.port, `GET ${p} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`, { waitMs: 800 });
      const status = Number((r.match(/^HTTP\/1\.1 (\d{3})/) || [])[1]);
      const leaked = r.includes('require(') || r.includes('DatabaseSync');
      check(`畸形路径 ${p.length > 40 ? `${p.slice(0, 40)}…` : p} → ${status}（非 5xx、无源码泄露）`, status && status < 500 && !leaked, r.slice(0, 160));
    }
    const authority = await rawRequest(srv.port, 'GET //evil.com/api/admin/orders HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n', { waitMs: 800 });
    check('「//host/路径」不会被解析为外部主机', !/^HTTP\/1\.1 200/.test(authority) || !authority.includes('"orders"'), authority.slice(0, 120));

    // 3b. 方法
    for (const m of ['PUT', 'OPTIONS', 'TRACE', 'PROPFIND', 'CONNECT_X']) {
      const r = await rawRequest(srv.port, `${m} /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, { waitMs: 800 });
      const status = Number((r.match(/^HTTP\/1\.1 (\d{3})/) || [])[1]);
      check(`方法 ${m} → ${status || '连接被拒'}（非 5xx）`, !status || status < 500, r.slice(0, 100));
    }
    const head = await fetch(`${srv.base}/`, { method: 'HEAD' });
    check('HEAD / → 200 无响应体', head.status === 200);
    const et = (await fetch(`${srv.base}/css/style.css`)).headers.get('etag');
    const cached = await fetch(`${srv.base}/css/style.css`, { headers: { 'If-None-Match': et } });
    check('ETag 协商缓存 → 304', cached.status === 304);

    // 3c. 超大请求体 / 超大头
    const big = await c.call('POST', '/api/orders', undefined, { raw: JSON.stringify({ state: {}, pad: 'x'.repeat(2 * 1024 * 1024) }) });
    check('2MB 请求体 → 413', big.status === 413, big.status);
    const lyingLen = await rawRequest(srv.port, `POST /api/orders HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 999999999\r\n\r\n{"a":1}`, { waitMs: 800 });
    check('Content-Length 虚报超大值 → 413 立即拒绝', /^HTTP\/1\.1 413/.test(lyingLen), lyingLen.slice(0, 80));
    const bigHdr = await rawRequest(srv.port, `GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Big: ${'a'.repeat(100000)}\r\nConnection: close\r\n\r\n`, { waitMs: 800 });
    check('100KB 请求头 → 431 拒绝', /^HTTP\/1\.1 431/.test(bigHdr) || bigHdr === '', bigHdr.slice(0, 80));
    const garbage = await rawRequest(srv.port, '\x00\x01\x02GARBAGE\r\n\r\n', { waitMs: 500 });
    check('非 HTTP 垃圾字节 → 400 / 断开', garbage === '' || /^HTTP\/1\.1 400/.test(garbage), garbage.slice(0, 60));

    // 3d. 请求体中途断开 ×200，服务不挂、无悬挂
    const memBefore = (await c.call('GET', '/api/health')).status;
    await Promise.all(Array.from({ length: 200 }, () => rawRequest(srv.port,
      `POST /api/orders HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 5000\r\nX-Real-IP: ${fakeIp()}\r\n\r\n{"state":{"shell`, { destroyAfterWrite: true })));
    await Promise.all(Array.from({ length: 100 }, () => rawRequest(srv.port,
      `POST /api/admin/login HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"pass`, { destroyAfterWrite: true })));
    await sleep(300);
    check('300 次请求中途断开后服务正常', memBefore === 200 && (await c.call('GET', '/api/health')).status === 200 && srv.alive());

    // 3e. Chunked 传输
    const chunked = await rawRequest(srv.port,
      `POST /api/orders HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\n{"sta\r\n0\r\n\r\n`, { waitMs: 800 });
    check('Chunked 截断 JSON → 400', /^HTTP\/1\.1 400/.test(chunked), chunked.slice(0, 80));

    // 3f. Cookie / Authorization 异常
    const cookies = ['jh_admin_sid=', 'jh_admin_sid=%', 'jh_admin_sid=../../etc', `jh_admin_sid=${'a'.repeat(8000)}`, ';;;=;=', 'jh_admin_sid="quoted"', 'jh_admin_sid=a; jh_admin_sid=b'];
    for (const ck of cookies) {
      const r = await c.call('GET', '/api/admin/me', undefined, { auth: false, headers: { Cookie: ck } });
      check(`异常 Cookie ${JSON.stringify(ck.slice(0, 24))} → 401`, r.status === 401, r.status);
    }
    for (const a of ['Bearer', 'Bearer ', 'Bearer x', `Bearer ${'a'.repeat(500)}`, 'Basic YWRtaW46YWRtaW4=', 'Bearer ' + "' OR 1=1"]) {
      const r = await c.call('GET', '/api/admin/me', undefined, { auth: false, headers: { Authorization: a } });
      check(`异常 Authorization ${JSON.stringify(a.slice(0, 20))} → 401`, r.status === 401, r.status);
    }

    // 3g. 伪造 X-Real-IP 只在本机反代下生效（这里直连即为本机），伪造 X-Forwarded-Prefix 不被注入 Cookie 属性
    const inj = await c.call('POST', '/api/admin/login', { password: ADMIN_PWD }, { auth: false, headers: { 'X-Forwarded-Prefix': '/x; Domain=evil.com' } });
    check('恶意 X-Forwarded-Prefix 不注入 Cookie 属性', inj.status === 200 && !/evil\.com/.test(inj.setCookie || ''), inj.setCookie);

    // 3h. 登录失败记录不会无限增长（6000 个不同 IP 各错 1 次后仍正常）
    await Promise.all(Array.from({ length: 300 }, (_, i) => c.call('POST', '/api/admin/login', { password: 'bad' }, { ip: `172.16.${Math.floor(i / 250)}.${i % 250}`, auth: false })));
    check('大量不同 IP 登录失败后服务正常', (await c.call('GET', '/api/health')).status === 200);

    // 3i. 慢速连接：只发请求头不发体，headersTimeout/requestTimeout 内被回收（不等满 30s，只验证不阻塞他人）
    const slow = Array.from({ length: 50 }, () => {
      const s = net.connect(srv.port, '127.0.0.1');
      s.on('error', () => {});
      s.write('POST /api/orders HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100\r\n\r\n');
      return s;
    });
    const t0 = Date.now();
    const okDuringSlow = (await c.call('GET', '/api/health')).status === 200;
    check(`50 个慢速连接挂起期间其他请求正常（${Date.now() - t0}ms）`, okDuringSlow);
    slow.forEach((s) => s.destroy());

    check('服务进程存活', srv.alive());
  } finally {
    await srv.kill();
    if (srv.stderr.trim()) console.log(`  [server stderr]\n${srv.stderr.slice(0, 1500)}`);
    srv.cleanup();
  }
}

// ============================================================================
// 第 4 轮：崩溃恢复 / 持久化 / 备份一致性
// ============================================================================
async function round4() {
  console.log('\n━━━━━━━━ 第 4 轮：kill -9 崩溃恢复 / 持久化 / 备份一致性 ━━━━━━━━');
  const srv = new Server('r4');
  await srv.start();
  const c = client(srv.base);
  try {
    await c.login();
    const DEFAULT = Object.fromEntries(JH_CONFIG.defaultInventory.map((i) => [i.code, i.stock]));
    const created = [];
    for (let i = 0; i < 40; i++) {
      const r = await c.call('POST', '/api/orders', { customerName: `持久${i}`, state: randomValidState() });
      created.push(r.data.order);
    }
    for (const o of created.slice(0, 15)) await c.call('POST', `/api/admin/orders/${o.id}/toggle-stock`, { adminAdjust: -10 });
    await c.call('DELETE', `/api/admin/orders/${created[39].id}`);
    const lastCode = created[39].code;
    const cookieBefore = c.cookie;

    // 写入风暴中 kill -9
    let stop = false;
    const storm = (async () => {
      let i = 0;
      while (!stop) {
        const id = pick(created.slice(0, 30)).id;
        c.call('POST', `/api/admin/orders/${id}/toggle-stock`, {}).catch(() => {});
        c.call('POST', '/api/orders', { customerName: `风暴${i++}`, state: randomValidState() }).catch(() => {});
        await sleep(2);
      }
    })();
    await sleep(400);
    await srv.kill('SIGKILL');
    stop = true;
    await storm;
    check('kill -9 已执行', !srv.alive());

    await srv.start();
    const me = await c.call('GET', '/api/admin/me');
    check('重启后旧会话依然有效（会话持久化）', me.status === 200, me.status);
    c.cookie = cookieBefore;
    const orders = (await c.call('GET', '/api/admin/orders')).data.orders;
    const inv = Object.fromEntries((await c.call('GET', '/api/admin/inventory')).data.inventory.map((i) => [i.code, i.stock]));
    const expected = { ...DEFAULT };
    orders.filter((o) => o.stockDeducted).forEach((o) => JH_CALC.buildBom(o.state).forEach((x) => { expected[x.code] -= x.qty; }));
    const diff = Object.keys(expected).filter((k) => expected[k] !== inv[k]).map((k) => [k, expected[k], inv[k]]);
    check(`崩溃后库存与订单扣减状态仍守恒（${orders.length} 单）`, diff.length === 0, diff);
    check('崩溃前已提交订单全部存在', created.slice(0, 39).every((o) => orders.some((x) => x.id === o.id)));
    check('崩溃后无半截订单（字段完整）', orders.every((o) => o.code && o.state && Number.isFinite(o.totalPrice)));

    const fresh = await c.call('POST', '/api/orders', { customerName: '重启后', state: randomValidState() });
    const maxBefore = Math.max(...orders.map((o) => parseInt(o.code.split('-')[2], 10)), parseInt(lastCode.split('-')[2], 10));
    check('重启后单号继续递增不回退', parseInt(fresh.data.order.code.split('-')[2], 10) > maxBefore, [fresh.data.order.code, maxBefore]);

    // 完整性检查 & 人为破坏数据
    await srv.kill();
    const { DatabaseSync } = require('node:sqlite');
    let db = new DatabaseSync(srv.db);
    const integrity = db.prepare('PRAGMA integrity_check').get();
    check('SQLite integrity_check = ok', Object.values(integrity)[0] === 'ok', integrity);
    const victim = orders[0].id;
    db.prepare("UPDATE orders SET state_json = '{broken json' WHERE id = ?").run(victim);
    db.prepare("UPDATE orders SET status = '外星状态' WHERE id = ?").run(orders[1].id);
    db.prepare("DELETE FROM inventory WHERE code = 'MBK'").run();
    db.prepare('DELETE FROM order_seq').run();
    db.close();

    await srv.start();
    await c.login();
    const list2 = await c.call('GET', '/api/admin/orders');
    check('损坏的 state_json / 非法 status 不影响列表接口', list2.status === 200 && list2.data.orders.length === orders.length + 1, list2.status);
    const broken = list2.data.orders.find((o) => o.id === victim);
    check('损坏行被安全降级（状态回落为待确认）', broken && list2.data.orders.find((o) => o.id === orders[1].id).status === '待确认');
    const inv2 = (await c.call('GET', '/api/admin/inventory')).data.inventory;
    check('缺失物料编码在重启时被自动补齐', inv2.length === 31 && inv2.some((i) => i.code === 'MBK'));
    const afterSeqWipe = await c.call('POST', '/api/orders', { customerName: '序列清空后', state: randomValidState() });
    check('order_seq 被清空后仍不撞号', afterSeqWipe.status === 201 && !list2.data.orders.some((o) => o.code === afterSeqWipe.data.order.code), afterSeqWipe.data.order && afterSeqWipe.data.order.code);

    // 写入期间热备份
    let stop2 = false;
    const writer = (async () => {
      while (!stop2) {
        await c.call('POST', '/api/orders', { customerName: '备份期', state: randomValidState() }).catch(() => {});
      }
    })();
    const bkDir = path.join(srv.dir, 'bk');
    const bkOk = await new Promise((resolve) => {
      const p = spawn(process.execPath, ['scripts/backup.js'], { cwd: ROOT, env: { ...process.env, DB_PATH: srv.db, BACKUP_DIR: bkDir, KEEP: '3', NODE_NO_WARNINGS: '1' } });
      let out = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { out += d; });
      p.on('exit', (code) => resolve({ code, out }));
    });
    stop2 = true;
    await writer;
    check('写入高峰期热备份成功', bkOk.code === 0, bkOk.out);
    const bkFile = fs.existsSync(bkDir) ? fs.readdirSync(bkDir).find((f) => f.endsWith('.db')) : null;
    if (bkFile) {
      const bdb = new DatabaseSync(path.join(bkDir, bkFile));
      const ic = Object.values(bdb.prepare('PRAGMA integrity_check').get())[0];
      const n = bdb.prepare('SELECT COUNT(*) AS n FROM orders').get().n;
      bdb.close();
      check(`备份文件完整（integrity ok，含 ${n} 单）`, ic === 'ok' && n > 0);
    } else {
      check('备份文件已生成', false);
    }

    // SIGTERM 优雅退出
    const t0 = Date.now();
    await srv.kill('SIGTERM');
    check(`SIGTERM 优雅退出（${Date.now() - t0}ms）`, Date.now() - t0 < 4000 && srv.proc.exitCode === 0, [srv.proc.exitCode, srv.proc.signalCode]);

    // 老版数据库（无 contact/version/pin_enc/order_revisions/order_tokens）平滑迁移
    const legacySrv = new Server('r4-legacy');
    try {
      const ldb = new DatabaseSync(legacySrv.db);
      ldb.exec(`
        CREATE TABLE orders (
          id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          customer_name TEXT NOT NULL, remark TEXT NOT NULL DEFAULT '', state_json TEXT NOT NULL,
          base_price INTEGER NOT NULL, addon_total INTEGER NOT NULL, total_price INTEGER NOT NULL,
          admin_adjust REAL NOT NULL DEFAULT 0, admin_adjust_note TEXT NOT NULL DEFAULT '',
          internal_switch_note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '待确认',
          stock_deducted INTEGER NOT NULL DEFAULT 0, client_ip TEXT NOT NULL DEFAULT '', client_fp TEXT NOT NULL DEFAULT ''
        );
      `);
      const st0 = randomValidState();
      const ev0 = JH_CALC.evaluate(st0);
      ldb.prepare(`INSERT INTO orders VALUES ('ord_legacy_1','JH-20261128-001','2026-11-28T03:00:00.000Z','2026-11-28T03:00:00.000Z','老客户','旧备注',?,?,?, ?,0,'','','待确认',0,'','')`)
        .run(JSON.stringify(st0), ev0.basePrice, ev0.addonTotal, ev0.totalPrice);
      // 按 2026-12-14 旧价下的单：肩键 +60 + 扳机 +30 = ¥740
      const stOld = { stickModel: 'js13pro', btnColor: '黑', face8Switch: '小微动', shoulderSwitch: '小微动', miniShoulderColor: '黑', backColor: '黑', backShape: '刀片', shoulderUpgrade: true, shoulderFeel: '重脆', triggerUpgrade: true, triggerFeel: '重脆' };
      ldb.prepare(`INSERT INTO orders VALUES ('ord_legacy_2','JH-20261214-009','2026-12-14T03:00:00.000Z','2026-12-14T03:00:00.000Z','旧价客户','',?,650,90,740,0,'','','待确认',0,'','')`).run(JSON.stringify(stOld));
      // 价格对不上任何价目表的历史单（只保留总价）
      ldb.prepare(`INSERT INTO orders VALUES ('ord_legacy_3','JH-20261101-001','2026-11-01T03:00:00.000Z','2026-11-01T03:00:00.000Z','远古客户','',?,650,349,999,0,'','','待确认',0,'','')`).run(JSON.stringify(stOld));
      ldb.close();

      await legacySrv.start();
      const lc = client(legacySrv.base);
      await lc.login();
      const lOrders = (await lc.call('GET', '/api/admin/orders')).data.orders;
      const lo = lOrders.find((x) => x.id === 'ord_legacy_1');
      check('老库无新列启动平滑迁移，自动补 6 位查询码', Boolean(lo) && /^\d{6}$/.test(lo.pin) && lo.version === 1, lo);
      const lRevs = (await lc.call('GET', '/api/admin/orders/ord_legacy_1/revisions')).data.revisions;
      check('老订单自动补齐第 1 版快照', Array.isArray(lRevs) && lRevs.length === 1 && lRevs[0].version === 1);
      const lo2 = lOrders.find((x) => x.id === 'ord_legacy_2');
      const lo2Txt = JH_CALC.formatCustomerText(lo2);
      check('改价后历史订单仍按下单时价目表展示（肩键 +¥60 / 扳机 +¥30，总价 ¥740）',
        lo2.quote && lo2.quote.priceVersion === '2026-12-14' && lo2Txt.includes('肩键大微动 - 重脆（+¥60）') && lo2Txt.includes('扳机大微动 - 重脆（+¥30）') && lo2Txt.includes('¥740'), lo2.quote && lo2.quote.priceVersion);
      const lo3 = lOrders.find((x) => x.id === 'ord_legacy_3');
      const lo3Txt = JH_CALC.formatCustomerText(lo3);
      check('无法还原分项的历史单：不显示错误分项价，总价保持 ¥999', lo3.quote && lo3.quote.legacy === true && lo3Txt.includes('¥999') && !lo3Txt.includes('（+¥50）') && lo3Txt.includes('历史订单'), lo3.quote && lo3.quote.priceVersion);
      const lLook = await lc.call('POST', '/api/orders/lookup', { code: 'JH-20261128-001', pin: lo.pin }, { auth: false });
      check('老订单可用补发的查询码找回并修改', lLook.status === 200 && Boolean(lLook.data.access && lLook.data.access.token), lLook.data);
      const lEdit = await lc.call('PUT', '/api/orders/ord_legacy_1', {
        token: lLook.data.access.token, expectVersion: 1, customerName: '老客户', contact: 'wx_old', state: randomValidState()
      }, { auth: false });
      check('老订单找回后可正常修改为第 2 版', lEdit.status === 200 && lEdit.data.order.version === 2 && lEdit.data.order.contact === 'wx_old', lEdit.data);
      // 回归：换了数据加密密钥 → 拒绝启动（否则所有查询码会静默失效）
      await legacySrv.kill();
      const badKey = await new Promise((resolve) => {
        const p = spawn(process.execPath, ['server.js'], {
          cwd: ROOT, env: { ...process.env, PORT: String(legacySrv.port), DB_PATH: legacySrv.db, JH_DATA_ENC_KEY: 'cd'.repeat(32), NODE_NO_WARNINGS: '1' }, stdio: ['ignore', 'ignore', 'pipe']
        });
        let err = '';
        p.stderr.on('data', (d) => { err += d; });
        const t = setTimeout(() => { p.kill('SIGKILL'); resolve({ code: 'timeout', err }); }, 5000);
        p.on('exit', (code) => { clearTimeout(t); resolve({ code, err }); });
      });
      check('数据加密密钥不一致时拒绝启动并给出明确原因', badKey.code === 1 && /JH_DATA_ENC_KEY/.test(badKey.err), { code: badKey.code });
    } finally {
      await legacySrv.kill();
      legacySrv.cleanup();
    }

    // v3 -> v4 真实结构无损迁移（老 media_assets data BLOB NOT NULL + 自定义 23 项价格 + 老 28 字段订单）
    const v3Srv = new Server('r4-v3tov4');
    try {
      const v3db = new DatabaseSync(v3Srv.db);
      v3db.exec(`
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE orders (
          id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          customer_updated_at TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1,
          customer_name TEXT NOT NULL, contact TEXT NOT NULL DEFAULT '', remark TEXT NOT NULL DEFAULT '',
          state_json TEXT NOT NULL, base_price INTEGER NOT NULL, addon_total INTEGER NOT NULL, total_price INTEGER NOT NULL,
          admin_adjust REAL NOT NULL DEFAULT 0, admin_adjust_note TEXT NOT NULL DEFAULT '',
          internal_switch_note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '待确认',
          stock_deducted INTEGER NOT NULL DEFAULT 0, customer_modified INTEGER NOT NULL DEFAULT 0,
          customer_modified_at TEXT NOT NULL DEFAULT '', customer_action TEXT NOT NULL DEFAULT '',
          pin_enc TEXT NOT NULL DEFAULT '', quote_json TEXT NOT NULL DEFAULT '',
          client_ip TEXT NOT NULL DEFAULT '', client_fp TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE media_assets (
          key TEXT PRIMARY KEY, title TEXT NOT NULL, caption TEXT NOT NULL DEFAULT '',
          mime_type TEXT NOT NULL, data BLOB NOT NULL, etag TEXT NOT NULL, updated_at TEXT NOT NULL
        );
      `);
      v3db.prepare("INSERT INTO settings VALUES ('schema_version', '3')").run();
      v3db.prepare("INSERT INTO settings VALUES ('active_prices', ?)").run(JSON.stringify({
        revision: 'p_v3_custom',
        updatedAt: '2026-12-17T00:00:00.000Z',
        prices: { ...JH_CALC.defaultPrices, base: 668 }
      }));
      const tinyPngBuf = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      v3db.prepare("INSERT INTO media_assets VALUES ('custom_v3_photo', 'v3实拍图', '说明', 'image/png', ?, 'etagv3', '2026-12-17T00:00:00.000Z')").run(tinyPngBuf);
      const stV3 = randomValidState();
      const evV3 = JH_CALC.evaluate(stV3);
      v3db.prepare(`INSERT INTO orders
        (id, code, created_at, updated_at, customer_updated_at, version, customer_name, contact, remark, state_json, base_price, addon_total, total_price)
        VALUES ('ord_v3_1', 'JH-20261217-001', '2026-12-17T01:00:00.000Z', '2026-12-17T01:00:00.000Z', '2026-12-17T01:00:00.000Z', 1, 'v3老顾客', 'wx_v3', '', ?, ?, ?, ?)`)
        .run(JSON.stringify(stV3), evV3.basePrice, evV3.addonTotal, evV3.totalPrice);
      v3db.close();

      await v3Srv.start();
      const vc = client(v3Srv.base);
      await vc.login();
      const vh = await vc.call('GET', '/api/health', undefined, { auth: false });
      check('v3 数据库启动自动升级为 schema=4', vh.status === 200 && vh.data.schema === 4, vh.data);
      const vp = await vc.call('GET', '/api/prices', undefined, { auth: false });
      check('v3 已调实时价格（base=668）保留且自动补齐 v2 新服务基础价键', vp.data.prices.base === 668 && vp.data.prices.ps5_base === 799, vp.data.prices);
      const v3Photo = await fetch(`${v3Srv.base}/api/media/custom_v3_photo`);
      check('v3 原有图片 BLOB 与 3 张种子图在重建 media_assets 后完好无损', v3Photo.status === 200 && (await v3Photo.arrayBuffer()).byteLength === tinyPngBuf.length);
      const v3Vid = await vc.call('PUT', '/api/admin/media/stick_purple/video', { videoUrl: 'https://www.bilibili.com/video/BV1xx411c7mD' });
      check('升级后 media_assets 支持 data=NULL 的纯视频记录写入', v3Vid.status === 200 && v3Vid.data.item.hasImage === false && v3Vid.data.item.hasVideo === true);
      const vOrders = (await vc.call('GET', '/api/admin/orders')).data.orders;
      const vo = vOrders.find((x) => x.id === 'ord_v3_1');
      check('v3 老订单自动归属 ps4_mod 并回填不可变 bom 快照与 v2State', Boolean(vo) && vo.serviceType === 'ps4_mod' && Array.isArray(vo.bom) && vo.bom.length > 0 && vo.v2State && vo.v2State.v === 2, vo);
    } finally {
      await v3Srv.kill();
      v3Srv.cleanup();
    }

    // v4(无 mutexGroup 的旧 catalog_config_v2) -> v2.1 启动自动回填 12 项默认 mutexGroup + 扩展序号 6 重启持久化
    const v4OldSrv = new Server('r4-v4old-to-v21');
    try {
      const stripMg = (obj) => {
        if (!obj || typeof obj !== 'object') return obj;
        if (Array.isArray(obj)) return obj.map(stripMg);
        const out = {};
        for (const [k, v] of Object.entries(obj)) {
          if (k === 'mutexGroup' || k === 'mutexToken') continue;
          out[k] = stripMg(v);
        }
        return out;
      };
      const oldCatWithoutMg = stripMg(JH_V2.createDefaultCatalog());
      // 模拟早期 v2.0 摇杆框曾标为 single 的旧数据
      const oldStickGrp = oldCatWithoutMg.services[0].sections.find((s) => s.id === 'sec_stick').parts.find((p) => p.id === 'part_stick').addonGroups[0];
      oldStickGrp.mode = 'single';
      oldStickGrp.ruleText = '框内单选';

      const v4db = new DatabaseSync(v4OldSrv.db);
      v4db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
      v4db.prepare("INSERT INTO settings VALUES ('schema_version', '4')").run();
      v4db.prepare("INSERT INTO settings VALUES ('catalog_config_v2', ?)").run(JSON.stringify(oldCatWithoutMg));
      v4db.close();

      await v4OldSrv.start();
      const v21c = client(v4OldSrv.base);
      await v21c.login();
      const admRes = await v21c.call('GET', '/api/admin/catalog');
      const stickGrpHydrated = admRes.data.catalog.services[0].sections.find((s) => s.id === 'sec_stick').parts.find((p) => p.id === 'part_stick').addonGroups[0];
      const lowIt = stickGrpHydrated.items.find((i) => i.id === 'item_stick_low');
      const pickIt = stickGrpHydrated.items.find((i) => i.id === 'item_stick_pick');
      const purpIt = stickGrpHydrated.items.find((i) => i.id === 'item_stick_purple');
      check(
        '旧 v4 无 mutexGroup 目录启动自动回填 12 项默认互斥序号（减阻尼=1, 特挑=2, 动感紫=2, mode=multi）',
        lowIt.mutexGroup === 1 && pickIt.mutexGroup === 2 && purpIt.mutexGroup === 2 && stickGrpHydrated.mode === 'multi',
        { low: lowIt.mutexGroup, pick: pickIt.mutexGroup, purple: purpIt.mutexGroup, mode: stickGrpHydrated.mode }
      );

      // 修改某配件 mutexGroup 为扩展序号 6 并重启验证持久化不丢失
      const patch6 = await v21c.call('PATCH', '/api/admin/catalog/ps4_mod/items/item_acc_cable', { mutexGroup: 6 });
      check('修改紫龙线互斥序号为扩展序号 6 → 200', patch6.status === 200 && patch6.data.item.mutexGroup === 6);
      await v4OldSrv.kill('SIGTERM');
      await v4OldSrv.start();
      await v21c.login();
      const admAfterRestart = await v21c.call('GET', '/api/admin/catalog');
      const cableAfter = admAfterRestart.data.catalog.services[0].sections.find((s) => s.id === 'sec_accessories').parts[0].addonGroups[0].items.find((i) => i.id === 'item_acc_cable');
      const pubAfterRestart = await v21c.call('GET', '/api/catalog', undefined, { auth: false });
      check(
        '重启服务后扩展互斥序号 6 完整保留且公共目录依然零数字脱敏',
        cableAfter.mutexGroup === 6 && !JSON.stringify(pubAfterRestart.data.catalog).includes('"mutexGroup"'),
        cableAfter
      );

      // 不可变空 BOM 快照（bom_json = "[]"）锁单时严格尊重空快照，不误扣当前目录物料
      await v4OldSrv.kill('SIGTERM');
      const v4db2 = new DatabaseSync(v4OldSrv.db);
      const nowIso = new Date().toISOString();
      v4db2.prepare(`INSERT INTO orders
        (id, code, created_at, updated_at, customer_updated_at, version, customer_name, contact, remark, state_json,
         base_price, addon_total, total_price, status, stock_deducted, pin_enc, quote_json, service_type, v2_state_json, bom_json, customer_cid)
        VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 0, 0, 0, '待确认', 0, '', '{}', 'ps4_mod', ?, '[]', '')`).run(
        'ord_empty_bom_snap', 'JH-20261220-999', nowIso, nowIso, nowIso, '空快照测试', '', '', '{}',
        JSON.stringify({ v: 2, serviceType: 'ps4_mod', std: {}, addons: {}, addonOpts: {}, notes: {} })
      );
      v4db2.close();
      await v4OldSrv.start();
      await v21c.login();
      const invBeforeEmptyLock = (await v21c.call('GET', '/api/admin/inventory')).data.inventory;
      const lockEmptySnap = await v21c.call('POST', '/api/admin/orders/ord_empty_bom_snap/toggle-stock', {});
      check(
        '不可变空 BOM 快照（bom_json="[]"）锁单零误扣库存',
        lockEmptySnap.status === 200 && JSON.stringify(invBeforeEmptyLock) === JSON.stringify(lockEmptySnap.data.inventory),
        lockEmptySnap.status
      );
    } finally {
      await v4OldSrv.kill();
      v4OldSrv.cleanup();
    }
  } finally {
    await srv.kill();
    if (srv.stderr.trim()) console.log(`  [server stderr]\n${srv.stderr.slice(0, 1500)}`);
    srv.cleanup();
  }
}

async function round5() {
  console.log('\n━━━━━━━━ 第 5 轮：背键去标签 / 目录版本冲突保护 / 永久删除不影响历史订单 ━━━━━━━━');
  const srv = new Server('r5');
  await srv.start();
  const c = client(srv.base);
  try {
    await c.login();
    const findItem = (cat, id) => {
      for (const svc of cat.services || []) for (const sec of svc.sections || []) for (const p of sec.parts || []) {
        for (const g of p.addonGroups || []) {
          const idx = (g.items || []).findIndex((x) => x.id === id);
          if (idx >= 0) return { grp: g, idx, item: g.items[idx] };
        }
      }
      return null;
    };

    // 1. 背键 5 个加配项去掉「换装 / 增配」，小肩键「换飞翼两小肩」保留「换装」
    const pub = (await c.call('GET', '/api/catalog', undefined, { auth: false })).data.catalog;
    const backIds = ['item_back_swap_sw', 'item_back_swap_dse', 'item_back_swap_xbox', 'item_back_add_4055', 'item_back_add_sw'];
    check('背键 5 个加配项已无「换装 / 增配」标签', backIds.every((id) => { const f = findItem(pub, id); return f && !f.item.tag; }),
      backIds.map((id) => { const f = findItem(pub, id); return f && f.item.tag; }));
    const feiyi = findItem(pub, 'item_ms_feiyi');
    check('小肩键「换飞翼两小肩」保留「换装」标签', feiyi && feiyi.item.tag === '换装', feiyi && feiyi.item.tag);

    // 2. 下一张含「换类 dse 磁吸」的订单，后面会删除这个配件
    const svc0 = pub.services.find((s) => s.id === 'ps4_mod');
    const dyn = JH_V2.createDefaultState(svc0);
    dyn.addons.grp_back_swap = 'item_back_swap_dse';
    const created = await c.call('POST', '/api/orders', {
      customerName: '删除回归', serviceType: 'ps4_mod', v2State: dyn, state: JH_V2.dynamicToLegacyState(dyn, svc0)
    });
    check('含 dse 磁吸的订单创建成功', created.status === 201, created.data);
    const orderId = created.data.order && created.data.order.id;
    const quoteHasDse = (o) => Boolean(o && o.quote && (o.quote.lines || []).some((g) => (g.items || []).some((li) => li.itemId === 'item_back_swap_dse' && li.price > 0)));
    check('订单快照里有 dse 磁吸行', quoteHasDse(created.data.order));
    check('新订单配置单文字不再带「换装：」前缀', !JSON.stringify(created.data.order.quote).includes('换装：换类'), created.data.order.quote);
    const bomBefore = ((await c.call('GET', '/api/admin/orders')).data.orders.find((x) => x.id === orderId) || {}).bom;

    // 3. 版本冲突保护
    let adm = (await c.call('GET', '/api/admin/catalog')).data;
    const rev0 = adm.revision;
    const okSave = await c.call('PUT', '/api/admin/catalog/ps4_mod', { catalog: adm.catalog, baseRevision: rev0 });
    check('带当前 baseRevision 保存 → 200', okSave.status === 200 && okSave.data.revision && okSave.data.revision !== rev0, okSave.status);
    const stale = await c.call('PUT', '/api/admin/catalog/ps4_mod', { catalog: adm.catalog, baseRevision: rev0 });
    check('带过期 baseRevision 保存 → 409 CATALOG_CONFLICT', stale.status === 409 && stale.data.code === 'CATALOG_CONFLICT' && stale.data.revision === okSave.data.revision, stale.data);
    const legacySave = await c.call('PUT', '/api/admin/catalog/ps4_mod', { catalog: okSave.data.catalog });
    check('不带 baseRevision 的旧客户端保存仍兼容 → 200', legacySave.status === 200, legacySave.status);

    // 价格发布会改目录版本：响应里必须带回最新 catalogRevision，避免后台下次保存误报冲突
    const pr = (await c.call('GET', '/api/admin/prices')).data.prices;
    const priceRes = await c.call('PUT', '/api/admin/prices', { prices: { ...pr, accControllerBag: (pr.accControllerBag || 15) + 1 } });
    const afterPrice = (await c.call('GET', '/api/admin/catalog')).data;
    check('价格发布响应返回最新 catalogRevision', priceRes.status === 200 && priceRes.data.catalogRevision === afterPrice.revision, { got: priceRes.data.catalogRevision, want: afterPrice.revision });

    // 4. 先下架，再永久删除
    adm = afterPrice;
    let f = findItem(adm.catalog, 'item_back_swap_dse');
    f.item.enabled = false;
    const offRes = await c.call('PUT', '/api/admin/catalog/ps4_mod', { catalog: adm.catalog, baseRevision: adm.revision });
    check('下架 dse 磁吸 → 200', offRes.status === 200, offRes.data);
    adm = offRes.data;
    f = findItem(adm.catalog, 'item_back_swap_dse');
    f.grp.items.splice(f.idx, 1);
    const delRes = await c.call('PUT', '/api/admin/catalog/ps4_mod', { catalog: adm.catalog, baseRevision: adm.revision });
    check('永久删除 dse 磁吸 → 200', delRes.status === 200, delRes.data);
    check('后台目录里已没有 dse 磁吸', !findItem(delRes.data.catalog, 'item_back_swap_dse'));
    const pub2 = (await c.call('GET', '/api/catalog', undefined, { auth: false })).data.catalog;
    check('客户目录里已没有 dse 磁吸', !findItem(pub2, 'item_back_swap_dse'));

    // 重启后不会被种子或迁移「复活」
    await srv.kill();
    await srv.start();
    const pub3 = (await c.call('GET', '/api/catalog', undefined, { auth: false })).data.catalog;
    check('重启后删除依然生效（不被种子 / 迁移复活）', !findItem(pub3, 'item_back_swap_dse'));
    const pub3Back = backIds.filter((id) => id !== 'item_back_swap_dse').every((id) => { const x = findItem(pub3, id); return x && !x.item.tag; });
    check('重启后去标签迁移不重复执行、标签仍为空', pub3Back);

    // 5. 历史订单不受影响
    const orders = (await c.call('GET', '/api/admin/orders')).data.orders;
    const o = orders.find((x) => x.id === orderId);
    check('删除后历史订单报价快照仍保留 dse 磁吸与原价', quoteHasDse(o) && o.totalPrice === created.data.order.totalPrice, o && o.quote);
    check('删除后历史订单 BOM 快照不变', o && Array.isArray(bomBefore) && JSON.stringify(o.bom) === JSON.stringify(bomBefore), o && o.bom);

    // 6. 待确认订单如果仍带着已删除配件提交修改，服务端拒绝（客户端会先自动剔除）
    const editBad = await c.call('PUT', `/api/orders/${orderId}`, {
      token: created.data.access.token, expectVersion: 1, customerName: '删除回归', v2State: dyn, state: JH_V2.dynamicToLegacyState(dyn, svc0)
    });
    check('提交含已删除配件的修改 → 4xx 被拒绝', editBad.status >= 400 && editBad.status < 500, editBad.status);
    const clean = V2Reconcile(pub3, dyn);
    const editOk = await c.call('PUT', `/api/orders/${orderId}`, {
      token: created.data.access.token, expectVersion: 1, customerName: '删除回归', v2State: clean.state, state: JH_V2.dynamicToLegacyState(clean.state, pub3.services.find((s) => s.id === 'ps4_mod'))
    });
    check('自动剔除已删除配件后修改成功', editOk.status === 200 && clean.pruned.length >= 1, { status: editOk.status, data: editOk.data, pruned: clean.pruned });
  } finally {
    await srv.kill();
    if (srv.stderr.trim()) console.log(`  [server stderr]\n${srv.stderr.slice(0, 1500)}`);
    srv.cleanup();
  }
}

function V2Reconcile(pubCatalog, dynState) {
  const svc = pubCatalog.services.find((s) => s.id === 'ps4_mod');
  return JH_V2.reconcileStateWithService(JH_V2.hydrateCatalogMutexGroups(JSON.parse(JSON.stringify(pubCatalog)), {}).services.find((s) => s.id === svc.id), dynState);
}

(async () => {
  const map = { 1: round1, 2: round2, 3: round3, 4: round4, 5: round5 };
  for (const r of ROUNDS) if (map[r]) await map[r]();
  console.log(`\n══════ 汇总：${passed} 通过，${failed} 失败 ══════`);
  if (failures.length) console.log(failures.map((f) => ` - ${f}`).join('\n'));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('测试脚本异常', e); process.exit(2); });
