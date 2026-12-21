/**
 * 海洋手柄工坊 · 核心配置库、计价引擎、BOM 映射与云端 API 客户端
 *
 * 本文件为「同构模块」：
 *   - 浏览器端：挂载 window.JH_CONFIG / window.JH_CALC / window.JH_API；
 *   - Node 服务端：server.js 通过 require('./js/catalog.js') 复用同一套计价与 BOM 规则，
 *     服务端以自身磁盘上的这份代码为准独立重算价格，绝不信任前端传来的金额。
 *
 * 安全约定：本文件中不得出现任何管理员密码字面量或哈希；登录 / 改密全部走 /order/api/admin/*。
 */

(function (root, factory) {
  const lib = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = lib;
  }
  if (root && typeof root === 'object' && typeof root.document !== 'undefined') {
    root.JH_CONFIG = lib.JH_CONFIG;
    root.JH_CALC = lib.JH_CALC;
    root.JH_API = lib.JH_API;
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const ORDER_STATUSES = ['待确认', '已锁单备料', '装机中', '已发货', '已收货', '已取消'];
  // 客户可见的进度条（已取消单独展示）
  const PROGRESS_STEPS = ['待确认', '已锁单备料', '装机中', '已发货', '已收货'];

  /**
   * 版本化价目表（唯一的价格来源）
   * - 改价：复制最新一版，改日期与数字，再把 CURRENT_PRICE_VERSION 指向新版本即可；
   *   页面上的价格标签、计价、配置单、后端校验会全部自动跟随。
   * - 旧版本必须保留：每张订单在下单 / 修改时会保存当时的报价快照；
   *   早于快照功能的历史订单，后端会用这些旧价目表还原当时的分项价格。
   */
  const PRICE_TABLES = {
    '2026-12-15': {
      base: 650,
      shellOem: 20, shellSkin40: 40, shellSkin60: 60, shellPurple: 70,
      stickDgPurple: 30, lowDamp: 20, cherryPick: 30, cap: 30,
      btnUv: 20, funcMenu: 30, funcTouchpadSw: 15, funcTouchpadIc: 30,
      shoulder: 50, trigger: 25, miniFeiyi: 20,
      backSwapSw: 30, backSwapDse: 60, backSwapXbox: 100, backAdd4055: 50, backAddSw: 70,
      accZilongCable: 25, accControllerBag: 15
    },
    '2026-12-14': {
      base: 650,
      shellOem: 20, shellSkin40: 40, shellSkin60: 60, shellPurple: 70,
      stickDgPurple: 30, lowDamp: 20, cherryPick: 30, cap: 30,
      btnUv: 20, funcMenu: 30, funcTouchpadSw: 15, funcTouchpadIc: 30,
      shoulder: 60, trigger: 30, miniFeiyi: 20,
      backSwapSw: 30, backSwapDse: 60, backSwapXbox: 100, backAdd4055: 50, backAddSw: 70,
      accZilongCable: 25, accControllerBag: 15
    },
    '2026-11-27': {
      base: 650,
      shellOem: 20, shellSkin40: 30, shellSkin60: 30, shellPurple: 70,
      stickDgPurple: 20, lowDamp: 20, cherryPick: 30, cap: 30,
      btnUv: 20, funcMenu: 20, funcTouchpadSw: 10, funcTouchpadIc: 20,
      shoulder: 40, trigger: 20, miniFeiyi: 20,
      backSwapSw: 30, backSwapDse: 60, backSwapXbox: 100, backAdd4055: 50, backAddSw: 70,
      accZilongCable: 25, accControllerBag: 15
    },
    '2026-11-24': {
      base: 650,
      shellOem: 20, shellSkin40: 20, shellSkin60: 20, shellPurple: 70,
      stickDgPurple: 50, lowDamp: 20, cherryPick: 30, cap: 30,
      btnUv: 20, funcMenu: 20, funcTouchpadSw: 10, funcTouchpadIc: 20,
      shoulder: 40, trigger: 20, miniFeiyi: 20,
      backSwapSw: 30, backSwapDse: 80, backSwapXbox: 100, backAdd4055: 50, backAddSw: 70,
      accZilongCable: 25, accControllerBag: 15
    }
  };
  const CURRENT_PRICE_VERSION = '2026-12-15';
  const DEFAULT_PRICES = Object.freeze({ ...PRICE_TABLES[CURRENT_PRICE_VERSION] });
  const PRICES = { ...DEFAULT_PRICES };
  // 从新到旧排列，用于还原历史订单
  const PRICE_VERSIONS = Object.keys(PRICE_TABLES).sort().reverse();

  // 全站 23 个可调价项元数据（供后台「价格管理」分组渲染与校验使用）
  const PRICE_META = [
    { key: 'base', group: '基础套餐', groupId: 'base', name: '基础套餐（2+2）', desc: '两小肩 + 两背键 · 整机全包标配', unit: '一口价', allowZero: false, min: 1, max: 9999 },

    { key: 'shellOem', group: '一、主板与壳料', groupId: 'shell', name: '换色类原装壳', desc: '替换标配黑色类原装壳', unit: '套', allowZero: true, min: 0, max: 9999 },
    { key: 'shellSkin40', group: '一、主板与壳料', groupId: 'shell', name: '类肤壳 · 经典四色', desc: '黑 / 白 / 红 / 蓝 四色同价', unit: '套', allowZero: true, min: 0, max: 9999 },
    { key: 'shellSkin60', group: '一、主板与壳料', groupId: 'shell', name: '类肤壳 · 撞色四色', desc: '橙 / 青 / 紫 / 绿 四色同价', unit: '套', allowZero: true, min: 0, max: 9999 },
    { key: 'shellPurple', group: '一、主板与壳料', groupId: 'shell', name: '动感紫透壳', desc: '透明紫定制壳体', unit: '套', allowZero: true, min: 0, max: 9999 },

    { key: 'lowDamp', group: '二、摇杆总成', groupId: 'stick', name: '减阻尼摇杆（-20%）', desc: '按单只计价 · 双边自动 ×2', unit: '/只', allowZero: true, min: 0, max: 9999 },
    { key: 'cherryPick', group: '二、摇杆总成', groupId: 'stick', name: '特挑摇杆（2%以内）', desc: '按单只计价 · 双边自动 ×2', unit: '/只', allowZero: true, min: 0, max: 9999 },
    { key: 'stickDgPurple', group: '二、摇杆总成', groupId: 'stick', name: '动感定制紫 js13pro', desc: '整对换装', unit: '/对', allowZero: true, min: 0, max: 9999 },
    { key: 'cap', group: '二、摇杆总成', groupId: 'stick', name: '可替换摇杆帽', desc: '动感 1、2 号 / 类 dse 帽', unit: '套', allowZero: true, min: 0, max: 9999 },

    { key: 'btnUv', group: '三、正面按键', groupId: 'buttons', name: '光固化防晃按键', desc: '黑 / 白 二选一', unit: '套', allowZero: true, min: 0, max: 9999 },
    { key: 'funcMenu', group: '三、正面按键', groupId: 'buttons', name: '菜单背包微动', desc: '功能键加配（可多选）', unit: '项', allowZero: true, min: 0, max: 9999 },
    { key: 'funcTouchpadSw', group: '三、正面按键', groupId: 'buttons', name: '触摸板微动', desc: '功能键加配（可多选）', unit: '项', allowZero: true, min: 0, max: 9999 },
    { key: 'funcTouchpadIc', group: '三、正面按键', groupId: 'buttons', name: '触摸板 IC（触摸功能）', desc: '功能键加配（可多选）', unit: '项', allowZero: true, min: 0, max: 9999 },

    { key: 'shoulder', group: '四、肩键与扳机', groupId: 'triggers', name: '肩键大微动', desc: '重/轻 · 脆/弹 四手感可选', unit: '套', allowZero: true, min: 0, max: 9999 },
    { key: 'trigger', group: '四、肩键与扳机', groupId: 'triggers', name: '扳机大微动', desc: '重/轻 · 脆/弹 四手感可选', unit: '套', allowZero: true, min: 0, max: 9999 },

    { key: 'miniFeiyi', group: '五、拓展小肩与背键', groupId: 'back', name: '换飞翼两小肩', desc: '替换标配动手小子两小肩', unit: '对', allowZero: true, min: 0, max: 9999 },
    { key: 'backSwapSw', group: '五、拓展小肩与背键', groupId: 'back', name: '换微动两背', desc: '替换标配 4055 开关两背', unit: '对', allowZero: true, min: 0, max: 9999 },
    { key: 'backSwapDse', group: '五、拓展小肩与背键', groupId: 'back', name: '换类 dse 磁吸两背', desc: '替换标配两背（自备拨片）', unit: '对', allowZero: true, min: 0, max: 9999 },
    { key: 'backSwapXbox', group: '五、拓展小肩与背键', groupId: 'back', name: '换类 xbox 磁吸两背', desc: '替换标配两背', unit: '对', allowZero: true, min: 0, max: 9999 },
    { key: 'backAdd4055', group: '五、拓展小肩与背键', groupId: 'back', name: '加 4055 两背（升级四背）', desc: '增配两背 · 可与换装同选', unit: '对', allowZero: true, min: 0, max: 9999 },
    { key: 'backAddSw', group: '五、拓展小肩与背键', groupId: 'back', name: '加微动两背（升级四背）', desc: '增配两背 · 可与换装同选', unit: '对', allowZero: true, min: 0, max: 9999 },

    { key: 'accZilongCable', group: '六、周边配件', groupId: 'accessories', name: '紫龙线', desc: '周边配件（可多选加购）', unit: '条', allowZero: true, min: 0, max: 9999 },
    { key: 'accControllerBag', group: '六、周边配件', groupId: 'accessories', name: '手柄包', desc: '周边配件（可多选加购）', unit: '个', allowZero: true, min: 0, max: 9999 }
  ];
  const PRICE_META_MAP = Object.fromEntries(PRICE_META.map((m) => [m.key, m]));
  const PRICE_PREVIEW_STORAGE_KEY = 'jh_price_preview_v1';

  function sanitizePriceTable(raw, fallback = DEFAULT_PRICES) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const out = {};
    PRICE_META.forEach((m) => {
      const v = Number(src[m.key]);
      if (Number.isInteger(v) && v >= m.min && v <= m.max) {
        out[m.key] = v;
      } else {
        out[m.key] = fallback[m.key];
      }
    });
    Object.keys(src).forEach((k) => {
      if (Object.prototype.hasOwnProperty.call(out, k)) return;
      if (!/^[a-zA-Z0-9_-]{2,64}$/.test(k)) return;
      const v = Number(src[k]);
      if (Number.isInteger(v) && v >= 0 && v <= 9999) {
        out[k] = v;
      }
    });
    return out;
  }

  function applyRuntimePrices(raw) {
    const clean = sanitizePriceTable(raw, DEFAULT_PRICES);
    Object.keys(PRICES).forEach((k) => {
      if (!Object.prototype.hasOwnProperty.call(DEFAULT_PRICES, k) && !Object.prototype.hasOwnProperty.call(clean, k)) {
        delete PRICES[k];
      }
    });
    Object.keys(clean).forEach((k) => { PRICES[k] = clean[k]; });
    JH_CONFIG.basePrice = PRICES.base;
    Object.keys(ACCESSORY_MAP).forEach((k) => {
      ACCESSORY_MAP[k].price = PRICES[ACCESSORY_MAP[k].priceKey];
    });
    return { ...PRICES };
  }

  // 类肤壳色系与差价映射（多选一，不再手动填写）
  const SKIN_COLORS_40 = ['黑', '白', '红', '蓝'];
  const SKIN_COLORS_60 = ['橙', '青', '紫', '绿'];
  const SKIN_COLORS_ALL = [...SKIN_COLORS_40, ...SKIN_COLORS_60];

  // 周边配件定义（可多选叠加）
  const ACCESSORY_MAP = {
    zilong_cable: { name: '紫龙线', priceKey: 'accZilongCable', price: PRICES.accZilongCable, bomCode: 'CABLE' },
    controller_bag: { name: '手柄包', priceKey: 'accControllerBag', price: PRICES.accControllerBag, bomCode: 'BAG' }
  };
  const ACCESSORY_KEYS = Object.keys(ACCESSORY_MAP);

  // 数据库可托管的详情图片槽位清单（覆盖全站 35 个标配 / 加配 / 周边配件，支持后台随时上传/替换，前台自动出现「展开详情」按钮）
  const MEDIA_SLOTS = [
    // 一、主板与壳料
    { key: 'std_board_keshan2', groupId: 'shell', group: '一、主板与壳料', kind: '标配', title: '氪闪2 主板实拍', caption: '基础套餐标配：氪闪2 主板（整机全包）', defaultFile: '' },
    { key: 'std_shell_black', groupId: 'shell', group: '一、主板与壳料', kind: '标配', title: '类原装壳（黑）实拍', caption: '基础套餐标配：类原装黑色外壳', defaultFile: '' },
    { key: 'shell_oem', groupId: 'shell', group: '一、主板与壳料', kind: '加配', priceKey: 'shellOem', title: '类原装壳 · 全色系实拍', caption: '换色类原装壳（+¥20），参考实拍在备注中填写期望颜色', defaultFile: 'shell_oem.jpg' },
    { key: 'shell_skin_40', groupId: 'shell', group: '一、主板与壳料', kind: '加配', priceKey: 'shellSkin40', title: '类肤壳 · 经典四色（+¥40）', caption: '左上：黑 ｜ 右上：白 ｜ 左下：红 ｜ 右下：蓝', defaultFile: 'shell_skin_40.jpg' },
    { key: 'shell_skin_60', groupId: 'shell', group: '一、主板与壳料', kind: '加配', priceKey: 'shellSkin60', title: '类肤壳 · 撞色四色（+¥60）', caption: '左上：橙 ｜ 右上：青 ｜ 左下：紫 ｜ 右下：绿', defaultFile: 'shell_skin_60.jpg' },
    { key: 'shell_purple', groupId: 'shell', group: '一、主板与壳料', kind: '加配', priceKey: 'shellPurple', title: '动感紫透壳实拍', caption: '动感紫透壳（+¥70）详情参考图', defaultFile: '' },
    { key: 'shell_custom_self', groupId: 'shell', group: '一、主板与壳料', kind: '自购', title: '定制外壳（自购）参考', caption: '支持自备定制外壳寄装（免收壳料差价）', defaultFile: '' },

    // 二、摇杆总成
    { key: 'std_stick_tmr', groupId: 'stick', group: '二、摇杆总成', kind: '标配', title: 'TMR 摇杆实拍', caption: '基础套餐标配：js13pro / rs13max / ds13max 可选', defaultFile: '' },
    { key: 'stick_low_damp', groupId: 'stick', group: '二、摇杆总成', kind: '加配', priceKey: 'lowDamp', title: '减阻尼摇杆（-20%）实拍', caption: '减阻尼摇杆（+¥20/只，可选单边或双边）详情参考图', defaultFile: '' },
    { key: 'stick_cherry_pick', groupId: 'stick', group: '二、摇杆总成', kind: '加配', priceKey: 'cherryPick', title: '特挑摇杆（2%以内）实拍', caption: '特挑摇杆（+¥30/只，可选单边或双边）详情参考图', defaultFile: '' },
    { key: 'stick_purple', groupId: 'stick', group: '二、摇杆总成', kind: '加配', priceKey: 'stickDgPurple', title: '动感定制紫 js13pro 实拍', caption: '动感定制紫 js13pro（+¥30/对）详情参考图', defaultFile: '' },
    { key: 'std_cap_oem', groupId: 'stick', group: '二、摇杆总成', kind: '标配', title: '原装摇杆帽实拍', caption: '基础套餐标配：原装摇杆帽', defaultFile: '' },
    { key: 'cap_replace', groupId: 'stick', group: '二、摇杆总成', kind: '加配', priceKey: 'cap', title: '可替换摇杆帽实拍', caption: '动感1、2号 / 类dse帽（+¥30）详情参考图', defaultFile: '' },

    // 三、正面按键
    { key: 'std_btn_silicone', groupId: 'buttons', group: '三、正面按键', kind: '标配', title: '硅胶注塑按键实拍', caption: '基础套餐标配：硅胶注塑按键（黑 / 白 / 粉）', defaultFile: '' },
    { key: 'btn_uv', groupId: 'buttons', group: '三、正面按键', kind: '加配', priceKey: 'btnUv', title: '光固化防晃按键实拍', caption: '光固化防晃按键（黑 / 白，+¥20）详情参考图', defaultFile: '' },
    { key: 'btn_custom_self', groupId: 'buttons', group: '三、正面按键', kind: '自购', title: '定制按键（自购）参考', caption: '支持自备定制按键寄装（免收按键差价）', defaultFile: '' },
    { key: 'std_func_oem', groupId: 'buttons', group: '三、正面按键', kind: '标配', title: '原装功能键增高实拍', caption: '基础套餐标配：原装功能键增高', defaultFile: '' },
    { key: 'func_menu_sw', groupId: 'buttons', group: '三、正面按键', kind: '加配', priceKey: 'funcMenu', title: '菜单背包微动实拍', caption: '菜单背包微动（+¥30）详情参考图', defaultFile: '' },
    { key: 'func_touchpad_sw', groupId: 'buttons', group: '三、正面按键', kind: '加配', priceKey: 'funcTouchpadSw', title: '触摸板微动实拍', caption: '触摸板微动（+¥15）详情参考图', defaultFile: '' },
    { key: 'func_touchpad_ic', groupId: 'buttons', group: '三、正面按键', kind: '加配', priceKey: 'funcTouchpadIc', title: '触摸板 IC（触摸功能）实拍', caption: '触摸板 IC（+¥30）详情参考图', defaultFile: '' },
    { key: 'std_face8_sw', groupId: 'buttons', group: '三、正面按键', kind: '标配', title: '正八开关（小微动 / 轻触）实拍', caption: '基础套餐标配：小微动 / 轻触开关二选一', defaultFile: '' },

    // 四、肩键与扳机
    { key: 'std_shoulder_sw', groupId: 'triggers', group: '四、肩键与扳机', kind: '标配', title: '肩键标配开关实拍', caption: '基础套餐标配：肩键小微动 / 轻触开关二选一', defaultFile: '' },
    { key: 'shoulder_big_sw', groupId: 'triggers', group: '四、肩键与扳机', kind: '加配', priceKey: 'shoulder', title: '肩键大微动实拍', caption: '肩键大微动（+¥50，重/轻｜脆/弹）详情参考图', defaultFile: '' },
    { key: 'std_trigger_scuf', groupId: 'triggers', group: '四、肩键与扳机', kind: '标配', title: 'SCUF 扳机小微动实拍', caption: '基础套餐标配：SCUF 扳机小微动', defaultFile: '' },
    { key: 'trigger_big_sw', groupId: 'triggers', group: '四、肩键与扳机', kind: '加配', priceKey: 'trigger', title: '扳机大微动实拍', caption: '扳机大微动（+¥25，重/轻｜脆/弹）详情参考图', defaultFile: '' },

    // 五、拓展小肩与背键
    { key: 'std_ms_dsxz', groupId: 'back', group: '五、拓展小肩与背键', kind: '标配', title: '动手小子微动两小肩实拍', caption: '基础套餐标配：黑 / 白 / 白透 / 粉透 可选', defaultFile: '' },
    { key: 'ms_feiyi', groupId: 'back', group: '五、拓展小肩与背键', kind: '加配', priceKey: 'miniFeiyi', title: '飞翼两小肩实拍', caption: '换装飞翼两小肩（+¥20）详情参考图', defaultFile: '' },
    { key: 'std_back_4055', groupId: 'back', group: '五、拓展小肩与背键', kind: '标配', title: '4055 开关两背实拍', caption: '基础套餐标配：黑 / 白 / 粉 ｜ 刀片 / 圆点', defaultFile: '' },
    { key: 'back_swap_sw', groupId: 'back', group: '五、拓展小肩与背键', kind: '加配', priceKey: 'backSwapSw', title: '换微动两背实拍', caption: '换装微动两背（+¥30，黑/白/粉｜刀片/圆点）详情参考图', defaultFile: '' },
    { key: 'back_dse', groupId: 'back', group: '五、拓展小肩与背键', kind: '加配', priceKey: 'backSwapDse', title: '类 dse 磁吸背键实拍', caption: '换类 dse 磁吸（自备拨片，+¥60）详情参考图', defaultFile: '' },
    { key: 'back_xbox', groupId: 'back', group: '五、拓展小肩与背键', kind: '加配', priceKey: 'backSwapXbox', title: '类 xbox 磁吸背键实拍', caption: '换类 xbox 磁吸（+¥100）详情参考图', defaultFile: '' },
    { key: 'back_add_4055', groupId: 'back', group: '五、拓展小肩与背键', kind: '加配', priceKey: 'backAdd4055', title: '加 4055 两背（升级四背）实拍', caption: '增配 4055 两背（+¥50，升级四背）详情参考图', defaultFile: '' },
    { key: 'back_add_sw', groupId: 'back', group: '五、拓展小肩与背键', kind: '加配', priceKey: 'backAddSw', title: '加微动两背（升级四背）实拍', caption: '增配微动两背（+¥70，升级四背）详情参考图', defaultFile: '' },

    // 六、周边配件
    { key: 'acc_zilong_cable', groupId: 'accessories', group: '六、周边配件', kind: '配件', priceKey: 'accZilongCable', title: '紫龙线实拍', caption: '紫龙线（+¥25）详情参考图', defaultFile: '' },
    { key: 'acc_controller_bag', groupId: 'accessories', group: '六、周边配件', kind: '配件', priceKey: 'accControllerBag', title: '手柄包实拍', caption: '手柄包（+¥15）详情参考图', defaultFile: '' }
  ];

  const JH_CONFIG = {
    studioName: '海洋手柄工坊',
    subBrand: 'oceanic controller studio',
    basePackageName: '基础套餐（2+2）',
    basePackageDesc: '两小肩 + 两背键 · 整机全包标配',
    basePrice: PRICES.base,
    prices: PRICES,
    defaultPrices: DEFAULT_PRICES,
    priceMeta: PRICE_META,
    priceVersion: CURRENT_PRICE_VERSION,
    priceTables: PRICE_TABLES,
    orderStatuses: ORDER_STATUSES,
    progressSteps: PROGRESS_STEPS,
    skinColors40: SKIN_COLORS_40,
    skinColors60: SKIN_COLORS_60,
    skinColorsAll: SKIN_COLORS_ALL,
    accessoryMap: ACCESSORY_MAP,
    mediaSlots: MEDIA_SLOTS,

    defaultInventory: [
      { code: 'MBK', name: '氪闪2（主板+排线）', unit: '套', stock: 10 },
      { code: 'CASEOEM_BK', name: '类原装壳（黑）', unit: '套', stock: 10 },
      { code: 'CASEOEM_CL', name: '换色类原装壳', unit: '套', stock: 6 },
      { code: 'CASE_SKIN', name: '类肤壳（黑/白/红/蓝）', unit: '套', stock: 6 },
      { code: 'CASE_SKIN_60', name: '类肤壳（橙/青/紫/绿）', unit: '套', stock: 6 },
      { code: 'CASE_PURPLE', name: '动感紫透壳', unit: '套', stock: 4 },
      { code: 'STICK_JS13', name: 'TMR 摇杆 js13pro', unit: '只', stock: 12 },
      { code: 'STICK_RS13', name: 'TMR 摇杆 rs13max', unit: '只', stock: 10 },
      { code: 'STICK_DS13', name: 'TMR 摇杆 ds13max', unit: '只', stock: 10 },
      { code: 'STICK_DG_PURPLE', name: '动感定制紫 js13pro', unit: '对', stock: 4 },
      { code: 'CAP_OEM', name: '原装摇杆帽', unit: '套', stock: 15 },
      { code: 'CAP_DG', name: '可替换摇杆帽（动感1/2号 / 类dse帽）', unit: '套', stock: 8 },
      { code: 'KEY_SIL', name: '硅胶注塑按键', unit: '套', stock: 12 },
      { code: 'KEY_UV', name: '光固化防晃按键', unit: '套', stock: 8 },
      { code: 'FUNC_OEM', name: '原装功能键增高', unit: '套', stock: 12 },
      { code: 'SW_MENU', name: '菜单背包微动', unit: '套', stock: 10 },
      { code: 'SW_TOUCHPAD', name: '触摸板微动', unit: '套', stock: 10 },
      { code: 'IC_TOUCHPAD', name: '触摸板 IC', unit: '颗', stock: 10 },
      { code: 'SW90', name: '小微动（凯隆 90g）', unit: '颗', stock: 8 },
      { code: 'TOUCH70', name: '轻触开关（凯隆 70g/100g）', unit: '颗', stock: 20 },
      { code: 'SCUF_MINI', name: 'SCUF 扳机小微动', unit: '套', stock: 10 },
      { code: 'BIG_HARD', name: '大微动（重脆/轻脆 · 黑曼巴/青龙）', unit: '颗', stock: 12 },
      { code: 'BIG_SOFT', name: '大微动（重弹/轻弹 · 白刃/紫金Pro）', unit: '颗', stock: 12 },
      { code: 'MS_DSXZ', name: '动手小子微动两小肩', unit: '对', stock: 10 },
      { code: 'MS_FEIYI', name: '飞翼两小肩', unit: '对', stock: 6 },
      { code: 'BACK_4055', name: '4055 开关两背', unit: '对', stock: 10 },
      { code: 'BACK_SW', name: '微动两背', unit: '对', stock: 8 },
      { code: 'BACK_DSE', name: '类 dse 磁吸背键', unit: '对', stock: 5 },
      { code: 'BACK_XBOX', name: '类 xbox 磁吸背键', unit: '对', stock: 5 },
      { code: 'CABLE', name: '紫龙线', unit: '条', stock: 10 },
      { code: 'BAG', name: '手柄包', unit: '个', stock: 10 }
    ]
  };

  // 剔除：C0/C1 控制字符、零宽字符、Bidi 方向覆盖字符（防昵称伪装 / 显示错乱）、孤立代理项
  const RE_INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
  const RE_LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

  /** 清洗字符串：换行/制表 → 空格，剔除不可见字符，按「字符」（码点）截断，绝不切断 emoji */
  function cleanStr(val, maxLen = 120) {
    if (typeof val !== 'string') return '';
    const s = val
      .replace(RE_LONE_SURROGATE, '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(RE_INVISIBLE, '')
      .replace(/ {2,}/g, ' ')
      .trim();
    const chars = Array.from(s);
    return chars.length > maxLen ? chars.slice(0, maxLen).join('').trim() : s;
  }

  // 选配字段白名单（服务端据此严格校验：传了非法值直接拒绝，而不是悄悄改成标配）
  const STATE_ENUMS = {
    shellUpgrade: ['color_skin', 'purple_clear', 'custom_self'],
    shellType: ['换色类原装', '类肤壳'],
    shellSkinColor: SKIN_COLORS_ALL,
    stickModel: ['js13pro', 'rs13max', 'ds13max'],
    stickUpgrade: ['low_damp', 'cherry_pick', 'dg_purple'],
    stickSide: ['仅左', '仅右', '双边'],
    capModel: ['动感1号', '动感2号', '类dse帽'],
    btnColor: ['黑', '白', '粉'],
    btnUpgrade: ['uv_anti_wobble', 'custom_self'],
    btnUvColor: ['黑', '白'],
    face8Switch: ['小微动', '轻触开关'],
    shoulderSwitch: ['小微动', '轻触开关'],
    shoulderFeel: ['重脆', '轻脆', '重弹', '轻弹', '硬脆', '软弹'],
    triggerFeel: ['重脆', '轻脆', '重弹', '轻弹', '硬脆', '软弹'],
    miniShoulderColor: ['黑', '白', '白透', '粉透'],
    backColor: ['黑', '白', '粉'],
    backShape: ['刀片', '圆点'],
    backUpgrade: ['swap_sw', 'swap_dse', 'swap_xbox', 'add_4055', 'add_sw'], // add_* 仅兼容旧版页面，会被迁移到 backAdd
    backUpColor: ['黑', '白', '粉'],
    backUpShape: ['刀片', '圆点'],
    backAdd: ['add_4055', 'add_sw'],
    backAddColor: ['黑', '白', '粉'],
    backAddShape: ['刀片', '圆点']
  };
  const STATE_BOOLS = ['capUpgrade', 'shoulderUpgrade', 'triggerUpgrade', 'miniShoulderUpgrade'];
  const FUNC_KEYS = ['menu_sw', 'touchpad_sw', 'touchpad_ic'];
  const FIELD_LABELS = {
    shellUpgrade: '壳料升级', shellType: '壳料材质', shellSkinColor: '类肤壳颜色', shellColorNote: '壳料颜色备注',
    stickModel: '摇杆型号', stickUpgrade: '摇杆升级', stickSide: '摇杆数量',
    capUpgrade: '摇杆帽升级', capModel: '摇杆帽型号',
    btnColor: '按键颜色', btnUpgrade: '按键升级', btnUvColor: '光固化按键颜色',
    funcUpgrades: '功能键加配', face8Switch: '正八开关',
    shoulderSwitch: '肩键开关', shoulderUpgrade: '肩键升级', shoulderFeel: '肩键手感',
    triggerUpgrade: '扳机升级', triggerFeel: '扳机手感',
    miniShoulderColor: '小肩键颜色', miniShoulderUpgrade: '小肩键升级',
    backColor: '背键颜色', backShape: '背键形状',
    backUpgrade: '背键换装', backUpColor: '换装背键颜色', backUpShape: '换装背键形状',
    backAdd: '背键增配', backAddColor: '增配背键颜色', backAddShape: '增配背键形状',
    accessories: '周边配件'
  };

  /**
   * 严格类型 / 枚举校验：undefined / null / '' 视为「未选」；其余任何不在白名单内的值都判为非法。
   * 返回 { ok: true } 或 { ok: false, field, msg }
   */
  function validateStateTypes(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, field: 'state', msg: '选配数据格式错误' };
    }
    const bad = (field) => ({ ok: false, field, msg: `「${FIELD_LABELS[field] || field}」的选项无效，请刷新页面后重新选择` });
    for (const [k, vals] of Object.entries(STATE_ENUMS)) {
      const v = raw[k];
      if (v === undefined || v === null || v === '') continue;
      if (typeof v !== 'string' || !vals.includes(v)) return bad(k);
    }
    for (const k of STATE_BOOLS) {
      const v = raw[k];
      if (v !== undefined && v !== null && typeof v !== 'boolean') return bad(k);
    }
    const f = raw.funcUpgrades;
    if (f !== undefined && f !== null && (!Array.isArray(f) || f.length > 10 || !f.every((x) => FUNC_KEYS.includes(x)))) {
      return bad('funcUpgrades');
    }
    const acc = raw.accessories;
    if (acc !== undefined && acc !== null && (!Array.isArray(acc) || acc.length > 10 || !acc.every((x) => ACCESSORY_KEYS.includes(x)))) {
      return bad('accessories');
    }
    const n = raw.shellColorNote;
    if (n !== undefined && n !== null && typeof n !== 'string') return bad('shellColorNote');
    return { ok: true };
  }

  const BACK_SWAPS = ['swap_sw', 'swap_dse', 'swap_xbox'];
  const BACK_ADDS = ['add_4055', 'add_sw'];

  function normalizeState(raw) {
    const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const out = buildNormalized(s);
    // 兼容旧版（背键五选一）：backUpgrade 为 add_* 时迁移到独立的 backAdd 字段
    if (BACK_ADDS.includes(out.backUpgrade)) {
      if (!out.backAdd) {
        out.backAdd = out.backUpgrade;
        out.backAddColor = out.backAddColor || out.backUpColor;
        out.backAddShape = out.backAddShape || out.backUpShape;
      }
      out.backUpgrade = '';
      out.backUpColor = '';
      out.backUpShape = '';
    }
    return out;
  }

  function buildNormalized(s) {
    return {
      shellUpgrade: ['color_skin', 'purple_clear', 'custom_self'].includes(s.shellUpgrade) ? s.shellUpgrade : '',
      shellType: ['换色类原装', '类肤壳'].includes(s.shellType) ? s.shellType : '',
      shellSkinColor: SKIN_COLORS_ALL.includes(s.shellSkinColor) ? s.shellSkinColor : '',
      shellColorNote: cleanStr(s.shellColorNote, 30),
      stickModel: ['js13pro', 'rs13max', 'ds13max'].includes(s.stickModel) ? s.stickModel : '',
      stickUpgrade: ['low_damp', 'cherry_pick', 'dg_purple'].includes(s.stickUpgrade) ? s.stickUpgrade : '',
      stickSide: ['仅左', '仅右', '双边'].includes(s.stickSide) ? s.stickSide : '',
      capUpgrade: s.capUpgrade === true,
      capModel: ['动感1号', '动感2号', '类dse帽'].includes(s.capModel) ? s.capModel : '',
      btnColor: ['黑', '白', '粉'].includes(s.btnColor) ? s.btnColor : '',
      btnUpgrade: ['uv_anti_wobble', 'custom_self'].includes(s.btnUpgrade) ? s.btnUpgrade : '',
      btnUvColor: ['黑', '白'].includes(s.btnUvColor) ? s.btnUvColor : '',
      funcUpgrades: Array.isArray(s.funcUpgrades)
        ? [...new Set(s.funcUpgrades.filter((k) => FUNC_KEYS.includes(k)))]
        : [],
      face8Switch: ['小微动', '轻触开关'].includes(s.face8Switch) ? s.face8Switch : '',
      shoulderSwitch: ['小微动', '轻触开关'].includes(s.shoulderSwitch) ? s.shoulderSwitch : '',
      shoulderUpgrade: s.shoulderUpgrade === true,
      shoulderFeel: ['重脆', '轻脆', '重弹', '轻弹', '硬脆', '软弹'].includes(s.shoulderFeel) ? s.shoulderFeel : '',
      triggerUpgrade: s.triggerUpgrade === true,
      triggerFeel: ['重脆', '轻脆', '重弹', '轻弹', '硬脆', '软弹'].includes(s.triggerFeel) ? s.triggerFeel : '',
      miniShoulderColor: ['黑', '白', '白透', '粉透'].includes(s.miniShoulderColor) ? s.miniShoulderColor : '',
      miniShoulderUpgrade: s.miniShoulderUpgrade === true,
      backColor: ['黑', '白', '粉'].includes(s.backColor) ? s.backColor : '',
      backShape: ['刀片', '圆点'].includes(s.backShape) ? s.backShape : '',
      backUpgrade: [...BACK_SWAPS, ...BACK_ADDS].includes(s.backUpgrade) ? s.backUpgrade : '',
      backUpColor: ['黑', '白', '粉'].includes(s.backUpColor) ? s.backUpColor : '',
      backUpShape: ['刀片', '圆点'].includes(s.backUpShape) ? s.backUpShape : '',
      backAdd: BACK_ADDS.includes(s.backAdd) ? s.backAdd : '',
      backAddColor: ['黑', '白', '粉'].includes(s.backAddColor) ? s.backAddColor : '',
      backAddShape: ['刀片', '圆点'].includes(s.backAddShape) ? s.backAddShape : '',
      accessories: Array.isArray(s.accessories)
        ? [...new Set(s.accessories.filter((k) => ACCESSORY_KEYS.includes(k)))]
        : []
    };
  }

  /** 北京时间 MM-DD HH:mm */
  function formatTime(iso) {
    const d = new Date(iso);
    if (!iso || Number.isNaN(d.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
      }).format(d).replace(/\//g, '-');
    } catch {
      return d.toISOString().slice(5, 16).replace('T', ' ');
    }
  }

  function skinShellPrice(color, P = PRICES) {
    return SKIN_COLORS_60.includes(color) ? P.shellSkin60 : P.shellSkin40;
  }

  /**
   * 判定修改订单时是否「改了计价配置」：
   * - 仅改颜色（同价档内）、手填色号、TMR 标配型号、摇杆帽型、手感、开关、背键色/形、昵称/联系方式/备注 → false（沿用旧价）
   * - 增删/切换了加配或周边配件、类肤壳跨价档（经典四色 ↔ 撞色四色）、摇杆加配单边 ↔ 双边 → true（按新价重算）
   */
  function pricingSignature(rawState) {
    const s = normalizeState(rawState);
    const skinTier = (s.shellUpgrade === 'color_skin' && s.shellType === '类肤壳')
      ? (SKIN_COLORS_60.includes(s.shellSkinColor) ? '60' : '40')
      : '';
    const stickSideMult = (s.stickUpgrade === 'low_damp' || s.stickUpgrade === 'cherry_pick')
      ? (s.stickSide === '双边' ? 2 : 1)
      : 0;
    return JSON.stringify({
      shellUpgrade: s.shellUpgrade,
      shellType: s.shellUpgrade === 'color_skin' ? s.shellType : '',
      skinTier,
      stickUpgrade: s.stickUpgrade,
      stickSideMult,
      capUpgrade: s.capUpgrade,
      btnUpgrade: s.btnUpgrade,
      funcUpgrades: s.funcUpgrades.slice().sort(),
      shoulderUpgrade: s.shoulderUpgrade,
      triggerUpgrade: s.triggerUpgrade,
      miniShoulderUpgrade: s.miniShoulderUpgrade,
      backUpgrade: s.backUpgrade,
      backAdd: s.backAdd,
      accessories: s.accessories.slice().sort()
    });
  }

  function hasConfigChanged(oldState, newState) {
    return pricingSignature(oldState) !== pricingSignature(newState);
  }

  const JH_CALC = {
    normalizeState,
    validateStateTypes,
    cleanStr,
    skinShellPrice,
    sanitizePriceTable,
    hasConfigChanged,
    priceMeta: PRICE_META,
    priceMetaMap: PRICE_META_MAP,
    defaultPrices: DEFAULT_PRICES,
    PRICE_PREVIEW_STORAGE_KEY,

    setActivePrices(customPrices) {
      return applyRuntimePrices(customPrices);
    },

    /** 前端预览态：读取本地暂存的价格覆盖（接通后端后由服务端价目表取代） */
    loadPreviewPrices() {
      if (typeof localStorage === 'undefined') return null;
      try {
        const raw = JSON.parse(localStorage.getItem(PRICE_PREVIEW_STORAGE_KEY) || 'null');
        if (!raw || typeof raw !== 'object') return null;
        return sanitizePriceTable(raw.prices || raw, DEFAULT_PRICES);
      } catch {
        return null;
      }
    },

    savePreviewPrices(pricesObj) {
      const clean = applyRuntimePrices(pricesObj);
      if (typeof localStorage !== 'undefined') {
        try {
          localStorage.setItem(PRICE_PREVIEW_STORAGE_KEY, JSON.stringify({
            prices: clean,
            updatedAt: new Date().toISOString()
          }));
        } catch { /* ignore */ }
      }
      return clean;
    },

    clearPreviewPrices() {
      if (typeof localStorage !== 'undefined') {
        try { localStorage.removeItem(PRICE_PREVIEW_STORAGE_KEY); } catch { /* ignore */ }
      }
      return applyRuntimePrices(DEFAULT_PRICES);
    },

    /**
     * 计价与配置单拆解。
     * opts.prices 可传入指定价目表对象；opts.priceVersion 可指定历史版本（默认当前实时价目表）。
     */
    evaluate(rawState, opts = {}) {
      let priceVersion = CURRENT_PRICE_VERSION;
      let P = PRICES;
      if (opts.prices && typeof opts.prices === 'object') {
        P = sanitizePriceTable(opts.prices, PRICES);
        priceVersion = opts.priceVersion || 'custom';
      } else if (opts.priceVersion && PRICE_TABLES[opts.priceVersion]) {
        priceVersion = opts.priceVersion;
        P = PRICE_TABLES[priceVersion];
      }
      const state = normalizeState(rawState);
      const addons = [];
      const freeAddons = [];
      const selfItems = [];
      const errors = [];
      const lines = [];

      const fmtPriceHint = (p) => (p > 0 ? `+¥${p}` : '限时免费');
      const addonItem = (part, text, price) => ({ part, text, price, ...(price === 0 ? { isFreeAddon: true } : {}) });

      const addCost = (label, price, tag) => {
        if (price > 0) {
          addons.push({ label, price, tag: tag || `+¥${price}` });
        } else if (price === 0) {
          freeAddons.push({ label, price: 0, tag: '限时免费' });
        }
      };

      // 一、主板与壳料
      lines.push({ group: '一、主板与壳料', items: [] });
      lines[0].items.push({ part: '主板', text: '氪闪2（标配）', price: 0 });

      if (!state.shellUpgrade) {
        lines[0].items.push({ part: '壳料', text: '类原装 - 黑（标配）', price: 0 });
      } else if (state.shellUpgrade === 'color_skin') {
        if (!state.shellType) {
          errors.push({ field: 'shell', msg: '请选择壳料材质：换色类原装 或 类肤壳' });
          lines[0].items.push(addonItem('壳料', '换色类原装 / 类肤壳（未选）', P.shellOem));
          addCost('壳料：换色/类肤壳', P.shellOem);
        } else if (state.shellType === '类肤壳') {
          if (!state.shellSkinColor) {
            errors.push({ field: 'shell', msg: `请选择类肤壳颜色（黑/白/红/蓝 ${fmtPriceHint(P.shellSkin40)} 或 橙/青/紫/绿 ${fmtPriceHint(P.shellSkin60)}）` });
          }
          const shellPrice = skinShellPrice(state.shellSkinColor, P);
          const colorLabel = state.shellSkinColor ? ` - ${state.shellSkinColor}` : '（未选颜色）';
          lines[0].items.push(addonItem('壳料', `类肤壳${colorLabel}`, shellPrice));
          addCost(`壳料：类肤壳(${state.shellSkinColor || '未选'})`, shellPrice);
        } else {
          const colorText = state.shellColorNote ? `（${state.shellColorNote}）` : '';
          lines[0].items.push(addonItem('壳料', `换色类原装${colorText}`, P.shellOem));
          addCost('壳料：换色类原装', P.shellOem);
        }
      } else if (state.shellUpgrade === 'purple_clear') {
        lines[0].items.push(addonItem('壳料', '动感紫透壳', P.shellPurple));
        addCost('壳料：动感紫透壳', P.shellPurple);
      } else if (state.shellUpgrade === 'custom_self') {
        lines[0].items.push({ part: '壳料', text: '定制外壳（自购）', price: 0, isSelf: true });
        selfItems.push('定制外壳');
      }

      // 二、摇杆总成
      lines.push({ group: '二、摇杆总成', items: [] });
      if (state.stickUpgrade === 'dg_purple') {
        lines[1].items.push(addonItem('摇杆', '动感定制紫 js13pro（1对）', P.stickDgPurple));
        addCost('摇杆：动感定制紫 js13pro', P.stickDgPurple);
      } else {
        if (!state.stickModel) {
          errors.push({ field: 'stick', msg: '请选择 TMR 摇杆型号（js13pro / rs13max / ds13max）' });
        }
        let stickText = `TMR 摇杆 - ${state.stickModel || '未选'}`;
        let stickPrice = 0;
        let isStickUpgrade = false;
        if (state.stickUpgrade === 'low_damp') {
          if (!state.stickSide) {
            errors.push({ field: 'stick-upgrade', msg: '请选择减阻尼摇杆数量（仅左 / 仅右 / 双边）' });
          }
          const mult = state.stickSide === '双边' ? 2 : 1;
          stickPrice = P.lowDamp * mult;
          isStickUpgrade = true;
          stickText += ` + 减阻尼(-20%) [${state.stickSide || '未选边'}]`;
          addCost(`摇杆减阻尼(${state.stickSide || ''})`, stickPrice);
        } else if (state.stickUpgrade === 'cherry_pick') {
          if (!state.stickSide) {
            errors.push({ field: 'stick-upgrade', msg: '请选择特挑摇杆数量（仅左 / 仅右 / 双边）' });
          }
          const mult = state.stickSide === '双边' ? 2 : 1;
          stickPrice = P.cherryPick * mult;
          isStickUpgrade = true;
          stickText += ` + 特挑(2%以内) [${state.stickSide || '未选边'}]`;
          addCost(`特挑摇杆(${state.stickSide || ''})`, stickPrice);
        } else {
          stickText += '（标配）';
        }
        lines[1].items.push(isStickUpgrade ? addonItem('摇杆', stickText, stickPrice) : { part: '摇杆', text: stickText, price: stickPrice });
      }

      if (!state.capUpgrade) {
        lines[1].items.push({ part: '摇杆帽', text: '原装摇杆帽（标配）', price: 0 });
      } else {
        if (!state.capModel) {
          errors.push({ field: 'cap', msg: '请选择可替换摇杆帽型号（动感1号 / 动感2号 / 类dse帽）' });
        }
        lines[1].items.push(addonItem('摇杆帽', `可替换摇杆帽 - ${state.capModel || '未选'}`, P.cap));
        addCost(`摇杆帽：${state.capModel || '可替换帽'}`, P.cap);
      }

      // 三、正面按键
      lines.push({ group: '三、正面按键', items: [] });
      if (!state.btnUpgrade) {
        if (!state.btnColor) {
          errors.push({ field: 'btn', msg: '请选择硅胶注塑按键颜色（黑 / 白 / 粉）' });
        }
        lines[2].items.push({ part: '按键', text: `硅胶注塑 - ${state.btnColor || '未选'}（标配）`, price: 0 });
      } else if (state.btnUpgrade === 'uv_anti_wobble') {
        if (!state.btnUvColor) {
          errors.push({ field: 'btn-upgrade', msg: '请选择光固化防晃按键颜色（黑 / 白）' });
        }
        lines[2].items.push(addonItem('按键', `光固化防晃 - ${state.btnUvColor || '未选'}`, P.btnUv));
        addCost(`按键：光固化防晃(${state.btnUvColor || ''})`, P.btnUv);
      } else if (state.btnUpgrade === 'custom_self') {
        lines[2].items.push({ part: '按键', text: '定制按键（自购）', price: 0, isSelf: true });
        selfItems.push('定制按键');
      }

      // 功能键（允许多选叠加）
      const funcMap = {
        menu_sw: { name: '菜单背包微动', price: P.funcMenu },
        touchpad_sw: { name: '触摸板微动', price: P.funcTouchpadSw },
        touchpad_ic: { name: '触摸板 IC（触摸功能）', price: P.funcTouchpadIc }
      };
      const funcSelected = state.funcUpgrades;
      if (funcSelected.length === 0) {
        lines[2].items.push({ part: '功能键', text: '原装功能键增高（标配）', price: 0 });
      } else {
        const fNames = funcSelected.map((k) => funcMap[k].name);
        const fPrice = funcSelected.reduce((s, k) => s + funcMap[k].price, 0);
        lines[2].items.push(addonItem('功能键', `原装增高 + ${fNames.join(' + ')}`, fPrice));
        funcSelected.forEach((k) => addCost(`功能键：${funcMap[k].name}`, funcMap[k].price));
      }

      if (!state.face8Switch) {
        errors.push({ field: 'face8', msg: '请选择正八开关类型（小微动 / 轻触开关）' });
      }
      lines[2].items.push({ part: '正八', text: `${state.face8Switch || '未选'}（标配）`, price: 0 });

      // 四、肩键与扳机
      lines.push({ group: '四、肩键与扳机', items: [] });
      if (!state.shoulderUpgrade) {
        if (!state.shoulderSwitch) {
          errors.push({ field: 'shoulder', msg: '请选择肩键标配开关（小微动 / 轻触开关）' });
        }
        lines[3].items.push({ part: '肩键', text: `${state.shoulderSwitch || '未选'}（标配）`, price: 0 });
      } else {
        if (!state.shoulderFeel) {
          errors.push({ field: 'shoulder-upgrade', msg: '请选择肩键大微动手感（重脆 / 轻脆 / 重弹 / 轻弹）' });
        }
        lines[3].items.push(addonItem('肩键', `肩键大微动 - ${state.shoulderFeel || '未选'}`, P.shoulder));
        addCost(`肩键：肩键大微动(${state.shoulderFeel || ''})`, P.shoulder);
      }

      if (!state.triggerUpgrade) {
        lines[3].items.push({ part: '扳机', text: 'SCUF 扳机小微动（标配）', price: 0 });
      } else {
        if (!state.triggerFeel) {
          errors.push({ field: 'trigger-upgrade', msg: '请选择扳机大微动手感（重脆 / 轻脆 / 重弹 / 轻弹）' });
        }
        lines[3].items.push(addonItem('扳机', `扳机大微动 - ${state.triggerFeel || '未选'}`, P.trigger));
        addCost(`扳机：扳机大微动(${state.triggerFeel || ''})`, P.trigger);
      }

      // 五、拓展小肩与背键
      lines.push({ group: '五、拓展小肩与背键', items: [] });
      if (!state.miniShoulderUpgrade) {
        if (!state.miniShoulderColor) {
          errors.push({ field: 'mini-shoulder', msg: '请选择动手小子微动两小肩颜色（黑 / 白 / 白透 / 粉透）' });
        }
        lines[4].items.push({ part: '小肩键', text: `动手小子微动两小肩 - ${state.miniShoulderColor || '未选'}（标配）`, price: 0 });
      } else {
        lines[4].items.push(addonItem('小肩键', '换装：飞翼两小肩', P.miniFeiyi));
        addCost('小肩键：换飞翼两小肩', P.miniFeiyi);
      }

      // 背键：换装（三选一，替换标配 4055 两背）与 增配（二选一，升级四背）相互独立，可同时选择
      if (!state.backUpgrade && (!state.backColor || !state.backShape)) {
        errors.push({ field: 'back', msg: '请选择标配 4055 两背的颜色与形状（黑/白/粉｜刀片/圆点）' });
      }

      if (!state.backUpgrade) {
        lines[4].items.push({
          part: '背键',
          text: `4055 开关两背 - ${state.backColor || '未选'} / ${state.backShape || '未选'}（标配）`,
          price: 0
        });
      } else if (state.backUpgrade === 'swap_sw') {
        if (!state.backUpColor || !state.backUpShape) {
          errors.push({ field: 'back-upgrade', msg: '请选择换装微动两背的颜色与形状' });
        }
        lines[4].items.push(addonItem('背键', `换装：微动两背 - ${state.backUpColor || '未选'} / ${state.backUpShape || '未选'}`, P.backSwapSw));
        addCost('背键：换微动两背', P.backSwapSw);
      } else if (state.backUpgrade === 'swap_dse') {
        lines[4].items.push(addonItem('背键', '换装：类 dse 磁吸两背（自备拨片）', P.backSwapDse));
        addCost('背键：换类 dse 磁吸（自备拨片）', P.backSwapDse);
      } else if (state.backUpgrade === 'swap_xbox') {
        lines[4].items.push(addonItem('背键', '换装：类 xbox 磁吸两背', P.backSwapXbox));
        addCost('背键：换类 xbox 磁吸', P.backSwapXbox);
      }

      if (state.backAdd) {
        if (!state.backAddColor || !state.backAddShape) {
          errors.push({ field: 'back-add', msg: '请选择增配两背的颜色与形状' });
        }
        const addSpec = `${state.backAddColor || '未选'} / ${state.backAddShape || '未选'}`;
        if (state.backAdd === 'add_4055') {
          lines[4].items.push(addonItem('增配背键', `增配：加 4055 两背（升级四背）- ${addSpec}`, P.backAdd4055));
          addCost('背键：加 4055 两背（升级四背）', P.backAdd4055);
        } else if (state.backAdd === 'add_sw') {
          lines[4].items.push(addonItem('增配背键', `增配：加微动两背（升级四背）- ${addSpec}`, P.backAddSw));
          addCost('背键：加微动两背（升级四背）', P.backAddSw);
        }
      }

      // 六、周边配件（可多选叠加，未选时不占配置单篇幅）
      if (state.accessories.length > 0) {
        const accItems = state.accessories.map((k) => {
          const def = ACCESSORY_MAP[k];
          const price = P[def.priceKey];
          addCost(`配件：${def.name}`, price);
          return addonItem('配件', def.name, price);
        });
        lines.push({ group: '六、周边配件', items: accItems });
      }

      const addonTotal = addons.reduce((sum, a) => sum + a.price, 0);
      const totalPrice = P.base + addonTotal;
      const selectedCount = addons.length + freeAddons.length + selfItems.length;

      return {
        state,
        priceVersion,
        prices: { ...P },
        basePrice: P.base,
        addonTotal,
        totalPrice,
        addons,
        freeAddons,
        selfItems,
        selectedCount,
        lines,
        errors,
        valid: errors.length === 0
      };
    },

    buildBom(rawState) {
      const state = normalizeState(rawState);
      const map = new Map();
      const push = (code, qty, note) => {
        if (!code || qty <= 0) return;
        const cleanNote = cleanStr(note, 60);
        if (map.has(code)) {
          const cur = map.get(code);
          cur.qty += qty;
          if (cleanNote && !cur.notes.includes(cleanNote)) cur.notes.push(cleanNote);
        } else {
          map.set(code, { code, qty, notes: cleanNote ? [cleanNote] : [] });
        }
      };

      push('MBK', 1, '主板');

      if (!state.shellUpgrade) push('CASEOEM_BK', 1, '壳料');
      else if (state.shellUpgrade === 'color_skin') {
        if (state.shellType === '类肤壳') {
          const is60 = SKIN_COLORS_60.includes(state.shellSkinColor);
          push(is60 ? 'CASE_SKIN_60' : 'CASE_SKIN', 1, state.shellSkinColor || state.shellColorNote || '类肤壳');
        } else {
          push('CASEOEM_CL', 1, state.shellColorNote || '换色类原装');
        }
      } else if (state.shellUpgrade === 'purple_clear') {
        push('CASE_PURPLE', 1, '壳料');
      }

      if (state.stickUpgrade === 'dg_purple') {
        push('STICK_DG_PURPLE', 1, '摇杆');
      } else {
        const sMap = { js13pro: 'STICK_JS13', rs13max: 'STICK_RS13', ds13max: 'STICK_DS13' };
        const sideLbl = state.stickSide || '未选边';
        const note = state.stickUpgrade === 'low_damp'
          ? `减阻尼(${sideLbl})`
          : state.stickUpgrade === 'cherry_pick'
            ? `特挑2%(${sideLbl})`
            : '标配';
        push(sMap[state.stickModel] || 'STICK_JS13', 2, note);
      }

      if (state.capUpgrade) {
        push('CAP_DG', 1, state.capModel || '可替换帽');
      } else {
        push('CAP_OEM', 1, '原装');
      }

      if (!state.btnUpgrade) push('KEY_SIL', 1, state.btnColor || '标配');
      else if (state.btnUpgrade === 'uv_anti_wobble') push('KEY_UV', 1, state.btnUvColor || '光固化');

      push('FUNC_OEM', 1, '标配增高');
      state.funcUpgrades.forEach((k) => {
        if (k === 'menu_sw') push('SW_MENU', 1, '功能键加配');
        if (k === 'touchpad_sw') push('SW_TOUCHPAD', 1, '功能键加配');
        if (k === 'touchpad_ic') push('IC_TOUCHPAD', 1, '功能键加配');
      });

      push(state.face8Switch === '轻触开关' ? 'TOUCH70' : 'SW90', 8, '正八');

      const isSoftFeel = (f) => ['重弹', '轻弹', '软弹'].includes(f);
      if (!state.shoulderUpgrade) {
        push(state.shoulderSwitch === '轻触开关' ? 'TOUCH70' : 'SW90', 2, '肩键');
      } else {
        push(isSoftFeel(state.shoulderFeel) ? 'BIG_SOFT' : 'BIG_HARD', 2, `肩键大微动(${state.shoulderFeel || '默认'})`);
      }

      if (!state.triggerUpgrade) {
        push('SCUF_MINI', 1, '扳机标配');
      } else {
        push(isSoftFeel(state.triggerFeel) ? 'BIG_SOFT' : 'BIG_HARD', 2, `扳机大微动(${state.triggerFeel || '默认'})`);
      }

      push(state.miniShoulderUpgrade ? 'MS_FEIYI' : 'MS_DSXZ', 1, state.miniShoulderUpgrade ? '飞翼' : (state.miniShoulderColor || '标配'));

      const baseBackLbl = `${state.backColor || '黑'}/${state.backShape || '刀片'}`;
      const upBackLbl = `${state.backUpColor || '黑'}/${state.backUpShape || '刀片'}`;
      const addBackLbl = `${state.backAddColor || '黑'}/${state.backAddShape || '刀片'}`;
      // 主两背：保留标配 4055 或换装其一
      if (!state.backUpgrade) push('BACK_4055', 1, `主两背(${baseBackLbl})`);
      else if (state.backUpgrade === 'swap_sw') push('BACK_SW', 1, `换装两背(${upBackLbl})`);
      else if (state.backUpgrade === 'swap_dse') push('BACK_DSE', 1, '类dse磁吸');
      else if (state.backUpgrade === 'swap_xbox') push('BACK_XBOX', 1, '类xbox磁吸');
      // 增配两背（升级四背）
      if (state.backAdd === 'add_4055') push('BACK_4055', 1, `增两背(${addBackLbl})`);
      else if (state.backAdd === 'add_sw') push('BACK_SW', 1, `增两背(${addBackLbl})`);

      // 周边配件
      state.accessories.forEach((k) => {
        const def = ACCESSORY_MAP[k];
        if (def) push(def.bomCode, 1, '周边配件');
      });

      return Array.from(map.values());
    },

    /** 由计价结果生成可持久化的报价快照（下单 / 修改时保存，之后改价不影响该单） */
    quoteFromEvaluation(ev) {
      return {
        priceVersion: ev.priceVersion,
        prices: ev.prices ? { ...ev.prices } : undefined,
        basePrice: ev.basePrice,
        addonTotal: ev.addonTotal,
        totalPrice: ev.totalPrice,
        lines: ev.lines.map((g) => ({
          group: g.group,
          items: g.items.map((it) => ({
            part: it.part,
            text: it.text,
            price: it.price,
            ...(it.isSelf ? { isSelf: true } : {}),
            ...(it.isFreeAddon ? { isFreeAddon: true } : {})
          }))
        }))
      };
    },

    /**
     * 为没有快照的历史订单还原报价：依次尝试各版本价目表（新 → 旧），总价对得上即采用该版本；
     * 都对不上时只保留分项文字（不显示分项价格），总价以订单记录为准。
     */
    reconstructQuote(rawState, stored) {
      for (const v of PRICE_VERSIONS) {
        const ev = this.evaluate(rawState, { priceVersion: v });
        if (ev.totalPrice === Number(stored.totalPrice)) return this.quoteFromEvaluation(ev);
      }
      const ev = this.evaluate(rawState);
      const q = this.quoteFromEvaluation(ev);
      q.priceVersion = 'legacy';
      q.legacy = true;
      q.basePrice = Number(stored.basePrice) || ev.basePrice;
      q.addonTotal = Number(stored.addonTotal) || 0;
      q.totalPrice = Number(stored.totalPrice) || ev.totalPrice;
      q.lines.forEach((g) => g.items.forEach((it) => { it.price = null; }));
      return q;
    },

    /** 取订单的报价（优先快照；没有快照时按当前价目表现算） */
    quoteOf(order) {
      const q = order && order.quote;
      if (q && Array.isArray(q.lines) && Number.isFinite(Number(q.totalPrice))) return q;
      return this.quoteFromEvaluation(this.evaluate(order && order.state));
    },

    calcFinalPrice(baseAndAddonTotal, rawAdminAdjust) {
      const adj = Number(rawAdminAdjust);
      const validAdj = Number.isFinite(adj) ? Math.round(adj * 100) / 100 : 0;
      return Math.max(0, Math.round((baseAndAddonTotal + validAdj) * 100) / 100);
    },

    formatCustomerText(order, opts = {}) {
      const safeOrder = order && typeof order === 'object' ? order : {};
      const ev = this.quoteOf(safeOrder);
      const version = Number(safeOrder.version) || 1;
      const versionTag = version > 1
        ? `（第 ${version} 版 · ${formatTime(safeOrder.customerUpdatedAt || safeOrder.updatedAt)} 修改）`
        : '';
      const svcLabel = cleanStr(safeOrder.serviceName, 40);
      const out = [
        `【${JH_CONFIG.studioName} · ${svcLabel ? `${svcLabel}配置单` : '定制配置单'}】`,
        `配置码：${safeOrder.code || '未生成'}${versionTag}`
      ];
      if (safeOrder.status === '已取消') out.push('⚠ 该订单已取消');
      if (safeOrder.status === '已收货') out.push('✅ 该订单已收货完成');
      out.push(`客户昵称：${cleanStr(safeOrder.customerName, 40) || '未填写'}`);
      const contact = cleanStr(safeOrder.contact, 60);
      if (contact) out.push(`联系方式：${contact}`);
      if (opts.includePin && safeOrder.pin) out.push(`查询码：${safeOrder.pin}（凭配置码 + 查询码可在「我的订单」查看 / 修改）`);
      out.push(`--------------------`);
      ev.lines.forEach((grp) => {
        out.push(grp.group);
        grp.items.forEach((it) => {
          const priceStr = it.isSelf || it.price == null
            ? ''
            : it.isFreeAddon
              ? '（限时免费）'
              : it.price > 0 ? `（+¥${it.price}）` : '';
          out.push(`· ${it.part}：${it.text}${priceStr}`);
        });
        out.push('');
      });
      const remark = cleanStr(safeOrder.remark, 200);
      if (remark) {
        out.push(`特殊备注：${remark}`);
        out.push('');
      }
      out.push(`--------------------`);
      if (ev.legacy) out.push('（历史订单：分项价格以下单时为准）');
      out.push(`${ev.basePackageName || '基础套餐（2+2）'}：¥${ev.basePrice}`);
      out.push(`加配差价小计：+¥${ev.addonTotal}`);
      const adj = Number(safeOrder.adminAdjust);
      if (Number.isFinite(adj) && adj !== 0) {
        const cleanAdj = Math.round(adj * 100) / 100;
        const adjNote = cleanStr(safeOrder.adminAdjustNote, 60);
        out.push(`工坊调价：${cleanAdj > 0 ? '+' : '-'}¥${Math.abs(cleanAdj)}${adjNote ? `（${adjNote}）` : ''}`);
        out.push(`最终确认总价：¥${this.calcFinalPrice(ev.totalPrice, cleanAdj)}`);
      } else {
        out.push(`整机预估总价：¥${ev.totalPrice}`);
      }
      out.push(`注：标注「自购」项支持自备配件寄装；如有减配或特殊定制以工坊最终确认单为准。`);
      return out.join('\n');
    },

    /** 客户是否可以修改 / 取消：仅「待确认」且未扣库存 */
    isCustomerEditable(order) {
      return Boolean(order) && order.status === '待确认' && !order.stockDeducted;
    },

    /**
     * 对比两份配置的差异（按配置单的「部位」逐项比较），用于客户保存前确认与后台核对。
     * 返回 [{ group, part, before, after, priceBefore, priceAfter }]
     */
    diffStates(oldState, newState, opts = {}) {
      const collect = (st, evalOpts) => {
        const map = new Map();
        this.evaluate(st, evalOpts).lines.forEach((grp) => {
          grp.items.forEach((it) => {
            const key = it.part;
            const cur = map.get(key);
            const label = it.isSelf ? `${it.text}` : it.text;
            if (cur) {
              cur.text += ` + ${label}`;
              cur.price += Number(it.price) || 0;
            } else {
              map.set(key, { group: grp.group, part: it.part, text: label, price: Number(it.price) || 0 });
            }
          });
        });
        return map;
      };
      const a = collect(oldState, opts.oldEvalOpts || {});
      const b = collect(newState, opts.newEvalOpts || {});
      const keys = [...new Set([...a.keys(), ...b.keys()])];
      const out = [];
      keys.forEach((k) => {
        const x = a.get(k);
        const y = b.get(k);
        if (x && y && x.text === y.text) return;
        out.push({
          group: (y || x).group,
          part: k,
          before: x ? x.text : '（无）',
          after: y ? y.text : '（无）',
          priceBefore: x ? x.price : 0,
          priceAfter: y ? y.price : 0
        });
      });
      return out;
    },

    formatTime,

    /**
     * 幂等摘要：对 customerName + remark + normalizedState 计算稳定签名（cyrb53，同步、无需安全上下文）
     */
    fingerprint(customerName, remark, rawState, contact = '', extra = null) {
      const payload = {
        n: cleanStr(customerName, 40),
        c: cleanStr(contact, 60),
        r: cleanStr(remark, 200),
        s: normalizeState(rawState)
      };
      if (extra !== null && extra !== undefined) payload.x = extra;
      const str = JSON.stringify(payload);
      let h1 = 0xdeadbeef ^ str.length;
      let h2 = 0x41c6ce57 ^ str.length;
      for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
      }
      h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
      h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
      return `fp_${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
    }
  };

  /**
   * 云端 API 客户端：统一使用相对路径 ./api/...
   * 本地 http://127.0.0.1:8090/ → /api/...；线上 https://119.91.63.248/order/ → /order/api/...
   */
  class ApiError extends Error {
    constructor(message, status, data) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.data = data || {};
      this.code = (data && data.code) || '';
    }
  }

  async function request(method, path, body) {
    const opts = {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json; charset=utf-8';
      opts.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(`./api/${path}`, opts);
    } catch {
      throw new ApiError('网络连接失败，请检查网络后重试', 0, { code: 'NETWORK_ERROR' });
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok || !data || data.ok === false) {
      const msg = (data && data.error) || `服务器开小差了（HTTP ${res.status}），请稍后再试`;
      throw new ApiError(msg, res.status, data);
    }
    return data;
  }

  const JH_API = {
    ApiError,
    request,

    health() {
      return request('GET', 'health');
    },

    /** 公共：获取当前生效的云端价目表 → { ok, revision, updatedAt, prices } */
    getPrices() {
      return request('GET', 'prices');
    },

    /** 公共：获取所有已上架 L1~L4 动态目录结构 */
    getCatalog() {
      return request('GET', 'catalog');
    },

    /** 公共：获取数据库中已配置的详情图片与视频元数据列表 → { ok, media } */
    listMedia(params = {}) {
      const qs = new URLSearchParams();
      if (params && params.serviceType) qs.set('serviceType', params.serviceType);
      const s = qs.toString();
      return request('GET', `media${s ? `?${s}` : ''}`);
    },

    /** C 端：提交选配生成配置单 → { ok, reused, order, access: { token, pin } } */
    createOrder({ customerName, contact, remark, state, priceRevision, serviceType, v2State, quoteSnapshot, bomSnapshot }) {
      return request('POST', 'orders', {
        customerName: typeof customerName === 'string' ? customerName : '',
        contact: typeof contact === 'string' ? contact : '',
        remark: typeof remark === 'string' ? remark : '',
        ...(serviceType ? { serviceType: String(serviceType) } : {}),
        state: normalizeState(state),
        ...(v2State ? { v2State } : {}),
        ...(quoteSnapshot ? { quoteSnapshot } : {}),
        ...(bomSnapshot ? { bomSnapshot } : {}),
        ...(priceRevision ? { priceRevision: String(priceRevision) } : {}),
        clientFingerprint: JH_CALC.fingerprint(
          customerName,
          remark,
          state,
          contact,
          v2State ? { serviceType: String(serviceType || v2State.serviceType || 'ps4_mod'), v2State } : null
        )
      });
    },

    /** C 端：凭本机保存的访问凭证批量拉取「我的订单」 → { ok, items: [{ token, ok, order?, pin?, code? }] }（凭证即授权，可返回查询码） */
    fetchMyOrders(tokens) {
      return request('POST', 'orders/mine', { tokens: Array.isArray(tokens) ? tokens.slice(0, 30) : [] });
    },

    /** C 端：凭「配置码 + 查询码」找回订单 → { ok, order, access: { token, pin } } */
    lookupOrder(code, pin) {
      return request('POST', 'orders/lookup', { code: String(code || '').trim().toUpperCase(), pin: String(pin || '').trim() });
    },

    /** C 端：修改未锁单的订单（单号不变，版本号 +1） → { ok, order, reusedOldPricing } ；已锁单 409 ORDER_LOCKED，版本冲突 409 VERSION_CONFLICT，改配置遇涨降价 409 PRICE_CHANGED */
    updateMyOrder(id, { token, expectVersion, customerName, contact, remark, state, v2State, priceRevision }) {
      return request('PUT', `orders/${encodeURIComponent(id)}`, {
        token,
        expectVersion,
        customerName: typeof customerName === 'string' ? customerName : '',
        contact: typeof contact === 'string' ? contact : '',
        remark: typeof remark === 'string' ? remark : '',
        ...(priceRevision ? { priceRevision: String(priceRevision) } : {}),
        ...(v2State ? { v2State } : {}),
        state: normalizeState(state)
      });
    },

    /** C 端：取消未锁单的订单 → { ok, order } */
    cancelMyOrder(id, { token, expectVersion }) {
      return request('POST', `orders/${encodeURIComponent(id)}/cancel`, { token, expectVersion });
    },

    // ---------- 管理员鉴权 ----------
    adminMe() {
      return request('GET', 'admin/me');
    },
    adminLogin(password) {
      return request('POST', 'admin/login', { password: String(password || '') });
    },
    adminLogout() {
      return request('POST', 'admin/logout', {});
    },
    changePassword(oldPassword, newPassword) {
      return request('POST', 'admin/password', { oldPassword: String(oldPassword || ''), newPassword: String(newPassword || '') });
    },

    // ---------- 订单 ----------
    listOrders({ q = '', status = '', serviceType = '' } = {}) {
      const qs = new URLSearchParams();
      if (q) qs.set('q', q);
      if (status) qs.set('status', status);
      if (serviceType) qs.set('serviceType', serviceType);
      const s = qs.toString();
      return request('GET', `admin/orders${s ? `?${s}` : ''}`);
    },
    /** 后台：订单变更戳（轻量轮询用，变化了再拉完整列表） → { ok, stamp } */
    ordersStamp() {
      return request('GET', 'admin/orders/stamp');
    },
    updateOrder(id, patch) {
      return request('PATCH', `admin/orders/${encodeURIComponent(id)}`, patch || {});
    },
    toggleStock(id, patch) {
      return request('POST', `admin/orders/${encodeURIComponent(id)}/toggle-stock`, patch || {});
    },
    deleteOrder(id) {
      return request('DELETE', `admin/orders/${encodeURIComponent(id)}`);
    },
    /** 后台：标记「客户已修改 / 已取消」为已核对 */
    ackOrder(id) {
      return request('POST', `admin/orders/${encodeURIComponent(id)}/ack`, {});
    },
    /** 后台：订单修改历史（每一版快照） → { ok, revisions: [{ version, at, by, action, customerName, contact, remark, state, totalPrice }] } */
    getRevisions(id) {
      return request('GET', `admin/orders/${encodeURIComponent(id)}/revisions`);
    },
    /** 后台：为客户重新生成查询码（旧码立即失效） → { ok, order } */
    resetPin(id) {
      return request('POST', `admin/orders/${encodeURIComponent(id)}/reset-pin`, {});
    },

    // ---------- 库存 ----------
    getInventory() {
      return request('GET', 'admin/inventory');
    },
    createInventoryItem(payload) {
      return request('POST', 'admin/inventory', payload || {});
    },
    updateInventory(code, stock) {
      return request('PATCH', `admin/inventory/${encodeURIComponent(code)}`, { stock });
    },
    resetInventory() {
      return request('POST', 'admin/inventory/reset', {});
    },

    // ---------- 实时价目表管理 ----------
    adminGetPrices() {
      return request('GET', 'admin/prices');
    },
    adminUpdatePrices(prices) {
      return request('PUT', 'admin/prices', { prices });
    },
    adminResetPrices() {
      return request('POST', 'admin/prices/reset', {});
    },

    // ---------- L1~L4 动态目录管理 ----------
    adminGetCatalog() {
      return request('GET', 'admin/catalog');
    },
    adminSaveServiceCatalog(serviceId, payload) {
      return request('PUT', `admin/catalog/${encodeURIComponent(serviceId)}`, payload || {});
    },
    adminCreateService(payload) {
      return request('POST', 'admin/catalog/services', payload || {});
    },
    adminPatchService(serviceId, patch) {
      return request('PATCH', `admin/catalog/services/${encodeURIComponent(serviceId)}`, patch || {});
    },
    adminCreateSection(serviceId, payload) {
      return request('POST', `admin/catalog/${encodeURIComponent(serviceId)}/sections`, payload || {});
    },
    adminPatchSection(serviceId, secId, patch) {
      return request('PATCH', `admin/catalog/${encodeURIComponent(serviceId)}/sections/${encodeURIComponent(secId)}`, patch || {});
    },
    adminCreatePart(serviceId, secId, payload) {
      return request('POST', `admin/catalog/${encodeURIComponent(serviceId)}/sections/${encodeURIComponent(secId)}/parts`, payload || {});
    },
    adminPatchPart(serviceId, partId, patch) {
      return request('PATCH', `admin/catalog/${encodeURIComponent(serviceId)}/parts/${encodeURIComponent(partId)}`, patch || {});
    },
    adminCreateItem(serviceId, partId, payload) {
      return request('POST', `admin/catalog/${encodeURIComponent(serviceId)}/parts/${encodeURIComponent(partId)}/items`, payload || {});
    },
    adminPatchItem(serviceId, itemId, patch) {
      return request('PATCH', `admin/catalog/${encodeURIComponent(serviceId)}/items/${encodeURIComponent(itemId)}`, patch || {});
    },
    adminCreateOptionGroup(serviceId, itemId, payload) {
      return request('POST', `admin/catalog/${encodeURIComponent(serviceId)}/items/${encodeURIComponent(itemId)}/option-groups`, payload || {});
    },
    adminPatchOptionGroup(serviceId, groupId, patch) {
      return request('PATCH', `admin/catalog/${encodeURIComponent(serviceId)}/option-groups/${encodeURIComponent(groupId)}`, patch || {});
    },

    // ---------- 数据库详情图与视频管理 ----------
    uploadMedia(key, { title, caption, mimeType, dataBase64, serviceType }) {
      return request('PUT', `admin/media/${encodeURIComponent(key)}`, { title, caption, mimeType, dataBase64, ...(serviceType ? { serviceType } : {}) });
    },
    deleteMedia(key) {
      return request('DELETE', `admin/media/${encodeURIComponent(key)}`);
    },
    saveMediaVideo(key, { videoUrl, serviceType, title }) {
      return request('PUT', `admin/media/${encodeURIComponent(key)}/video`, { videoUrl: String(videoUrl || ''), ...(serviceType ? { serviceType } : {}), ...(title ? { title } : {}) });
    }
  };

  JH_CALC.prices = PRICES;
  JH_CALC.priceVersion = CURRENT_PRICE_VERSION;

  return { JH_CONFIG, JH_CALC, JH_API, ORDER_STATUSES, PROGRESS_STEPS, PRICE_TABLES, PRICE_META, CURRENT_PRICE_VERSION };
});
