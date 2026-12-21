#!/usr/bin/env node
/**
 * 鲸海工作室后端 · 验收自测脚本（对应开发文档第六节 7 项自检清单 + 若干边界用例）
 *
 * 用法：
 *   1) 先启动服务：DB_PATH=/tmp/jh-test.db PORT=18090 node server.js
 *   2) BASE=http://127.0.0.1:18090 ADMIN_PWD=******* node scripts/selftest.js
 *
 *   线上冒烟（经 Nginx 子路径）：BASE=https://119.91.63.248/order SKIP_DESTRUCTIVE=1 node scripts/selftest.js
 *   （SKIP_DESTRUCTIVE=1 时跳过登录爆破锁定、改密、重置库存等会影响线上数据的用例）
 *
 * 注意：本脚本会创建并删除测试订单；请勿对正式库运行完整模式。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const BASE = (process.env.BASE || 'http://127.0.0.1:8090').replace(/\/+$/, '');
const ADMIN_PWD = process.env.ADMIN_PWD || '*******';
const SKIP_DESTRUCTIVE = process.env.SKIP_DESTRUCTIVE === '1';
if (BASE.startsWith('https://') && process.env.INSECURE_TLS === '1') {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
}

const { JH_CALC, PRICE_TABLES, CURRENT_PRICE_VERSION } = require(path.join(__dirname, '..', 'js', 'catalog.js'));
const JH_V2 = require(path.join(__dirname, '..', 'js', 'catalog-v2.js'));

let cookie = '';
const createdIds = new Set(); // 记录本次自测创建的订单，结束时精确清理，绝不误删真实订单
let passed = 0;
let failed = 0;
const fakeIp = () => `10.${rand(255)}.${rand(255)}.${rand(255)}`;
function rand(n) { return Math.floor(Math.random() * n); }

async function call(method, p, body, { ip, auth = true, headers = {} } = {}) {
  const h = { Accept: 'application/json', ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (auth && cookie) h.Cookie = cookie;
  if (ip) h['X-Real-IP'] = ip;
  const res = await fetch(`${BASE}${p}`, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const setCookie = res.headers.get('set-cookie');
  let data = null;
  const text = await res.text();
  try { data = JSON.parse(text); } catch { data = text; }
  if (method === 'POST' && p === '/api/orders' && data && data.order && data.order.id) createdIds.add(data.order.id);
  return { status: res.status, data, setCookie, headers: res.headers };
}

function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  ✅ ${name}`);
  } else {
    failed += 1;
    console.log(`  ❌ ${name}${detail !== undefined ? `\n     → ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  }
}

const baseState = {
  shellUpgrade: '', shellType: '', shellSkinColor: '', shellColorNote: '',
  stickModel: 'js13pro', stickUpgrade: '', stickSide: '',
  capUpgrade: false, capModel: '',
  btnColor: '黑', btnUpgrade: '', btnUvColor: '',
  funcUpgrades: [],
  face8Switch: '小微动', shoulderSwitch: '小微动', shoulderUpgrade: false, shoulderFeel: '',
  triggerUpgrade: false, triggerFeel: '',
  miniShoulderColor: '黑', miniShoulderUpgrade: false,
  backColor: '黑', backShape: '刀片', backUpgrade: '', backUpColor: '', backUpShape: '',
  accessories: []
};

const richState = {
  ...baseState,
  shellUpgrade: 'purple_clear',
  stickUpgrade: 'cherry_pick', stickSide: '双边',
  capUpgrade: true, capModel: '动感1号',
  funcUpgrades: ['menu_sw', 'touchpad_sw'],
  triggerUpgrade: true, triggerFeel: '硬脆',
  shoulderUpgrade: true, shoulderFeel: '硬脆',
  backUpgrade: 'add_sw', backUpColor: '白', backUpShape: '圆点'
};

(async () => {
  console.log(`\n鲸海工作室后端自测  BASE=${BASE}\n`);

  // ---------------------------------------------------------------- 1
  console.log('【1】前端源码不含默认密码字面量 & v2 动态目录价目一致性');
  const root = path.join(__dirname, '..');
  for (const f of ['js/catalog.js', 'js/catalog-v2.js', 'admin.html', 'index.html']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    check(`${f} 中搜不到 *******`, !src.includes('*******'));
  }

  const idxSrc = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const seedCat = JH_V2.createDefaultCatalog();
  const seedMergedPrices = JH_V2.buildMergedPriceMap(seedCat, {});
  const priceKeys = Object.keys(PRICE_TABLES[CURRENT_PRICE_VERSION]);
  check(
    `v2 默认目录种子完整覆盖全部 ${priceKeys.length} 项基准价目且金额一致`,
    priceKeys.every((k) => seedMergedPrices[k] === PRICE_TABLES[CURRENT_PRICE_VERSION][k]),
    priceKeys.filter((k) => seedMergedPrices[k] !== PRICE_TABLES[CURRENT_PRICE_VERSION][k])
  );
  check('选配页已切换为 v2 动态目录渲染且无写死旧价', idxSrc.includes('catalog-v2.js') && !/大微动[\s\S]{0,200}?up-price">\+¥(60|30)</.test(idxSrc));

  // ---------------------------------------------------------------- 7（静态 / 健康 / 公共目录脱敏）
  console.log('【7】静态资源、API 路径与公共目录脱敏');
  for (const p of ['/', '/index.html', '/admin.html', '/css/style.css', '/js/catalog.js', '/js/catalog-v2.js', '/assets/logo.png']) {
    const r = await fetch(`${BASE}${p}`);
    check(`GET ${p} → 200`, r.status === 200, r.status);
  }
  const health = await call('GET', '/api/health');
  check('GET /api/health → 200 且 ok', health.status === 200 && health.data.ok === true && health.data.service === 'jinghai-studio-order', health);
  check(
    '健康检查返回 v2.1.0 / schema=4 / priceRevision / catalogRevision',
    health.data.version === '2.1.0'
      && health.data.schema === 4
      && health.data.priceVersion === CURRENT_PRICE_VERSION
      && Boolean(health.data.priceRevision)
      && Boolean(health.data.catalogRevision),
    health.data
  );

  const pubCatRes = await call('GET', '/api/catalog', undefined, { auth: false });
  const pubCatStr = JSON.stringify(pubCatRes.data && pubCatRes.data.catalog);
  check(
    'GET /api/catalog → 200 且含 4 个一级服务（PS4 已上线 + 3 个预留）',
    pubCatRes.status === 200 && pubCatRes.data.catalog && pubCatRes.data.catalog.version === 2 && pubCatRes.data.catalog.services.length >= 4,
    pubCatRes.data
  );
  check(
    'GET /api/catalog 严格脱敏：零 enabled:false、零 mutexGroup、零后台数字标号',
    !pubCatStr.includes('"enabled":false')
      && !pubCatStr.includes('"mutexGroup"')
      && !/"(backendNum|itemNum|optNum|addonGroupNum|optGroupNum|seedPrice)"/.test(pubCatStr)
  );
  const pubPs4 = (pubCatRes.data.catalog.services || []).find((s) => s.id === 'ps4_mod');
  const pubStickItems = pubPs4.sections.find((s) => s.id === 'sec_stick').parts.find((p) => p.id === 'part_stick').addonGroups[0].items;
  const tokLow = (pubStickItems.find((i) => i.id === 'item_stick_low') || {}).mutexToken;
  const tokPick = (pubStickItems.find((i) => i.id === 'item_stick_pick') || {}).mutexToken;
  const tokPurple = (pubStickItems.find((i) => i.id === 'item_stick_purple') || {}).mutexToken;
  check(
    '公共目录摇杆 3 项携带无数字 mutexToken 且满足 t(减阻尼) !== t(特挑) === t(动感紫)',
    /^mx_[a-z]+$/.test(tokLow || '')
      && /^mx_[a-z]+$/.test(tokPick || '')
      && tokLow !== tokPick
      && tokPick === tokPurple,
    { tokLow, tokPick, tokPurple }
  );

  // 数据库详情图验证（shell_oem / shell_skin_40 / shell_skin_60 已自动入库）
  const mediaList = await call('GET', '/api/media', undefined, { auth: false });
  check('GET /api/media → 200 且已预置 3 张外壳详情图', mediaList.status === 200 && Array.isArray(mediaList.data.media)
    && ['shell_oem', 'shell_skin_40', 'shell_skin_60'].every((k) => mediaList.data.media.some((m) => m.key === k)), mediaList.data);
  for (const mk of ['shell_oem', 'shell_skin_40', 'shell_skin_60']) {
    const mr = await fetch(`${BASE}/api/media/${mk}`);
    const ct = mr.headers.get('content-type') || '';
    const buf = await mr.arrayBuffer();
    check(`GET /api/media/${mk} → 200 image (${buf.byteLength}B)`, mr.status === 200 && ct.startsWith('image/') && buf.byteLength > 10000, [mr.status, ct, buf.byteLength]);
  }
  const seedBypass = await fetch(`${BASE}/assets/seed-media/shell_oem.jpg`);
  check('静态路径 /assets/seed-media/* 不可绕过直接访问（404）', seedBypass.status === 404, seedBypass.status);
  for (const p of ['/server.js', '/data/studio.db', '/deploy/nginx-order.conf', '/package.json', '/preview-mobile/01_l1_home.png', '/js/../server.js', '/%2e%2e/server.js']) {
    const r = await fetch(`${BASE}${p}`);
    check(`敏感路径 ${p} 不可访问（${r.status}）`, r.status === 404 || r.status === 400, r.status);
  }
  const html = await (await fetch(`${BASE}/index.html`)).text();
  check('index.html 无根路径越界引用（src/href 不以 / 开头）', !/(?:src|href)="\/(?!\/)/.test(html));
  const ssrInitCatJson = (html.match(/window\.__JH_CATALOG__=(\{[\s\S]*?\});window\.__JH_PRICES__=/) || [])[1] || '';
  check(
    'index.html 首屏 SSR 注入脱敏 __JH_CATALOG__ 与 __JH_PRICES__（零 mutexGroup / 零 enabled:false）',
    Boolean(ssrInitCatJson)
      && html.includes('window.__JH_PRICES__=')
      && !ssrInitCatJson.includes('"mutexGroup"')
      && !ssrInitCatJson.includes('"enabled":false')
      && ssrInitCatJson.includes('"mutexToken":"mx_a"')
  );

  // ---------------------------------------------------------------- 2
  console.log('【2】未登录访问管理接口返回 401');
  for (const [m, p] of [
    ['GET', '/api/admin/orders'], ['GET', '/api/admin/inventory'], ['GET', '/api/admin/me'],
    ['POST', '/api/admin/inventory/reset'], ['DELETE', '/api/admin/orders/x'],
    ['POST', '/api/admin/orders/x/ack'], ['GET', '/api/admin/orders/x/revisions'], ['POST', '/api/admin/orders/x/reset-pin'],
    ['GET', '/api/admin/orders/stamp'],
    ['GET', '/api/admin/catalog'], ['PUT', '/api/admin/catalog/ps4_mod'], ['POST', '/api/admin/catalog/services'],
    ['POST', '/api/admin/inventory'], ['PUT', '/api/admin/media/shell_oem/video']
  ]) {
    const r = await call(m, p, (m === 'POST' || m === 'PUT') ? {} : undefined, { auth: false });
    check(`${m} ${p} → 401`, r.status === 401 && r.data.ok === false && r.data.code === 'UNAUTHORIZED', r);
  }

  // ---------------------------------------------------------------- 4
  console.log('【4】服务端权威计价（篡改金额 / 非法枚举）');
  const ipA = fakeIp();
  const forged = await call('POST', '/api/orders', {
    customerName: 'x', state: { ...richState, stickModel: 'evil_model' }
  }, { ip: ipA });
  check('非法枚举直接拒绝 → 400 INVALID_OPTION（不悄悄改成标配）', forged.status === 400 && forged.data.code === 'INVALID_OPTION' && forged.data.field === 'stickModel', forged.data);
  const forged2 = await call('POST', '/api/orders', { state: { ...baseState, capUpgrade: 'true' } }, { ip: ipA });
  check('布尔字段传字符串 → 400', forged2.status === 400 && forged2.data.code === 'INVALID_OPTION', forged2.data);
  const forged3 = await call('POST', '/api/orders', { state: { ...baseState, funcUpgrades: ['menu_sw', 'hack'] } }, { ip: ipA });
  check('功能键含非法项 → 400', forged3.status === 400 && forged3.data.field === 'funcUpgrades', forged3.data);

  const tamper = await call('POST', '/api/orders', {
    customerName: '  测试\n客户  ', remark: 'r'.repeat(500),
    state: { ...richState, funcUpgrades: ['menu_sw', 'touchpad_sw', 'menu_sw'], stickUpgrade: 'dg_purple', stickModel: '', stickSide: '' },
    basePrice: 1, addonTotal: 0, totalPrice: 1
  }, { ip: ipA });
  const expectEv = JH_CALC.evaluate({ ...richState, stickUpgrade: 'dg_purple', stickModel: '', stickSide: '' });
  check('提交成功 201', tamper.status === 201, tamper);
  check(`伪造 totalPrice=1 无效，按服务端重算 ¥${expectEv.totalPrice}`, tamper.data.order && tamper.data.order.totalPrice === expectEv.totalPrice, tamper.data.order);
  check('funcUpgrades 重复项去重', tamper.data.order && JSON.stringify(tamper.data.order.state.funcUpgrades) === '["menu_sw","touchpad_sw"]', tamper.data.order && tamper.data.order.state);
  check('customerName 清洗换行、remark 截断 200', tamper.data.order && tamper.data.order.customerName === '测试 客户' && tamper.data.order.remark.length === 200);
  check('C 端响应不含后台内部字段（internalSwitchNote/stockDeducted/customerModified/pinEnc）',
    tamper.data.order && !('internalSwitchNote' in tamper.data.order) && !('stockDeducted' in tamper.data.order)
    && !('customerModified' in tamper.data.order) && !('pinEnc' in tamper.data.order) && tamper.data.order.editable === true);
  check('下单签发强访问凭证与 6 位数字查询码', tamper.data.access && typeof tamper.data.access.token === 'string' && tamper.data.access.token.length > 30 && /^\d{6}$/.test(tamper.data.access.pin), tamper.data.access);
  check('单号格式 JH-YYYYMMDD-NNN', /^JH-\d{8}-\d{3,}$/.test(tamper.data.order && tamper.data.order.code), tamper.data.order && tamper.data.order.code);

  const both = await call('POST', '/api/orders', { customerName: '换加并存', state: { ...baseState, backUpgrade: 'swap_xbox', backAdd: 'add_sw', backAddColor: '白', backAddShape: '圆点' } }, { ip: ipA });
  check('背键「换装 + 增配」可并存：650 + 100 + 70 = 820', both.status === 201 && both.data.order.totalPrice === 820 && both.data.order.state.backUpgrade === 'swap_xbox' && both.data.order.state.backAdd === 'add_sw', both.data);
  const legacy = await call('POST', '/api/orders', { customerName: '旧版背键', state: { ...baseState, backUpgrade: 'add_4055', backUpColor: '粉', backUpShape: '圆点' } }, { ip: ipA });
  check('旧版五选一 add_4055 自动迁移为增配字段（¥700）', legacy.status === 201 && legacy.data.order.totalPrice === 700 && legacy.data.order.state.backUpgrade === '' && legacy.data.order.state.backAdd === 'add_4055' && legacy.data.order.state.backAddColor === '粉', legacy.data);
  const addNoColor = await call('POST', '/api/orders', { state: { ...baseState, backAdd: 'add_4055' } }, { ip: ipA });
  check('增配未选颜色形状 → 400', addNoColor.status === 400 && /增配/.test(addNoColor.data.error), addNoColor.data);

  // 新规则：类肤壳 8 色分级定价（+40 / +60）+ 最新价格表 + 周边配件（紫龙线 +25 / 手柄包 +15）
  const skinNoColor = await call('POST', '/api/orders', { state: { ...baseState, shellUpgrade: 'color_skin', shellType: '类肤壳' } }, { ip: ipA });
  check('类肤壳未选颜色 → 400', skinNoColor.status === 400 && /类肤壳/.test(skinNoColor.data.error), skinNoColor.data);
  const skin40 = await call('POST', '/api/orders', { customerName: '类肤40', state: { ...baseState, shellUpgrade: 'color_skin', shellType: '类肤壳', shellSkinColor: '蓝' } }, { ip: ipA });
  check('类肤壳（黑/白/红/蓝）→ 650 + 40 = 690', skin40.status === 201 && skin40.data.order.totalPrice === 690, skin40.data);
  const skin60 = await call('POST', '/api/orders', {
    customerName: '类肤60+新价+配件',
    state: {
      ...baseState,
      shellUpgrade: 'color_skin', shellType: '类肤壳', shellSkinColor: '紫',
      stickUpgrade: 'dg_purple', stickModel: '',
      funcUpgrades: ['menu_sw', 'touchpad_sw', 'touchpad_ic'],
      shoulderUpgrade: true, shoulderFeel: '重脆',
      triggerUpgrade: true, triggerFeel: '重脆',
      accessories: ['zilong_cable', 'controller_bag']
    }
  }, { ip: ipA });
  // 650 + 60(紫类肤) + 30(动感紫摇杆) + 30(菜单微动) + 15(触摸板微动) + 30(触摸板IC) + 50(肩键大微动) + 25(扳机大微动) + 25(紫龙线) + 15(手柄包) = 930
  check('2026-12-15 新价：肩键大微动 +50、扳机大微动 +25，组合总价 ¥930', skin60.status === 201 && skin60.data.order.totalPrice === 930, skin60.data);
  check('下单返回报价快照：版本为当前价目表，分项含肩键 +50 / 扳机 +25，总价一致',
    skin60.data.order && skin60.data.order.quote && skin60.data.order.quote.priceVersion === CURRENT_PRICE_VERSION
    && skin60.data.order.quote.totalPrice === 930
    && JSON.stringify(skin60.data.order.quote.lines).includes('"part":"肩键","text":"肩键大微动 - 重脆","price":50')
    && JSON.stringify(skin60.data.order.quote.lines).includes('"part":"扳机","text":"扳机大微动 - 重脆","price":25'), skin60.data.order && skin60.data.order.quote);

  const invalid = await call('POST', '/api/orders', { state: { ...baseState, capUpgrade: true, capModel: '' } }, { ip: ipA });
  check('必选子项缺失 → 400 + 首条错误信息', invalid.status === 400 && invalid.data.error.includes('摇杆帽'), invalid);
  const noState = await call('POST', '/api/orders', { customerName: 'x' }, { ip: ipA });
  check('缺少 state → 400', noState.status === 400, noState);
  const badJson = await fetch(`${BASE}/api/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Real-IP': ipA }, body: '{bad' });
  check('非法 JSON → 400', badJson.status === 400);
  const anon = await call('POST', '/api/orders', { customerName: '   ', state: baseState }, { ip: ipA });
  check('空昵称存为「匿名客户」且价格 650', anon.status === 201 && anon.data.order.customerName === '匿名客户' && anon.data.order.totalPrice === 650, anon.data);

  // 幂等（使用独立 IP，避免前序用例累计触发每分钟 15 次限流）
  const ipIdem = fakeIp();
  const fpBody = { customerName: '幂等', remark: '', state: baseState, clientFingerprint: JH_CALC.fingerprint('幂等', '', baseState) };
  const idem1 = await call('POST', '/api/orders', fpBody, { ip: ipIdem });
  const idem2 = await call('POST', '/api/orders', fpBody, { ip: ipIdem });
  check('相同 clientFingerprint 10 分钟内复用原单（200 + reused）', idem1.status === 201 && idem2.status === 200 && idem2.data.reused === true && idem2.data.order.code === idem1.data.order.code, [idem1.status, idem2.status, idem2.data]);
  const idem3 = await call('POST', '/api/orders', fpBody, { ip: fakeIp() });
  check('不同 IP 相同摘要不复用', idem3.status === 201 && idem3.data.order.code !== idem1.data.order.code);

  // 限流
  const ipR = fakeIp();
  let lastStatus = 0;
  let count201 = 0;
  for (let i = 0; i < 16; i++) {
    const r = await call('POST', '/api/orders', { customerName: `限流${i}`, state: baseState }, { ip: ipR });
    if (r.status === 201) count201 += 1;
    lastStatus = r.status;
  }
  check('同 IP 每分钟第 16 次提交 → 429', count201 === 15 && lastStatus === 429, { count201, lastStatus });

  // ---------------------------------------------------------------- 3（登录）
  console.log('【3】管理员登录');
  const login = await call('POST', '/api/admin/login', { password: ADMIN_PWD }, { ip: fakeIp() });
  check('正确密码登录 → 200', login.status === 200 && login.data.ok === true, login);
  check('Set-Cookie 为 HttpOnly + SameSite=Lax', /HttpOnly/i.test(login.setCookie || '') && /SameSite=Lax/i.test(login.setCookie || ''), login.setCookie);
  check('登录响应体不含密码 / 哈希', !JSON.stringify(login.data).includes(ADMIN_PWD) && !JSON.stringify(login.data).includes('scrypt'));
  cookie = (login.setCookie || '').split(';')[0];
  const me = await call('GET', '/api/admin/me');
  check('GET /api/admin/me → authenticated', me.status === 200 && me.data.authenticated === true, me);

  // ---------------------------------------------------------------- 订单列表 / PATCH
  console.log('【订单】列表搜索与修改');
  const list = await call('GET', `/api/admin/orders?q=${encodeURIComponent('测试')}`);
  check('按昵称模糊搜索命中', list.status === 200 && list.data.orders.some((o) => o.id === tamper.data.order.id), list.status);
  const listCode = await call('GET', `/api/admin/orders?q=${encodeURIComponent(tamper.data.order.code.toLowerCase())}`);
  check('按单号不区分大小写搜索命中', listCode.data.orders.length >= 1 && listCode.data.orders[0].code === tamper.data.order.code);
  const listSt = await call('GET', `/api/admin/orders?status=${encodeURIComponent('已发货')}`);
  check('按状态筛选', listSt.status === 200 && listSt.data.orders.every((o) => o.status === '已发货'));
  const listBadSt = await call('GET', `/api/admin/orders?status=xxx`);
  check('非法状态筛选 → 400', listBadSt.status === 400);
  const all = await call('GET', '/api/admin/orders');
  const sorted = all.data.orders.every((o, i, a) => i === 0 || a[i - 1].createdAt >= o.createdAt);
  check('列表按 createdAt DESC', sorted);
  check('列表返回完整 Order 字段', all.data.orders[0] && 'internalSwitchNote' in all.data.orders[0] && 'stockDeducted' in all.data.orders[0]);

  const oid = tamper.data.order.id;
  const patch1 = await call('PATCH', `/api/admin/orders/${oid}`, { adminAdjust: -999999, adminAdjustNote: 'n'.repeat(100), internalSwitchNote: 's'.repeat(100), status: '装机中' });
  check('adminAdjust 下限钳制为 -totalPrice', patch1.data.order && patch1.data.order.adminAdjust === -patch1.data.order.totalPrice, patch1.data);
  check('备注截断 60 / 80', patch1.data.order && patch1.data.order.adminAdjustNote.length === 60 && patch1.data.order.internalSwitchNote.length === 80);
  const patch2 = await call('PATCH', `/api/admin/orders/${oid}`, { adminAdjust: 12.345678, status: '待确认' });
  check('adminAdjust 保留 2 位小数', patch2.data.order && patch2.data.order.adminAdjust === 12.35, patch2.data.order && patch2.data.order.adminAdjust);
  const patch3 = await call('PATCH', `/api/admin/orders/${oid}`, { status: '退款' });
  check('非法状态 → 400', patch3.status === 400);
  const patch4 = await call('PATCH', `/api/admin/orders/${oid}`, { adminAdjust: 'abc' });
  check('非数字调价 → 400', patch4.status === 400);
  const patch404 = await call('PATCH', '/api/admin/orders/ord_not_exist', { status: '待确认' });
  check('不存在订单 → 404', patch404.status === 404);

  // ---------------------------------------------------------------- 6（锁单扣库存）
  console.log('【6】锁单扣库存事务 / 撤销 / 删除归还');
  const invBefore = (await call('GET', '/api/admin/inventory')).data.inventory;
  check('库存共 31 项（含类肤撞色/紫龙线/手柄包）', invBefore.length === 31, invBefore.length);
  const invMap = (list) => Object.fromEntries(list.map((i) => [i.code, i.stock]));
  const before = invMap(invBefore);
  const bom = JH_CALC.buildBom(tamper.data.order.state);

  const t1 = await call('POST', `/api/admin/orders/${oid}/toggle-stock`, { adminAdjust: -50, adminAdjustNote: '减配小肩 -50', internalSwitchNote: '扳机装凯华黑曼巴' });
  check('toggle → 200 返回 order + inventory', t1.status === 200 && t1.data.order && Array.isArray(t1.data.inventory), t1);
  check('调价与扣库同事务生效', t1.data.order.adminAdjust === -50 && t1.data.order.adminAdjustNote === '减配小肩 -50' && t1.data.order.stockDeducted === true);
  check('待确认 → 已锁单备料', t1.data.order.status === '已锁单备料', t1.data.order.status);
  const afterDeduct = invMap(t1.data.inventory);
  check('各物料按 BOM 精确扣减', bom.every((b) => afterDeduct[b.code] === before[b.code] - b.qty), bom.map((b) => [b.code, before[b.code], afterDeduct[b.code], b.qty]));
  check('BIG_HARD 跨项合并扣 4（肩键 2 + 扳机 2）', before.BIG_HARD - afterDeduct.BIG_HARD === 4);

  const t2 = await call('POST', `/api/admin/orders/${oid}/toggle-stock`, {});
  check('再次点击撤销扣减：库存完全复原', JSON.stringify(invMap(t2.data.inventory)) === JSON.stringify(before));
  check('撤销后 status=待确认 stockDeducted=false 且调价保留', t2.data.order.status === '待确认' && t2.data.order.stockDeducted === false && t2.data.order.adminAdjust === -50);

  await call('POST', `/api/admin/orders/${oid}/toggle-stock`, {});
  const del = await call('DELETE', `/api/admin/orders/${oid}`);
  check('删除未发货锁库单 → restoredStock=true 且库存加回', del.status === 200 && del.data.restoredStock === true && JSON.stringify(invMap(del.data.inventory)) === JSON.stringify(before), del.data.restoredStock);
  const del404 = await call('DELETE', `/api/admin/orders/${oid}`);
  check('重复删除 → 404', del404.status === 404);

  // 已发货单删除不归还
  const shipOrder = await call('POST', '/api/orders', { customerName: '发货单', state: baseState }, { ip: fakeIp() });
  const sid = shipOrder.data.order.id;
  await call('POST', `/api/admin/orders/${sid}/toggle-stock`, {});
  await call('PATCH', `/api/admin/orders/${sid}`, { status: '已发货' });
  const invShip = invMap((await call('GET', '/api/admin/inventory')).data.inventory);
  const delShip = await call('DELETE', `/api/admin/orders/${sid}`);
  check('删除已发货单不归还库存', delShip.data.restoredStock === false && JSON.stringify(invMap(delShip.data.inventory)) === JSON.stringify(invShip));

  // 允许扣成负数
  const negCode = 'BACK_XBOX';
  await call('PATCH', `/api/admin/inventory/${negCode}`, { stock: 0 });
  const xb = await call('POST', '/api/orders', { customerName: '负库存', state: { ...baseState, backUpgrade: 'swap_xbox' } }, { ip: fakeIp() });
  const xbT = await call('POST', `/api/admin/orders/${xb.data.order.id}/toggle-stock`, {});
  check('库存允许扣成负数（如实反映缺口）', invMap(xbT.data.inventory)[negCode] === -1);
  await call('DELETE', `/api/admin/orders/${xb.data.order.id}`);
  await call('PATCH', `/api/admin/inventory/${negCode}`, { stock: before[negCode] });

  // ---------------------------------------------------------------- 5（单号递增）
  console.log('【5】删除最新订单后单号继续递增');
  const o1 = await call('POST', '/api/orders', { customerName: '单号A', state: baseState }, { ip: fakeIp() });
  await call('DELETE', `/api/admin/orders/${o1.data.order.id}`);
  const o2 = await call('POST', '/api/orders', { customerName: '单号B', state: baseState }, { ip: fakeIp() });
  const n1 = parseInt(o1.data.order.code.split('-')[2], 10);
  const n2 = parseInt(o2.data.order.code.split('-')[2], 10);
  check(`${o1.data.order.code} 删除后新单 ${o2.data.order.code} 不撞号`, n2 === n1 + 1 && o1.data.order.code !== o2.data.order.code);
  await call('DELETE', `/api/admin/orders/${o2.data.order.id}`);

  // ---------------------------------------------------------------- 我的订单 / 改单 / 取消 / 查询码（方案 A）
  console.log('【新】我的订单 / 修改 / 取消 / 查询码 / 后台联动');
  const ipCust = fakeIp();
  const cFp = JH_CALC.fingerprint('小海测试', '初版备注', baseState, 'wx_xiaohai_99');
  const cOrd = await call('POST', '/api/orders', {
    customerName: '小海测试', contact: 'wx_xiaohai_99', remark: '初版备注', state: baseState, clientFingerprint: cFp
  }, { ip: ipCust, auth: false });
  const cId = cOrd.data.order.id;
  const cCode = cOrd.data.order.code;
  const cToken = cOrd.data.access.token;
  const cPin = cOrd.data.access.pin;
  check('带联系方式下单成功（v1、editable=true）', cOrd.status === 201 && cOrd.data.order.contact === 'wx_xiaohai_99' && cOrd.data.order.version === 1 && cOrd.data.order.editable === true);

  const stamp1 = (await call('GET', '/api/admin/orders/stamp')).data.stamp;
  await call('PATCH', `/api/admin/orders/${cId}`, { internalSwitchNote: '变更戳测试' });
  const stamp2 = (await call('GET', '/api/admin/orders/stamp')).data.stamp;
  const stamp3 = (await call('GET', '/api/admin/orders/stamp')).data.stamp;
  check('订单变更戳：数据变化后改变、无变化时保持不变', typeof stamp1 === 'string' && stamp1 !== stamp2 && stamp2 === stamp3, [stamp1, stamp2, stamp3]);

  const mine = await call('POST', '/api/orders/mine', { tokens: [cToken, 'fake_id.invalid_secret_token_123456'] }, { ip: ipCust, auth: false });
  check('POST /api/orders/mine 批量拉取：有效返回 order+pin，无效返回 NOT_FOUND',
    mine.status === 200 && mine.data.items.length === 2
    && mine.data.items[0].ok === true && mine.data.items[0].order.id === cId && mine.data.items[0].pin === cPin
    && mine.data.items[1].ok === false && mine.data.items[1].code === 'NOT_FOUND', mine.data);

  const byContact = await call('GET', `/api/admin/orders?q=${encodeURIComponent('wx_xiaohai_99')}`);
  const adminFound = byContact.data.orders && byContact.data.orders.find((o) => o.id === cId);
  check('后台支持按联系方式搜索，且方案 A 后台可读 6 位查询码', Boolean(adminFound) && adminFound.pin === cPin && adminFound.contact === 'wx_xiaohai_99', adminFound);

  // 商家先给 -50 调价（未锁单），随后客户修改配置 + 联系方式 → 保留调价且标记 customerModified
  await call('PATCH', `/api/admin/orders/${cId}`, { adminAdjust: -50, adminAdjustNote: '老客户优惠' });
  const newState = { ...baseState, backUpgrade: 'swap_xbox', accessories: ['zilong_cable'] }; // 650 + 100 + 25 = 775
  const editOk = await call('PUT', `/api/orders/${cId}`, {
    token: cToken, expectVersion: 1, customerName: '小海测试', contact: '13800008888', remark: '改了配置', state: newState
  }, { ip: ipCust, auth: false });
  check('改单后报价快照同步更新为新配置（¥775）', editOk.data.order && editOk.data.order.quote && editOk.data.order.quote.totalPrice === 775);
  check('客户改单成功：v2、服务端重算 ¥775、保留商家调价 -50（finalPrice=725）',
    editOk.status === 200 && editOk.data.order.version === 2 && editOk.data.order.totalPrice === 775
    && editOk.data.order.adminAdjust === -50 && editOk.data.order.finalPrice === 725 && editOk.data.order.contact === '13800008888', editOk.data);

  const editStale = await call('PUT', `/api/orders/${cId}`, {
    token: cToken, expectVersion: 1, customerName: '小海测试', state: baseState
  }, { ip: ipCust, auth: false });
  check('客户用旧版本号改单 → 409 VERSION_CONFLICT 且带最新 order', editStale.status === 409 && editStale.data.code === 'VERSION_CONFLICT' && editStale.data.order.version === 2, editStale.data);

  const editWrongTok = await call('PUT', `/api/orders/${cId}`, {
    token: `${cId}.wrong_secret_000000000000000`, expectVersion: 2, customerName: '黑客', state: baseState
  }, { ip: ipCust, auth: false });
  check('伪造凭证改单 → 404 拒绝', editWrongTok.status === 404, editWrongTok.status);

  // 后台列表置顶与修改历史
  const adminAll = await call('GET', '/api/admin/orders');
  check('客户修改后的订单在后台列表置顶且带 customerModified=true', adminAll.data.orders[0] && adminAll.data.orders[0].id === cId && adminAll.data.orders[0].customerModified === true && adminAll.data.orders[0].customerAction === 'edit');
  const revs = await call('GET', `/api/admin/orders/${cId}/revisions`);
  check('修改历史含 2 版（v2 edit → v1 create）', revs.status === 200 && revs.data.revisions.length === 2 && revs.data.revisions[0].version === 2 && revs.data.revisions[0].action === 'edit' && revs.data.revisions[1].version === 1 && revs.data.revisions[1].action === 'create', revs.data);

  // 商家用旧版本 v1 尝试锁单 → 409 VERSION_CONFLICT
  const lockStaleVer = await call('POST', `/api/admin/orders/${cId}/toggle-stock`, { expectDeducted: false, expectVersion: 1 });
  check('商家持旧版本号锁单 → 409 VERSION_CONFLICT 防按旧配置扣库', lockStaleVer.status === 409 && lockStaleVer.data.code === 'VERSION_CONFLICT' && lockStaleVer.data.order.version === 2, lockStaleVer.data);

  const ackRes = await call('POST', `/api/admin/orders/${cId}/ack`, {});
  check('后台标记已核对 → customerModified=false', ackRes.status === 200 && ackRes.data.order.customerModified === false);

  // 商家用 v2 锁单 → 客户不可改不可取消，且后台不能直接把锁库单改为已取消
  const invPreLock = invMap((await call('GET', '/api/admin/inventory')).data.inventory);
  const lockOk = await call('POST', `/api/admin/orders/${cId}/toggle-stock`, { expectDeducted: false, expectVersion: 2 });
  const invPostLock = invMap(lockOk.data.inventory);
  check('商家用 v2 锁单成功，按 v2 BOM 精确扣减（BACK_XBOX -1、CABLE -1）', lockOk.status === 200 && lockOk.data.order.stockDeducted === true && invPreLock.BACK_XBOX - invPostLock.BACK_XBOX === 1 && invPreLock.CABLE - invPostLock.CABLE === 1);
  const patchCancelLocked = await call('PATCH', `/api/admin/orders/${cId}`, { status: '已取消' });
  check('已扣库订单禁止直接 PATCH 为已取消 → 409 STOCK_DEDUCTED', patchCancelLocked.status === 409 && patchCancelLocked.data.code === 'STOCK_DEDUCTED', patchCancelLocked.data);

  const editLocked = await call('PUT', `/api/orders/${cId}`, { token: cToken, expectVersion: 2, customerName: '小海测试', state: baseState }, { ip: ipCust, auth: false });
  check('已锁单后客户改单 → 409 ORDER_LOCKED（editable=false）', editLocked.status === 409 && editLocked.data.code === 'ORDER_LOCKED' && editLocked.data.order.editable === false, editLocked.data);
  const cancelLocked = await call('POST', `/api/orders/${cId}/cancel`, { token: cToken, expectVersion: 2 }, { ip: ipCust, auth: false });
  check('已锁单后客户取消 → 409 ORDER_LOCKED', cancelLocked.status === 409 && cancelLocked.data.code === 'ORDER_LOCKED', cancelLocked.data);

  // 商家撤销锁单 → 自动重新开放客户修改
  const unlockOk = await call('POST', `/api/admin/orders/${cId}/toggle-stock`, { expectDeducted: true, expectVersion: 2 });
  check('撤销锁单回到待确认，库存归还', unlockOk.status === 200 && unlockOk.data.order.status === '待确认' && unlockOk.data.order.stockDeducted === false && invMap(unlockOk.data.inventory).BACK_XBOX === invPreLock.BACK_XBOX);
  const editAfterUnlock = await call('PUT', `/api/orders/${cId}`, { token: cToken, expectVersion: 2, customerName: '小海测试', contact: '13800008888', state: baseState }, { ip: ipCust, auth: false });
  check('撤销锁单后客户自动恢复可修改（v3，¥650）', editAfterUnlock.status === 200 && editAfterUnlock.data.order.version === 3 && editAfterUnlock.data.order.totalPrice === 650, editAfterUnlock.data);

  // 客户取消订单
  const cancelOk = await call('POST', `/api/orders/${cId}/cancel`, { token: cToken, expectVersion: 3 }, { ip: ipCust, auth: false });
  check('客户取消订单成功 → status=已取消, v4, editable=false', cancelOk.status === 200 && cancelOk.data.order.status === '已取消' && cancelOk.data.order.version === 4 && cancelOk.data.order.editable === false, cancelOk.data);
  const editCancelled = await call('PUT', `/api/orders/${cId}`, { token: cToken, expectVersion: 4, customerName: '小海测试', state: baseState }, { ip: ipCust, auth: false });
  check('已取消订单不可修改 → 409 ORDER_CANCELLED', editCancelled.status === 409 && editCancelled.data.code === 'ORDER_CANCELLED', editCancelled.data);
  const lockCancelled = await call('POST', `/api/admin/orders/${cId}/toggle-stock`, { expectDeducted: false, expectVersion: 4 });
  check('后台不可直接锁单已取消订单 → 409 ORDER_CANCELLED', lockCancelled.status === 409 && lockCancelled.data.code === 'ORDER_CANCELLED', lockCancelled.data);
  const revs4 = await call('GET', `/api/admin/orders/${cId}/revisions`);
  check('取消后历史快照共 4 版（v4 cancel → v3 edit → v2 edit → v1 create）', revs4.data.revisions.length === 4 && revs4.data.revisions[0].action === 'cancel');

  // 取消后同 IP 同摘要再次下单 → 建新单，不误复用已取消旧单
  const reorder = await call('POST', '/api/orders', {
    customerName: '小海测试', contact: 'wx_xiaohai_99', remark: '初版备注', state: baseState, clientFingerprint: cFp
  }, { ip: ipCust, auth: false });
  check('原单已修改/取消后，同摘要重下生成新单（不复用旧单）', reorder.status === 201 && reorder.data.reused === false && reorder.data.order.id !== cId, reorder.data);

  // 找回订单 + 后台重置查询码 + 防爆破锁定
  const resetPinRes = await call('POST', `/api/admin/orders/${cId}/reset-pin`, {});
  const newPin = resetPinRes.data.order && resetPinRes.data.order.pin;
  check('后台重置查询码成功（6 位新码）', resetPinRes.status === 200 && /^\d{6}$/.test(newPin), resetPinRes.data);
  if (newPin !== cPin) {
    const oldLook = await call('POST', '/api/orders/lookup', { code: cCode, pin: cPin }, { ip: fakeIp(), auth: false });
    check('旧查询码立即失效 → 404 LOOKUP_FAILED', oldLook.status === 404 && oldLook.data.code === 'LOOKUP_FAILED', oldLook.data);
  }
  const newLook = await call('POST', '/api/orders/lookup', { code: cCode.toLowerCase(), pin: newPin }, { ip: fakeIp(), auth: false });
  check('配置码(不区分大小写) + 新查询码找回成功并签发新凭证', newLook.status === 200 && newLook.data.order.id === cId && newLook.data.access.token && newLook.data.access.token !== cToken, newLook.data);

  if (!SKIP_DESTRUCTIVE) {
    const ipBrute = fakeIp();
    const tries = [];
    for (let i = 0; i < 5; i++) {
      const r = await call('POST', '/api/orders/lookup', { code: cCode, pin: `00000${i}` }, { ip: ipBrute, auth: false });
      tries.push([r.status, r.data.remainingAttempts]);
    }
    check('找回接口前 4 次输错 404 且剩余次数 4→1，第 5 次 429 锁定',
      JSON.stringify(tries.slice(0, 4)) === JSON.stringify([[404, 4], [404, 3], [404, 2], [404, 1]]) && tries[4][0] === 429, tries);
    const lockedLook = await call('POST', '/api/orders/lookup', { code: cCode, pin: newPin }, { ip: ipBrute, auth: false });
    check('找回锁定期内输正确查询码也 → 429 LOOKUP_LOCKED', lockedLook.status === 429 && lockedLook.data.code === 'LOOKUP_LOCKED' && lockedLook.data.retryAfter > 0, lockedLook.data);
  }

  if (!SKIP_DESTRUCTIVE) {
    // 回归：单号级防爆破（多 IP 轮换猜同一单号）
    const pOrd = await call('POST', '/api/orders', { customerName: '单号锁定', state: baseState }, { ip: fakeIp(), auth: false });
    for (let k = 0; k < 3; k++) {
      const xip = fakeIp();
      for (let j = 0; j < 4; j++) await call('POST', '/api/orders/lookup', { code: pOrd.data.order.code, pin: `9${k}${j}999` }, { ip: xip, auth: false });
    }
    const codeLocked = await call('POST', '/api/orders/lookup', { code: pOrd.data.order.code, pin: pOrd.data.access.pin }, { ip: fakeIp(), auth: false });
    check('多 IP 轮换累计输错 10 次 → 该单号找回被锁定（输对也 429 LOOKUP_CODE_LOCKED）', codeLocked.status === 429 && codeLocked.data.code === 'LOOKUP_CODE_LOCKED', codeLocked.data);
    const pReset = await call('POST', `/api/admin/orders/${pOrd.data.order.id}/reset-pin`, {});
    const pRelook = await call('POST', '/api/orders/lookup', { code: pOrd.data.order.code, pin: pReset.data.order.pin }, { ip: fakeIp(), auth: false });
    check('后台重置查询码立即解除单号锁定，新码可找回', pRelook.status === 200, pRelook.data);

    // 回归：客户取消后商家恢复 → 清除「客户已取消」标记
    const qOrd = await call('POST', '/api/orders', { customerName: '取消后恢复', state: baseState }, { ip: fakeIp(), auth: false });
    await call('POST', `/api/orders/${qOrd.data.order.id}/cancel`, { token: qOrd.data.access.token, expectVersion: 1 }, { ip: fakeIp(), auth: false });
    const restored = await call('PATCH', `/api/admin/orders/${qOrd.data.order.id}`, { status: '待确认' });
    check('商家把客户已取消的单恢复为待确认后，「客户已取消」提醒自动清除', restored.status === 200 && restored.data.order.customerModified === false && restored.data.order.customerAction === '', restored.data.order);
    await call('DELETE', `/api/admin/orders/${pOrd.data.order.id}`);
    await call('DELETE', `/api/admin/orders/${qOrd.data.order.id}`);
  }

  await call('DELETE', `/api/admin/orders/${cId}`);
  const afterDelMine = await call('POST', '/api/orders/mine', { tokens: [cToken, newLook.data.access.token] }, { ip: ipCust, auth: false });
  check('订单删除后级联清理所有访问凭证（mine 均返回 NOT_FOUND）', afterDelMine.status === 200 && afterDelMine.data.items.every((x) => x.ok === false));

  // ---------------------------------------------------------------- 库存接口
  console.log('【库存】修改与校验');
  const inv1 = await call('PATCH', '/api/admin/inventory/MBK', { stock: 15 });
  check('PATCH 库存 → 200 返回 item', inv1.status === 200 && inv1.data.item.stock === 15 && inv1.data.item.name === '氪闪2（主板+排线）', inv1.data);
  for (const bad of [1.5, 'abc', 1000000, -10000, null]) {
    const r = await call('PATCH', '/api/admin/inventory/MBK', { stock: bad });
    check(`非法库存值 ${JSON.stringify(bad)} → 400`, r.status === 400, r.status);
  }
  const inv404 = await call('PATCH', '/api/admin/inventory/NOPE', { stock: 1 });
  check('不存在物料 → 404', inv404.status === 404);
  await call('PATCH', '/api/admin/inventory/MBK', { stock: before.MBK });

  // 跨站写请求
  const csrf = await call('POST', '/api/admin/inventory/reset', {}, { headers: { Origin: 'https://evil.example.com' } });
  check('跨站 Origin 写请求 → 403', csrf.status === 403, csrf.status);

  if (!SKIP_DESTRUCTIVE) {
    const reset = await call('POST', '/api/admin/inventory/reset', {});
    check('重置库存 → 31 项默认值', reset.status === 200 && reset.data.inventory.length === 31 && invMap(reset.data.inventory).MBK === 10);

    // 数据库图片上传 / 替换 / 删除自测（使用合法 1x1 PNG）
    const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const upBad = await call('PUT', '/api/admin/media/acc_zilong_cable', { dataBase64: Buffer.from('<svg></svg>').toString('base64') });
    check('上传伪造非位图图片 → 400 UNSUPPORTED_IMAGE', upBad.status === 400 && upBad.data.code === 'UNSUPPORTED_IMAGE', upBad.data);
    const upOk = await call('PUT', '/api/admin/media/acc_zilong_cable', { title: '测试紫龙线', caption: '测试图', dataBase64: tinyPng });
    check('管理员上传图片入 SQLite → 200', upOk.status === 200 && upOk.data.item.key === 'acc_zilong_cable', upOk.data);
    const getUp = await fetch(`${BASE}/api/media/acc_zilong_cable`);
    check('上传后公开接口可读取图片 → 200 image/png', getUp.status === 200 && getUp.headers.get('content-type') === 'image/png');
    const delUp = await call('DELETE', '/api/admin/media/acc_zilong_cable');
    check('管理员删除自定义图片 → 200', delUp.status === 200);
    const getGone = await fetch(`${BASE}/api/media/acc_zilong_cable`);
    check('删除后返回 404', getGone.status === 404);

    // ---------------------------------------------------------------- 实时价目表管理 & 旧单改配规则
    console.log('【价格管理】动态调价 / 0元免费 / 并发409 / 未改配置沿用旧价 / 改配置按新价');
    const pubP0 = await call('GET', '/api/prices', undefined, { auth: false });
    check('公开读取价目表 GET /api/prices → 200 含 revision 与 23 项', pubP0.status === 200 && pubP0.data.revision && pubP0.data.prices && pubP0.data.prices.base === 650, pubP0.data);
    const admP0NoAuth = await call('GET', '/api/admin/prices', undefined, { auth: false });
    check('未登录读 /api/admin/prices → 401', admP0NoAuth.status === 401);
    const admP0 = await call('GET', '/api/admin/prices');
    check('已登录读 /api/admin/prices → 200 含 defaultPrices', admP0.status === 200 && admP0.data.defaultPrices && admP0.data.defaultPrices.base === 650);

    // 非法价格校验
    const badBaseZero = await call('PUT', '/api/admin/prices', { prices: { base: 0 } });
    check('基础套餐设为 0 → 400 INVALID_PRICE', badBaseZero.status === 400 && badBaseZero.data.code === 'INVALID_PRICE', badBaseZero.data);
    const badNeg = await call('PUT', '/api/admin/prices', { prices: { accControllerBag: -1 } });
    check('配件设为负数 → 400 INVALID_PRICE', badNeg.status === 400 && badNeg.data.code === 'INVALID_PRICE', badNeg.data);
    const badFloat = await call('PUT', '/api/admin/prices', { prices: { shellOem: 20.5 } });
    check('配件设为小数 → 400 INVALID_PRICE', badFloat.status === 400 && badFloat.data.code === 'INVALID_PRICE', badFloat.data);
    const badCsrfP = await call('PUT', '/api/admin/prices', { prices: { base: 680 } }, { headers: { Origin: 'https://evil.example.com' } });
    check('跨站 Origin 调价 → 403', badCsrfP.status === 403);

    // 下单（旧价：基础 650 + 换色类原装 20 = 670）
    const oldState = { ...baseState, shellUpgrade: 'color_skin', shellType: '换色类原装', shellColorNote: '冰川蓝' };
    const oldOrdRes = await call('POST', '/api/orders', {
      customerName: '旧单测试', state: oldState, priceRevision: pubP0.data.revision
    }, { ip: fakeIp(), auth: false });
    check('调价前正常下单（含旧 revision）→ 201 ¥670', oldOrdRes.status === 201 && oldOrdRes.data.order.totalPrice === 670, oldOrdRes.data);
    const oldOrdId = oldOrdRes.data.order.id;
    const oldOrdToken = oldOrdRes.data.access.token;

    // 管理员调价：基础 650→680，换色类原装 20→30，手柄包 15→0（限时免费）
    const updP = await call('PUT', '/api/admin/prices', {
      prices: { base: 680, shellOem: 30, accControllerBag: 0 }
    });
    check('管理员调价（含 0 元限时免费）→ 200 且 revision 变更',
      updP.status === 200 && updP.data.changed === true && updP.data.revision !== pubP0.data.revision
      && updP.data.prices.base === 680 && updP.data.prices.accControllerBag === 0, updP.data);

    // 校验 index.html SSR 首屏注入最新价目表
    const htmlRes = await fetch(`${BASE}/index.html`);
    const htmlBody = await htmlRes.text();
    check('index.html 首屏内联注入最新 __JH_PRICES__（base=680, bag=0）',
      htmlRes.status === 200 && htmlBody.includes('window.__JH_PRICES__=') && htmlBody.includes('"base":680') && htmlBody.includes('"accControllerBag":0'));

    // 并发 409：客户拿旧 revision 下单 → 409 PRICE_CHANGED
    const staleCreate = await call('POST', '/api/orders', {
      customerName: '旧版本拦截', state: baseState, priceRevision: pubP0.data.revision
    }, { ip: fakeIp(), auth: false });
    check('提交过期 priceRevision 下单 → 409 PRICE_CHANGED 并附最新价目表',
      staleCreate.status === 409 && staleCreate.data.code === 'PRICE_CHANGED' && staleCreate.data.prices.prices.base === 680, staleCreate.data);

    // 新版本下单：选 0 元手柄包 → 总价 680，配置单含「限时免费」
    const freeOrdRes = await call('POST', '/api/orders', {
      customerName: '零元配件', state: { ...baseState, accessories: ['controller_bag'] }, priceRevision: updP.data.revision
    }, { ip: fakeIp(), auth: false });
    check('新价下单含 0 元限时免费配件 → 201 ¥680 且配置单标注限时免费',
      freeOrdRes.status === 201 && freeOrdRes.data.order.totalPrice === 680
      && JH_CALC.formatCustomerText(freeOrdRes.data.order).includes('限时免费'), freeOrdRes.data);

    // 老单未改计价配置（仅改壳颜色备注与按键颜色）→ 沿用下单旧价 ¥670（不涨价、不报 409）
    const editColorOnly = await call('PUT', `/api/orders/${oldOrdId}`, {
      token: oldOrdToken,
      expectVersion: 1,
      priceRevision: pubP0.data.revision,
      customerName: '旧单改颜色',
      state: { ...oldState, shellColorNote: '透明红', btnColor: '白' }
    }, { ip: fakeIp(), auth: false });
    check('老单仅改颜色/备注（未改配置）→ 200 沿用下单原价 ¥670（reusedOldPricing=true）',
      editColorOnly.status === 200 && editColorOnly.data.reusedOldPricing === true && editColorOnly.data.order.totalPrice === 670, editColorOnly.data);

    // 老单修改了计价配置（新增 0 元手柄包或改配紫龙线 +25）拿旧 revision → 409 PRICE_CHANGED
    const editCfgStale = await call('PUT', `/api/orders/${oldOrdId}`, {
      token: oldOrdToken,
      expectVersion: 2,
      priceRevision: pubP0.data.revision,
      customerName: '旧单改配置旧版',
      state: { ...oldState, shellColorNote: '透明红', btnColor: '白', accessories: ['zilong_cable'] }
    }, { ip: fakeIp(), auth: false });
    check('老单改了配置但带旧 priceRevision → 409 PRICE_CHANGED',
      editCfgStale.status === 409 && editCfgStale.data.code === 'PRICE_CHANGED', editCfgStale.data);

    // 老单修改配置带最新 revision → 按新价重算（base 680 + shellOem 30 + zilong_cable 25 = 735）
    const editCfgFresh = await call('PUT', `/api/orders/${oldOrdId}`, {
      token: oldOrdToken,
      expectVersion: 2,
      priceRevision: updP.data.revision,
      customerName: '旧单改配置新版',
      state: { ...oldState, shellColorNote: '透明红', btnColor: '白', accessories: ['zilong_cable'] }
    }, { ip: fakeIp(), auth: false });
    check('老单改了配置带新 revision → 200 按新价重算 ¥735（reusedOldPricing=false）',
      editCfgFresh.status === 200 && editCfgFresh.data.reusedOldPricing === false && editCfgFresh.data.order.totalPrice === 735, editCfgFresh.data);

    // 重置回默认价目表
    const resetP = await call('POST', '/api/admin/prices/reset', {});
    check('管理员恢复默认参考价 → 200 base=650, bag=15',
      resetP.status === 200 && resetP.data.prices.base === 650 && resetP.data.prices.accControllerBag === 15, resetP.data);

    await call('DELETE', `/api/admin/orders/${oldOrdId}`);
    if (freeOrdRes.data && freeOrdRes.data.order) await call('DELETE', `/api/admin/orders/${freeOrdRes.data.order.id}`);

    // ---------------------------------------------------------------- v2.0 专项验收（目录 CRUD / 软下架 / 视频 / 3单上限 / 已收货删单红线 / 新增SKU）
    console.log('【v2 专项】已收货删单红线 / B站视频独立存取 / 单顾客3单上限 / 全层级动态目录与软下架');

    // A. 已收货删单绝不退回库存红线
    const recvOrder = await call('POST', '/api/orders', { customerName: '已收货测试', state: baseState }, { ip: fakeIp(), auth: false });
    const recvId = recvOrder.data.order.id;
    await call('POST', `/api/admin/orders/${recvId}/toggle-stock`, {});
    const patchRecv = await call('PATCH', `/api/admin/orders/${recvId}`, { status: '已收货' });
    check('订单状态支持流转为「已收货」', patchRecv.status === 200 && patchRecv.data.order.status === '已收货', patchRecv.data);
    const invBeforeRecvDel = invMap((await call('GET', '/api/admin/inventory')).data.inventory);
    const delRecv = await call('DELETE', `/api/admin/orders/${recvId}`);
    check(
      '删除「已收货」锁库单绝不退回库存（restoredStock=false 且库存不变）',
      delRecv.status === 200 && delRecv.data.restoredStock === false && JSON.stringify(invMap(delRecv.data.inventory)) === JSON.stringify(invBeforeRecvDel),
      delRecv.data
    );
    await call('POST', '/api/admin/inventory/reset', {});

    // B. B 站实拍视频独立存取、XSS 协议拦截与图文互不覆盖
    const vidBadXss = await call('PUT', '/api/admin/media/stick_purple/video', { videoUrl: 'javascript:alert(1)' });
    check('视频接口拦截 javascript: XSS 协议 → 400 INVALID_VIDEO_URL', vidBadXss.status === 400 && vidBadXss.data.code === 'INVALID_VIDEO_URL', vidBadXss.data);
    const vidBadData = await call('PUT', '/api/admin/media/stick_purple/video', { videoUrl: 'data:text/html,<script>alert(1)</script>' });
    check('视频接口拦截 data: 协议 → 400 INVALID_VIDEO_URL', vidBadData.status === 400 && vidBadData.data.code === 'INVALID_VIDEO_URL', vidBadData.data);

    const vidOnly = await call('PUT', '/api/admin/media/stick_purple/video', {
      videoUrl: '【海洋手柄实拍】动感紫摇杆超丝滑 https://b23.tv/AbCdEf9',
      serviceType: 'ps4_mod',
      title: '动感定制紫 js13pro'
    });
    check(
      '未传图槽位独立保存 B 站分享文案 → 自动提取 URL 且 hasImage=false, hasVideo=true',
      vidOnly.status === 200 && vidOnly.data.item.hasImage === false && vidOnly.data.item.hasVideo === true && vidOnly.data.item.videoUrl === 'https://b23.tv/AbCdEf9',
      vidOnly.data
    );
    const vidOnlyImgFetch = await fetch(`${BASE}/api/media/stick_purple`);
    check('仅配视频无图的槽位请求图片二进制流 → 404', vidOnlyImgFetch.status === 404);

    const upImgKeepVid = await call('PUT', '/api/admin/media/stick_purple', { title: '动感紫实拍', dataBase64: tinyPng, serviceType: 'ps4_mod' });
    check(
      '上传实拍图不覆盖既有 B 站视频链接（图文并存）',
      upImgKeepVid.status === 200 && upImgKeepVid.data.item.hasImage === true && upImgKeepVid.data.item.hasVideo === true && upImgKeepVid.data.item.videoUrl === 'https://b23.tv/AbCdEf9',
      upImgKeepVid.data
    );
    const delImgKeepVid = await call('DELETE', '/api/admin/media/stick_purple');
    const afterDelImgMeta = (delImgKeepVid.data.media || []).find((m) => m.key === 'stick_purple');
    check(
      '删除实拍图时保留既有视频链接（hasImage=false, hasVideo=true）',
      delImgKeepVid.status === 200 && Boolean(afterDelImgMeta) && afterDelImgMeta.hasImage === false && afterDelImgMeta.hasVideo === true && afterDelImgMeta.videoUrl === 'https://b23.tv/AbCdEf9',
      afterDelImgMeta
    );
    await call('PUT', '/api/admin/media/stick_purple', { title: '动感紫实拍2', dataBase64: tinyPng, serviceType: 'ps4_mod' });
    const clrVidKeepImg = await call('PUT', '/api/admin/media/stick_purple/video', { videoUrl: '' });
    check(
      '清空视频链接时保留既有实拍图（hasImage=true, hasVideo=false）',
      clrVidKeepImg.status === 200 && clrVidKeepImg.data.item.hasImage === true && clrVidKeepImg.data.item.hasVideo === false,
      clrVidKeepImg.data
    );
    await call('DELETE', '/api/admin/media/stick_purple');
    const finalMedia = await call('GET', '/api/media', undefined, { auth: false });
    check('图片与视频均清空后记录彻底移除', !(finalMedia.data.media || []).some((m) => m.key === 'stick_purple'));

    // C. 单顾客同时最多 3 笔进行中订单限制（jh_cid + contact 跨设备 + 幂等防误拦 + 改单免检 + 取消/已收货释放额度）
    const ipLim = fakeIp();
    const ps4DefSvc = JH_V2.createDefaultCatalog().services[0];
    const v2Base = JH_V2.createDefaultState(ps4DefSvc);

    const lim1 = await call('POST', '/api/orders', {
      serviceType: 'ps4_mod', customerName: '限额顾客', contact: 'wx_quota_888', remark: '第1单', state: baseState, v2State: v2Base
    }, { ip: ipLim, auth: false });
    const cidCookie = ((lim1.setCookie || '').match(/jh_cid=cid_[0-9a-f]{32}/) || [])[0] || '';
    check('下单自动签发长效 HttpOnly jh_cid Cookie', lim1.status === 201 && Boolean(cidCookie) && /HttpOnly/i.test(lim1.setCookie || ''), lim1.setCookie);

    const lim2 = await call('POST', '/api/orders', {
      serviceType: 'ps4_mod', customerName: '限额顾客', contact: 'wx_quota_888', remark: '第2单', state: baseState, v2State: v2Base
    }, { ip: ipLim, auth: false, headers: { Cookie: cidCookie } });

    const fp3 = JH_CALC.fingerprint('限额顾客', '第3单', baseState, 'wx_quota_888', { serviceType: 'ps4_mod', v2State: v2Base });
    const lim3Body = {
      serviceType: 'ps4_mod', customerName: '限额顾客', contact: 'wx_quota_888', remark: '第3单', state: baseState, v2State: v2Base, clientFingerprint: fp3
    };
    const lim3 = await call('POST', '/api/orders', lim3Body, { ip: ipLim, auth: false, headers: { Cookie: cidCookie } });
    check('同顾客连续下满 3 单全部成功', lim1.status === 201 && lim2.status === 201 && lim3.status === 201);

    const lim3Dup = await call('POST', '/api/orders', lim3Body, { ip: ipLim, auth: false, headers: { Cookie: cidCookie } });
    check('第 3 单手抖重复提交命中幂等（200 reused=true），绝不误报超限', lim3Dup.status === 200 && lim3Dup.data.reused === true && lim3Dup.data.order.id === lim3.data.order.id, lim3Dup.data);

    const lim4SameCid = await call('POST', '/api/orders', {
      serviceType: 'ps4_mod', customerName: '换个名字也拦', contact: '', remark: '第4单', state: baseState, v2State: v2Base
    }, { ip: fakeIp(), auth: false, headers: { Cookie: cidCookie } });
    check(
      '同设备 jh_cid 下第 4 单 → 409 ACTIVE_ORDER_LIMIT_REACHED 且返回 3 个占额单号',
      lim4SameCid.status === 409 && lim4SameCid.data.code === 'ACTIVE_ORDER_LIMIT_REACHED' && lim4SameCid.data.limit === 3 && lim4SameCid.data.activeCount === 3 && Array.isArray(lim4SameCid.data.activeCodes) && lim4SameCid.data.activeCodes.length === 3,
      lim4SameCid.data
    );

    const lim4SameContact = await call('POST', '/api/orders', {
      serviceType: 'ps4_mod', customerName: '换手机同微信号', contact: '  WX_QUOTA_888 ', remark: '跨设备第4单', state: baseState, v2State: v2Base
    }, { ip: fakeIp(), auth: false });
    check('换设备无 Cookie 但同联系方式下第 4 单 → 409 ACTIVE_ORDER_LIMIT_REACHED', lim4SameContact.status === 409 && lim4SameContact.data.code === 'ACTIVE_ORDER_LIMIT_REACHED', lim4SameContact.data);

    const lim3Edit = await call('PUT', `/api/orders/${lim3.data.order.id}`, {
      token: lim3.data.access.token, expectVersion: 1, customerName: '限额顾客', contact: 'wx_quota_888', remark: '满3单时改第3单', state: baseState, v2State: v2Base
    }, { ip: ipLim, auth: false, headers: { Cookie: cidCookie } });
    check('满 3 单时修改已有「待确认」订单正常放行（200 v2）', lim3Edit.status === 200 && lim3Edit.data.order.version === 2, lim3Edit.data);

    const lim3Cancel = await call('POST', `/api/orders/${lim3.data.order.id}/cancel`, {
      token: lim3.data.access.token, expectVersion: 2
    }, { ip: ipLim, auth: false, headers: { Cookie: cidCookie } });
    const limAfterCancel = await call('POST', '/api/orders', {
      serviceType: 'ps4_mod', customerName: '限额顾客', contact: 'wx_quota_888', remark: '取消后新单', state: baseState, v2State: v2Base
    }, { ip: ipLim, auth: false, headers: { Cookie: cidCookie } });
    check('客户取消 1 单后立即释放额度，可成功下新单（201）', lim3Cancel.status === 200 && limAfterCancel.status === 201, limAfterCancel.data);

    await call('PATCH', `/api/admin/orders/${lim1.data.order.id}`, { status: '已收货' });
    const limAfterRecv = await call('POST', '/api/orders', {
      serviceType: 'ps4_mod', customerName: '限额顾客', contact: 'wx_quota_888', remark: '已收货后新单', state: baseState, v2State: v2Base
    }, { ip: ipLim, auth: false, headers: { Cookie: cidCookie } });
    check('后台将 1 单改为「已收货」后立即释放额度，可成功下新单（201）', limAfterRecv.status === 201, limAfterRecv.data);

    for (const r of [lim1, lim2, lim3, limAfterCancel, limAfterRecv]) {
      if (r.data && r.data.order) await call('DELETE', `/api/admin/orders/${r.data.order.id}`);
    }

    // D. 新增独立 SKU + L1~L4 全层级 CRUD + 动态算价/BOM + 软下架拦截与老单无损闭环
    const newSku = await call('POST', '/api/admin/inventory', { code: 'CASE_METAL', name: '金属磨砂定制壳', unit: '套', stock: 5 });
    check('POST /api/admin/inventory 新增独立物料编码 → 201', newSku.status === 201 && newSku.data.item.code === 'CASE_METAL' && newSku.data.item.stock === 5, newSku.data);
    const dupSku = await call('POST', '/api/admin/inventory', { code: 'case_metal', name: '重复编码', unit: '套', stock: 1 });
    check('重复新增同编码物料 → 409 DUPLICATE_SKU', dupSku.status === 409 && dupSku.data.code === 'DUPLICATE_SKU', dupSku.data);

    // 为标配硅胶按键新增颜色「蓝」（共用 KEY_SIL 物料编码）
    const admCat0 = (await call('GET', '/api/admin/catalog')).data.catalog;
    const btnOg = admCat0.services[0].sections.find((s) => s.id === 'sec_buttons').parts.find((p) => p.id === 'part_btn').standard.item.optionGroups[0];
    const patchColorRes = await call('PATCH', `/api/admin/catalog/ps4_mod/option-groups/${btnOg.id}`, {
      options: [...btnOg.options, { id: 'opt_btn_blue', label: '蓝', color: '#007aff', enabled: true }]
    });
    check('PATCH 选项组新增按键颜色「蓝」→ 200', patchColorRes.status === 200 && patchColorRes.data.optionGroup.options.some((o) => o.label === '蓝'), patchColorRes.data);

    // 新增 L2 -> L3 -> L4（绑定 CASE_METAL，差价 +¥45）
    const addSecRes = await call('POST', '/api/admin/catalog/ps4_mod/sections', { title: '七、定制金属外观', shortTitle: '金属', optionalSection: true });
    const newSecId = addSecRes.data.section && addSecRes.data.section.id;
    const addPartRes = await call('POST', `/api/admin/catalog/ps4_mod/sections/${newSecId}/parts`, { name: '金属壳', standard: { exists: false }, hasAddons: true });
    const newPartId = addPartRes.data.part && addPartRes.data.part.id;
    const newGrpId = addPartRes.data.part && addPartRes.data.part.addonGroups[0].id;
    const addItemRes = await call('POST', `/api/admin/catalog/ps4_mod/parts/${newPartId}/items`, {
      addonGroupId: newGrpId, name: 'CNC 阳极金属后壳', defaultPrice: 45, unit: '套', bomCode: 'CASE_METAL', bomQty: 1
    });
    const newItem = addItemRes.data.item;
    check('细粒度 REST 新增 L2/L3/L4 配件并自动注册 priceKey → 201', addSecRes.status === 201 && addPartRes.status === 201 && addItemRes.status === 201 && Boolean(newItem && newItem.priceKey), addItemRes.data);

    const pubPricesAfterAdd = await call('GET', '/api/prices', undefined, { auth: false });
    check('新增 L4 配件价格自动同步至 GET /api/prices（+¥45）', pubPricesAfterAdd.data.prices[newItem.priceKey] === 45, pubPricesAfterAdd.data.prices);

    // 客户用新颜色「蓝」+ 新 L4 配件下单
    const livePubCat = (await call('GET', '/api/catalog', undefined, { auth: false })).data.catalog;
    const livePs4 = livePubCat.services.find((s) => s.id === 'ps4_mod');
    const dynCustom = JH_V2.createDefaultState(livePs4);
    dynCustom.std.part_btn = { og_btn_color: '蓝' };
    dynCustom.addons[newGrpId] = newItem.id;

    const dynOrdRes = await call('POST', '/api/orders', {
      serviceType: 'ps4_mod', customerName: '动态配件客户', contact: 'wx_dyn_1', state: baseState, v2State: dynCustom, priceRevision: pubPricesAfterAdd.data.revision
    }, { ip: fakeIp(), auth: false });
    check('选中新颜色「蓝」+ 新 L4 配件下单成功 → 服务端算价 650+45=¥695', dynOrdRes.status === 201 && dynOrdRes.data.order.totalPrice === 695, dynOrdRes.data);
    const dynOrdId = dynOrdRes.data.order.id;
    const dynAdminOrd = (await call('GET', '/api/admin/orders')).data.orders.find((o) => o.id === dynOrdId);
    check(
      '服务端拆解动态 BOM 正确：含 CASE_METAL(1) 且新颜色「蓝」自动归入 KEY_SIL 备注',
      Boolean(dynAdminOrd)
        && dynAdminOrd.bom.some((b) => b.code === 'CASE_METAL' && b.qty === 1)
        && dynAdminOrd.bom.some((b) => b.code === 'KEY_SIL' && b.notes.includes('蓝')),
      dynAdminOrd && dynAdminOrd.bom
    );

    // 锁单扣减自定义 SKU CASE_METAL（5 -> 4）
    const lockDyn = await call('POST', `/api/admin/orders/${dynOrdId}/toggle-stock`, {});
    check('锁单准确扣减新增独立 SKU CASE_METAL（5 → 4）', invMap(lockDyn.data.inventory).CASE_METAL === 4, invMap(lockDyn.data.inventory).CASE_METAL);

    // 软下架新 L4 配件
    const softOff = await call('PATCH', `/api/admin/catalog/ps4_mod/items/${newItem.id}`, { enabled: false });
    check('软下架新 L4 配件 → 200', softOff.status === 200 && softOff.data.item.enabled === false);
    const pubAfterOff = await call('GET', '/api/catalog', undefined, { auth: false });
    const ssrAfterOff = await (await fetch(`${BASE}/index.html`)).text();
    const ssrCatJson = (ssrAfterOff.match(/window\.__JH_CATALOG__=(\{[\s\S]*?\});window\.__JH_PRICES__=/) || [])[1] || '';
    check(
      '软下架后公共目录与 SSR __JH_CATALOG__ 立即隐藏该配件且绝不透出 enabled:false',
      Boolean(ssrCatJson)
        && !JSON.stringify(pubAfterOff.data.catalog).includes(newItem.id)
        && !JSON.stringify(pubAfterOff.data.catalog).includes('"enabled":false')
        && !ssrCatJson.includes(newItem.id)
        && !ssrCatJson.includes('"enabled":false'),
      { inPub: JSON.stringify(pubAfterOff.data.catalog).includes(newItem.id), inSsrCat: ssrCatJson.includes(newItem.id) }
    );

    const buyDisabled = await call('POST', '/api/orders', {
      serviceType: 'ps4_mod', customerName: '买下架件', state: baseState, v2State: dynCustom
    }, { ip: fakeIp(), auth: false });
    check('提交含已下架配件的新单 → 400 ITEM_UNAVAILABLE 拦截', buyDisabled.status === 400 && buyDisabled.data.code === 'ITEM_UNAVAILABLE', buyDisabled.data);

    // 软下架后，历史含该配件的老单查单 & 撤销扣库存零报错
    const mineOldDyn = await call('POST', '/api/orders/mine', { tokens: [dynOrdRes.data.access.token] }, { ip: fakeIp(), auth: false });
    const unlockOldDyn = await call('POST', `/api/admin/orders/${dynOrdId}/toggle-stock`, {});
    check(
      '配件下架后历史老单查单与按不可变 BOM 快照撤销扣库存零报错（CASE_METAL 4 → 5）',
      mineOldDyn.status === 200 && mineOldDyn.data.items[0].ok === true
        && unlockOldDyn.status === 200 && invMap(unlockOldDyn.data.inventory).CASE_METAL === 5,
      [mineOldDyn.status, unlockOldDyn.status]
    );

    // 重新上架并将新增配件调为 ¥0（限时免费）
    await call('PATCH', `/api/admin/catalog/ps4_mod/items/${newItem.id}`, { enabled: true });
    const dynFreePrice = await call('PUT', '/api/admin/prices', { prices: { [newItem.priceKey]: 0 } });
    check('PUT /api/admin/prices 支持将新增动态配件调为 ¥0（限时免费）', dynFreePrice.status === 200 && dynFreePrice.data.prices[newItem.priceKey] === 0, dynFreePrice.data);
    const dynFreeOrd = await call('POST', '/api/orders', {
      serviceType: 'ps4_mod', customerName: '动态限免客户', state: baseState, v2State: dynCustom, priceRevision: dynFreePrice.data.revision
    }, { ip: fakeIp(), auth: false });
    check(
      '动态配件 ¥0 限时免费下单 → 总价 ¥650 且配置单标注限时免费',
      dynFreeOrd.status === 201 && dynFreeOrd.data.order.totalPrice === 650 && JSON.stringify(dynFreeOrd.data.order.quote).includes('"isFreeAddon":true'),
      dynFreeOrd.data
    );

    // L1 服务新增与预留拦截测试
    const newL1 = await call('POST', '/api/admin/catalog/services', { name: 'Xbox精英手柄改装', status: 'reserved', basePrice: 599 });
    check('POST /api/admin/catalog/services 新增 L1 一级服务 → 201', newL1.status === 201 && Boolean(newL1.data.service && newL1.data.service.id), newL1.data);
    const orderReserved = await call('POST', '/api/orders', {
      serviceType: newL1.data.service.id, customerName: '买预留服务', state: baseState, v2State: { v: 2, serviceType: newL1.data.service.id, std: {}, addons: {}, addonOpts: {}, notes: {} }
    }, { ip: fakeIp(), auth: false });
    check('向未上线（reserved）L1 服务提交订单 → 400 SERVICE_UNAVAILABLE', orderReserved.status === 400 && orderReserved.data.code === 'SERVICE_UNAVAILABLE', orderReserved.data);

    // 清理测试单并恢复出厂默认目录、价目表与 31 项库存
    await call('DELETE', `/api/admin/orders/${dynOrdId}`);
    if (dynFreeOrd.data && dynFreeOrd.data.order) await call('DELETE', `/api/admin/orders/${dynFreeOrd.data.order.id}`);
    const restoreCat = await call('PUT', '/api/admin/catalog/ps4_mod', { catalog: JH_V2.createDefaultCatalog() });
    const restorePrices = await call('POST', '/api/admin/prices/reset', {});
    const restoreInv = await call('POST', '/api/admin/inventory/reset', {});
    check(
      '恢复默认目录、默认价格与 31 项标准库存完成',
      restoreCat.status === 200 && restorePrices.status === 200 && restoreInv.status === 200 && restoreInv.data.inventory.length === 31
    );

    // E. v2.1 专项：L4 自选互斥序号（1~5 及扩展 6+）、混合叠加算价 BOM 与 400 INVALID_OPTION 强拦截
    console.log('【v2.1 专项】L4 自选互斥序号（1~5 及 6+ 扩展） / 摇杆混选算价 BOM / 同号互斥 400 INVALID_OPTION');
    const admV21 = (await call('GET', '/api/admin/catalog')).data.catalog;
    const admStickGrp = admV21.services[0].sections.find((s) => s.id === 'sec_stick').parts.find((p) => p.id === 'part_stick').addonGroups[0];
    const mgLow = admStickGrp.items.find((i) => i.id === 'item_stick_low').mutexGroup;
    const mgPick = admStickGrp.items.find((i) => i.id === 'item_stick_pick').mutexGroup;
    const mgPurple = admStickGrp.items.find((i) => i.id === 'item_stick_purple').mutexGroup;
    check(
      'GET /api/admin/catalog 准确返回原始 mutexGroup（减阻尼=1, 特挑=2, 动感定制紫=2, mode=multi）',
      mgLow === 1 && mgPick === 2 && mgPurple === 2 && admStickGrp.mode === 'multi',
      { mgLow, mgPick, mgPurple, mode: admStickGrp.mode }
    );

    // 1) 混合叠加 + 叠加：摇杆 减阻尼[1](双边) + 特挑[2](双边) → 201，左侧 TMR 生效，addonTotal=100，STICK_JS13 附双备注
    const v2StackBoth = JH_V2.createDefaultState(admV21.services[0]);
    v2StackBoth.std.part_stick = { og_stick_model: 'js13pro' };
    v2StackBoth.addons.grp_stick_addon = ['item_stick_low', 'item_stick_pick'];
    v2StackBoth.addonOpts.item_stick_low = { og_low_damp_side: '双边' };
    v2StackBoth.addonOpts.item_stick_pick = { og_pick_side: '双边' };
    const ordStackBoth = await call('POST', '/api/orders', {
      serviceType: 'ps4_mod', customerName: '减阻尼加特挑', contact: 'wx_mix_1', v2State: v2StackBoth
    }, { ip: fakeIp(), auth: false });
    const admOrdStackBoth = ordStackBoth.data && ordStackBoth.data.order
      ? (await call('GET', '/api/admin/orders')).data.orders.find((o) => o.id === ordStackBoth.data.order.id)
      : null;
    const js13Bom = admOrdStackBoth && admOrdStackBoth.bom.find((b) => b.code === 'STICK_JS13');
    check(
      '摇杆混选「减阻尼[1](双边) + 特挑[2](双边)」→ 201，addonTotal=100，STICK_JS13 附带双备注',
      ordStackBoth.status === 201
        && ordStackBoth.data.order.addonTotal === 100
        && ordStackBoth.data.order.totalPrice === 750
        && Boolean(js13Bom)
        && js13Bom.qty === 2
        && js13Bom.notes.some((n) => n.includes('减阻尼(双边)') && n.includes('特挑2%(双边)')),
      { status: ordStackBoth.status, bom: admOrdStackBoth && admOrdStackBoth.bom }
    );

    // 2) 混合叠加 + 替换：摇杆 减阻尼[1](双边) + 动感定制紫[2] → 201，左侧 TMR 免选，addonTotal=70，STICK_DG_PURPLE 附减阻尼(双边)
    const v2StackReplace = JH_V2.createDefaultState(admV21.services[0]);
    delete v2StackReplace.std.part_stick; // 左侧 TMR 被动感定制紫覆盖后自动免选
    v2StackReplace.addons.grp_stick_addon = ['item_stick_low', 'item_stick_purple'];
    v2StackReplace.addonOpts.item_stick_low = { og_low_damp_side: '双边' };
    const ordStackReplace = await call('POST', '/api/orders', {
      serviceType: 'ps4_mod', customerName: '减阻尼加动感紫', contact: 'wx_mix_2', v2State: v2StackReplace
    }, { ip: fakeIp(), auth: false });
    const admOrdStackRep = ordStackReplace.data && ordStackReplace.data.order
      ? (await call('GET', '/api/admin/orders')).data.orders.find((o) => o.id === ordStackReplace.data.order.id)
      : null;
    const dgPurpleBom = admOrdStackRep && admOrdStackRep.bom.find((b) => b.code === 'STICK_DG_PURPLE');
    check(
      '摇杆混选「减阻尼[1](双边) + 动感定制紫[2]」→ 201，TMR 自动免选，addonTotal=70，BOM 无 STICK_JS13 且 STICK_DG_PURPLE 带减阻尼备注',
      ordStackReplace.status === 201
        && ordStackReplace.data.order.addonTotal === 70
        && ordStackReplace.data.order.totalPrice === 720
        && Boolean(admOrdStackRep)
        && !admOrdStackRep.bom.some((b) => b.code === 'STICK_JS13')
        && Boolean(dgPurpleBom)
        && dgPurpleBom.qty === 1
        && dgPurpleBom.notes.some((n) => n.includes('减阻尼(双边)')),
      { status: ordStackReplace.status, bom: admOrdStackRep && admOrdStackRep.bom }
    );
    check(
      '对客确认文本（formatCustomerText）展示混选明细且零后台数字序号泄露',
      !/\[[1-9]\d*\]/.test(JH_CALC.formatCustomerText(ordStackReplace.data.order))
        && JH_CALC.formatCustomerText(ordStackReplace.data.order).includes('动感定制紫')
        && JH_CALC.formatCustomerText(ordStackReplace.data.order).includes('减阻尼摇杆'),
      JH_CALC.formatCustomerText(ordStackReplace.data.order)
    );

    // 3) 非法提交同号互斥加配项：摇杆 特挑[2] + 动感定制紫[2] → 400 INVALID_OPTION
    const v2BadSameItemMg = JH_V2.createDefaultState(admV21.services[0]);
    v2BadSameItemMg.addons.grp_stick_addon = ['item_stick_pick', 'item_stick_purple'];
    v2BadSameItemMg.addonOpts.item_stick_pick = { og_pick_side: '双边' };
    const badSameItemRes = await call('POST', '/api/orders', {
      serviceType: 'ps4_mod', customerName: '非法同号摇杆', v2State: v2BadSameItemMg
    }, { ip: fakeIp(), auth: false });
    check(
      '非法提交同号互斥加配项「特挑[2] + 动感定制紫[2]」→ 400 INVALID_OPTION',
      badSameItemRes.status === 400 && badSameItemRes.data.code === 'INVALID_OPTION',
      badSameItemRes.data
    );

    // 4) 非法提交同号互斥跨组选项：类肤壳 经典四色黑[1] + 撞色四色橙[1] → 400 INVALID_OPTION
    const v2BadSkinOpts = JH_V2.createDefaultState(admV21.services[0]);
    v2BadSkinOpts.addons.grp_shell_addon = 'item_shell_skin';
    v2BadSkinOpts.addonOpts.item_shell_skin = { og_skin_40: '黑', og_skin_60: '橙' };
    const badSkinRes = await call('POST', '/api/orders', {
      serviceType: 'ps4_mod', customerName: '非法双色类肤壳', v2State: v2BadSkinOpts
    }, { ip: fakeIp(), auth: false });
    check(
      '非法提交同号互斥选项「类肤壳：经典四色黑[1] + 撞色四色橙[1]」→ 400 INVALID_OPTION',
      badSkinRes.status === 400 && badSkinRes.data.code === 'INVALID_OPTION',
      badSkinRes.data
    );

    // 5) 修改订单（PUT /api/orders/:id）非法传入同号互斥项 → 400 INVALID_OPTION；合法切换混选 → 200
    const badEditMutex = await call('PUT', `/api/orders/${ordStackBoth.data.order.id}`, {
      token: ordStackBoth.data.access.token,
      expectVersion: 1,
      customerName: '改单非法同号',
      v2State: v2BadSameItemMg
    }, { ip: fakeIp(), auth: false });
    check(
      'PUT /api/orders/:id 改单非法提交同号互斥项 → 400 INVALID_OPTION',
      badEditMutex.status === 400 && badEditMutex.data.code === 'INVALID_OPTION',
      badEditMutex.data
    );

    const okEditMix = await call('PUT', `/api/orders/${ordStackBoth.data.order.id}`, {
      token: ordStackBoth.data.access.token,
      expectVersion: 1,
      customerName: '改单合法混选',
      v2State: v2StackReplace
    }, { ip: fakeIp(), auth: false });
    check(
      'PUT /api/orders/:id 改单从「减阻尼+特挑(¥750)」改为「减阻尼+动感紫(¥720)」→ 200',
      okEditMix.status === 200 && okEditMix.data.order.totalPrice === 720 && okEditMix.data.order.version === 2,
      okEditMix.data
    );

    // 6) L4 互斥序号边界校验（1~99）、扩展序号 6+、append/stack 兼容与软下架保留原 mutexGroup
    const badMgZero = await call('PATCH', '/api/admin/catalog/ps4_mod/items/item_acc_bag', { mutexGroup: 0 });
    const badMg100 = await call('PATCH', '/api/admin/catalog/ps4_mod/items/item_acc_bag', { mutexGroup: 100 });
    check('mutexGroup 超出 1~99 范围（0 / 100）→ 400 INVALID_CATALOG', badMgZero.status === 400 && badMg100.status === 400, [badMgZero.status, badMg100.status]);

    const extMg6 = await call('PATCH', '/api/admin/catalog/ps4_mod/items/item_acc_bag', { mutexGroup: 6, relation: 'append' });
    check(
      'PATCH L4 配件扩展 mutexGroup=6 且兼容 relation=append → 200',
      extMg6.status === 200 && extMg6.data.item.mutexGroup === 6 && extMg6.data.item.relation === 'append',
      extMg6.data.item
    );
    const softOffMg6 = await call('PATCH', '/api/admin/catalog/ps4_mod/items/item_acc_bag', { enabled: false });
    const checkAdminAfterOff = (await call('GET', '/api/admin/catalog')).data.catalog.services[0]
      .sections.find((s) => s.id === 'sec_accessories').parts[0].addonGroups[0].items.find((i) => i.id === 'item_acc_bag');
    const reOnMg6 = await call('PATCH', '/api/admin/catalog/ps4_mod/items/item_acc_bag', { enabled: true });
    check(
      '软下架配件完整保留原 mutexGroup=6，重新上架原位恢复为 6',
      softOffMg6.status === 200 && checkAdminAfterOff.enabled === false && checkAdminAfterOff.mutexGroup === 6
        && reOnMg6.status === 200 && reOnMg6.data.item.enabled === true && reOnMg6.data.item.mutexGroup === 6,
      { afterOff: checkAdminAfterOff, afterOn: reOnMg6.data.item }
    );

    // 动态调整动感定制紫互斥序号为 3 后，特挑[2] + 动感紫[3] 立即变为允许同选；恢复默认后再次互斥
    await call('PATCH', '/api/admin/catalog/ps4_mod/items/item_stick_purple', { mutexGroup: 3 });
    const nowAllowed = await call('POST', '/api/orders', {
      serviceType: 'ps4_mod', customerName: '动态改号可同选', v2State: v2BadSameItemMg
    }, { ip: fakeIp(), auth: false });
    check('后台将动感定制紫改为序号 3 后，「特挑[2] + 动感紫[3]」动态放行 → 201', nowAllowed.status === 201, nowAllowed.data);

    // 7) 五轮鲁棒性专项回归：原型链保留键拦截、标配子项软下架、幂等重放 jh_cid 一致性、reconcileState 自动清理与 seedPrice 保留
    const protoSvc = await call('POST', '/api/admin/catalog/services', { id: '__proto__', name: '非法原型键' });
    const protoPrice = await call('PUT', '/api/admin/prices', { prices: JSON.parse('{"constructor":20}') });
    const protoMedia = await call('PUT', '/api/admin/media/__proto__/video', { videoUrl: 'https://b23.tv/abc' });
    check(
      '保留关键字（__proto__ / constructor）在目录ID、价格键与媒体键中统一拦截 → 400',
      protoSvc.status === 400 && protoPrice.status === 400 && protoMedia.status === 400,
      [protoSvc.status, protoPrice.status, protoMedia.status]
    );

    // 标配子项单独软下架（part.standard.item.enabled = false）后，基于公共目录的正常订单仍可 201，而携带旧标配值的脏提交返 400 ITEM_UNAVAILABLE
    const catStdOff = (await call('GET', '/api/admin/catalog')).data.catalog;
    catStdOff.services[0].sections.find((s) => s.id === 'sec_stick').parts.find((p) => p.id === 'part_cap').standard.item.enabled = false;
    await call('PUT', '/api/admin/catalog/ps4_mod', { catalog: catStdOff });
    const pubWhenStdOff = (await call('GET', '/api/catalog', undefined, { auth: false })).data.catalog.services[0];
    const okWhenStdOff = await call('POST', '/api/orders', {
      serviceType: 'ps4_mod', customerName: '标配项单独下架', v2State: JH_V2.createDefaultState(pubWhenStdOff)
    }, { ip: fakeIp(), auth: false });
    const staleWhenStdOffState = JH_V2.createDefaultState(pubWhenStdOff);
    staleWhenStdOffState.std.part_cap = { og_fake: '原装' };
    const staleWhenStdOff = await call('POST', '/api/orders', {
      serviceType: 'ps4_mod', customerName: '携带旧标配提交', v2State: staleWhenStdOffState
    }, { ip: fakeIp(), auth: false });
    check(
      '标配子项单独软下架后：新公共目录下单正常 201，旧页面残留标配值返 400 ITEM_UNAVAILABLE',
      okWhenStdOff.status === 201 && staleWhenStdOff.status === 400 && staleWhenStdOff.data.code === 'ITEM_UNAVAILABLE',
      [okWhenStdOff.status, staleWhenStdOff.status]
    );

    // 首次无 Cookie 下单触发幂等重放时，下发的 jh_cid 必须与首次落库的 customer_cid 严格一致
    const ipIdemCid = fakeIp();
    const idemBody = {
      serviceType: 'ps4_mod',
      customerName: '幂等CID一致性',
      v2State: JH_V2.createDefaultState(pubWhenStdOff),
      clientFingerprint: 'fp_idem_cid_consistency_v21'
    };
    const idem1 = await call('POST', '/api/orders', idemBody, { ip: ipIdemCid, auth: false });
    const idem2 = await call('POST', '/api/orders', idemBody, { ip: ipIdemCid, auth: false });
    const idemCid1 = ((idem1.setCookie || '').match(/jh_cid=(cid_[0-9a-f]{32})/) || [])[1] || '';
    const idemCid2 = ((idem2.setCookie || '').match(/jh_cid=(cid_[0-9a-f]{32})/) || [])[1] || '';
    check(
      '首次无 Cookie 下单触发幂等重放（200 reused=true）时复用同一 jh_cid Cookie',
      idem1.status === 201 && idem2.status === 200 && idem2.data.reused === true && Boolean(idemCid1) && idemCid1 === idemCid2,
      { idemCid1, idemCid2 }
    );

    // 同构 reconcileStateWithService 自动清理软下架加配项/颜色并补齐必选默认值，且 collectPriceEntries 保留出厂 seedPrice
    const dirtyBeforeReconcile = JH_V2.createDefaultState(pubWhenStdOff);
    dirtyBeforeReconcile.addons.grp_acc_addon = ['item_acc_cable', 'item_removed_ghost'];
    dirtyBeforeReconcile.std.part_btn = { og_btn_color: '已下架幽灵色' };
    const reconciled = JH_V2.reconcileStateWithService(pubWhenStdOff, dirtyBeforeReconcile);
    check(
      'JH_V2.reconcileStateWithService 自动剔除已下架加配/规格并补齐必选默认色',
      reconciled.pruned.length >= 2
        && reconciled.state.addons.grp_acc_addon === 'item_acc_cable'
        && reconciled.state.std.part_btn.og_btn_color === '黑',
      reconciled
    );

    await call('PUT', '/api/admin/prices', { prices: { shellOem: 38 } });
    const admCatAfterPriceEdit = (await call('GET', '/api/admin/catalog')).data.catalog.services[0];
    const shellEntry = JH_V2.collectPriceEntries(admCatAfterPriceEdit).find((e) => e.key === 'shellOem');
    check(
      '调价后 JH_V2.collectPriceEntries 仍保留出厂基准 defaultPrice=20（catalogPrice=38），确保后台恢复默认价不失效',
      Boolean(shellEntry) && shellEntry.defaultPrice === 20 && shellEntry.catalogPrice === 38,
      shellEntry
    );
    await call('POST', '/api/admin/prices/reset', {});

    // 清理 v2.1 测试单并恢复默认目录
    for (const r of [ordStackBoth, ordStackReplace, nowAllowed, okWhenStdOff, idem1]) {
      if (r.data && r.data.order) await call('DELETE', `/api/admin/orders/${r.data.order.id}`);
    }
    await call('PUT', '/api/admin/catalog/ps4_mod', { catalog: JH_V2.createDefaultCatalog() });

    // ---------------------------------------------------------------- 改密
    console.log('【改密】');
    const cookieMain = cookie;
    const login2 = await call('POST', '/api/admin/login', { password: ADMIN_PWD }, { ip: fakeIp(), auth: false });
    const cookieOther = (login2.setCookie || '').split(';')[0];
    const pwBad = await call('POST', '/api/admin/password', { oldPassword: 'wrong', newPassword: 'abcd1234' });
    check('旧密码错误 → 400', pwBad.status === 400);
    const pwShort = await call('POST', '/api/admin/password', { oldPassword: ADMIN_PWD, newPassword: ' ab ' });
    check('新密码过短 → 400', pwShort.status === 400);
    const pwOk = await call('POST', '/api/admin/password', { oldPassword: ADMIN_PWD, newPassword: 'NewPass#2026' });
    check('改密成功', pwOk.status === 200);
    cookie = cookieOther;
    const otherMe = await call('GET', '/api/admin/me');
    check('其他旧会话失效 → 401', otherMe.status === 401);
    cookie = cookieMain;
    const mainMe = await call('GET', '/api/admin/me');
    check('当前会话保持有效', mainMe.status === 200);
    const loginNew = await call('POST', '/api/admin/login', { password: 'NewPass#2026' }, { ip: fakeIp(), auth: false });
    check('新密码可登录', loginNew.status === 200);
    const revert = await call('POST', '/api/admin/password', { oldPassword: 'NewPass#2026', newPassword: ADMIN_PWD });
    check('改回原密码', revert.status === 200);

    // ---------------------------------------------------------------- 3（爆破锁定）
    console.log('【3】连续输错 5 次锁定 60 秒');
    const ipL = fakeIp();
    const results = [];
    for (let i = 0; i < 5; i++) {
      const r = await call('POST', '/api/admin/login', { password: `wrong${i}` }, { ip: ipL, auth: false });
      results.push([r.status, r.data.remainingAttempts]);
    }
    check('前 4 次 401 且剩余次数递减 4→1', JSON.stringify(results.slice(0, 4)) === JSON.stringify([[401, 4], [401, 3], [401, 2], [401, 1]]), results);
    check('第 5 次 → 429', results[4][0] === 429, results);
    const locked = await call('POST', '/api/admin/login', { password: ADMIN_PWD }, { ip: ipL, auth: false });
    check('锁定期内正确密码也 → 429 且带 retryAfter', locked.status === 429 && locked.data.retryAfter > 0 && locked.headers.get('retry-after'), locked.data);
    const otherIp = await call('POST', '/api/admin/login', { password: ADMIN_PWD }, { ip: fakeIp(), auth: false });
    check('锁定按 IP 隔离，其他 IP 可正常登录', otherIp.status === 200);
  }

  // ---------------------------------------------------------------- 退出
  const logout = await call('POST', '/api/admin/logout', {});
  check('退出登录 → 200 且清除 Cookie', logout.status === 200 && /Max-Age=0/.test(logout.setCookie || ''));
  const afterLogout = await call('GET', '/api/admin/orders');
  check('退出后访问管理接口 → 401', afterLogout.status === 401);

  // 清理本次测试产生的订单（重新登录后删除）
  const relog = await call('POST', '/api/admin/login', { password: ADMIN_PWD }, { ip: fakeIp(), auth: false });
  cookie = (relog.setCookie || '').split(';')[0];
  for (const id of createdIds) {
    await call('DELETE', `/api/admin/orders/${encodeURIComponent(id)}`);
  }
  await call('POST', '/api/admin/logout', {});

  console.log(`\n结果：${passed} 通过，${failed} 失败\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('自测脚本异常：', err);
  process.exit(2);
});
