/**
 * 海洋手柄工坊 · v2.1 四级动态目录引擎（L1 → L2 → L3 → L4）、L4 自选互斥序号（1~5，可扩）与前后端同构核心
 *
 * 100% 配置驱动：
 *   - L1 服务类型（PS4版型手柄改装 / PS5版型手柄改装 / 寄改手柄 / 售后维修，支持后台动态增删改名上下架）
 *   - L2 二级大类模块（支持双态预览：上方预览框 + 下拉差价条）
 *   - L3 三级部件（显式建模 标配区 exists/required + 加配区）
 *   - L4 具体方案项 + 下属选项分组（每一项均由商家自选互斥序号 mutexGroup，默认预设 1~5，可按需扩展）
 *   - 统一铁律（同号互斥、异号可同选）：同一父级下相同 mutexGroup 互斥单选，不同 mutexGroup 可同时叠加
 *   - 前后台隔离：数字序号仅在后台展示，公共目录通过 buildPublicCatalog 脱敏为匿名组键（mutexToken），C 端绝不暴露数字
 *   - 兼容层：与既有 28 字段 PS4 历史订单、报价快照及 server.js 无损互通
 */
(function (root, factory) {
  const lib = factory(root);
  if (typeof module === 'object' && module.exports) {
    module.exports = lib;
  }
  if (root && typeof root === 'object' && typeof root.document !== 'undefined') {
    root.JH_V2 = lib;
  }
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  const MAX_ACTIVE_ORDERS = 3;
  const ACTIVE_ORDER_STATUSES = ['待确认', '已锁单备料', '装机中', '已发货'];
  const RELEASED_ORDER_STATUSES = ['已收货', '已取消'];
  const DEFAULT_MUTEX_PRESETS = [1, 2, 3, 4, 5];
  const MAX_MUTEX_GROUP = 99;

  const STORAGE_KEYS = {
    CATALOG: 'jh_v2_catalog_preview_v1',
    MUTEX_OVERLAY: 'jh_v2_mutex_overlay_v1',
    VIDEOS: 'jh_v2_media_videos_v1',
    CUSTOM_INV: 'jh_v2_custom_inventory_v1',
    PREVIEW_ORDERS: 'jh_v2_preview_orders_v1',
    SYNC_PING: 'jh_v2_sync_ping_v1'
  };

  function normalizeMutexGroup(val, fallback = 1) {
    const n = Math.round(Number(val));
    if (Number.isFinite(n) && n >= 1 && n <= MAX_MUTEX_GROUP) return n;
    const fb = Math.round(Number(fallback));
    return Number.isFinite(fb) && fb >= 1 && fb <= MAX_MUTEX_GROUP ? fb : 1;
  }

  function isReplaceRelation(rel) {
    return rel === 'replace';
  }

  function isAppendRelation(rel) {
    return rel === 'append' || rel === 'stack';
  }

  /** 返回用于同级互斥判定的内部键（优先使用公共目录脱敏后的匿名 mutexToken，严禁渲染为可见文本） */
  function getEffectiveMutexKey(node, fallback = 1) {
    if (node && typeof node.mutexToken === 'string' && node.mutexToken) {
      return node.mutexToken;
    }
    if (node && Number.isInteger(node.mutexGroup) && node.mutexGroup >= 1) {
      return `mg_${node.mutexGroup}`;
    }
    return typeof fallback === 'string' && fallback ? fallback : `mg_${normalizeMutexGroup(fallback, 1)}`;
  }

  function indexToAlphaToken(idx) {
    let n = Math.max(0, Math.floor(Number(idx) || 0));
    let out = '';
    do {
      out = String.fromCharCode(97 + (n % 26)) + out;
      n = Math.floor(n / 26) - 1;
    } while (n >= 0);
    return `mx_${out}`;
  }

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function cleanStr(val, maxLen = 120) {
    if (root && root.JH_CALC && typeof root.JH_CALC.cleanStr === 'function') {
      return root.JH_CALC.cleanStr(val, maxLen);
    }
    if (typeof val !== 'string') return '';
    const s = val.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
    const chars = Array.from(s);
    return chars.length > maxLen ? chars.slice(0, maxLen).join('').trim() : s;
  }

  function genId(prefix) {
    const rand = Math.random().toString(36).slice(2, 8);
    const ts = Date.now().toString(36).slice(-4);
    return `${prefix}_${ts}${rand}`;
  }

  function isActiveOrderStatus(status) {
    return !RELEASED_ORDER_STATUSES.includes(status);
  }

  /** 校验 http(s):// 协议，杜绝 javascript: 等 XSS 链接 */
  function isValidHttpUrl(raw) {
    if (typeof raw !== 'string') return false;
    const s = raw.trim();
    if (!/^https?:\/\/[^\s"'<>]+$/i.test(s)) return false;
    try {
      const u = new URL(s);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      return false;
    }
  }

  /** 从用户粘贴的 B 站分享文案或纯链接中自动提取合法 http(s) URL */
  function extractVideoUrl(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    const match = trimmed.match(/https?:\/\/[^\s\u4e00-\u9fa5"'<>，。！？、）】》]+/i);
    if (!match) return '';
    const candidate = match[0].replace(/[.,;:!?)\]}]+$/, '');
    return isValidHttpUrl(candidate) ? candidate : '';
  }

  // ============================================================================
  // 默认 L1~L4 完整目录种子（PS4 已上线完整配置 + PS5 / 寄改 / 维修 独立预留）
  // ============================================================================
  function buildDefaultPs4Sections() {
    return [
      {
        id: 'sec_shell',
        domId: 'sec-shell',
        catKey: 'shell',
        numLabel: '一',
        title: '一、主板与壳料',
        shortTitle: '壳料',
        navTitle: '主板壳料',
        hint: '核心主板 + 外壳选装 · 支持实拍图与视频预览',
        icon: 'shell',
        enabled: true,
        parts: [
          {
            id: 'part_board',
            domId: 'row-board',
            name: '主板',
            enabled: true,
            standard: {
              exists: true,
              item: {
                id: 'std_board',
                name: '氪闪2',
                subHint: '',
                mediaKey: 'std_board_keshan2',
                bomCode: 'MBK',
                bomQty: 1,
                bomNote: '主板',
                enabled: true,
                optionGroups: []
              }
            },
            hasAddons: false,
            noAddonNote: '基础套餐默认采用氪闪2 主板（整机全包）',
            addonGroups: []
          },
          {
            id: 'part_shell',
            domId: 'row-shell',
            name: '壳料',
            enabled: true,
            standard: {
              exists: true,
              item: {
                id: 'std_shell',
                name: '类原装（黑）',
                subHint: '',
                mediaKey: 'std_shell_black',
                bomCode: 'CASEOEM_BK',
                bomQty: 1,
                bomNote: '壳料',
                enabled: true,
                optionGroups: []
              }
            },
            hasAddons: true,
            addonGroups: [
              {
                id: 'grp_shell_addon',
                title: '壳料加配 / 自购',
                mode: 'single',
                relation: 'replace',
                ruleText: '框内单选',
                enabled: true,
                items: [
                  {
                    id: 'item_shell_oem',
                    name: '换色类原装',
                    mutexGroup: 1,
                    subHint: '',
                    tag: '',
                    tagStyle: '',
                    priceKey: 'shellOem',
                    defaultPrice: 20,
                    unit: '套',
                    desc: '替换标配黑色类原装壳',
                    isSelf: false,
                    hasNote: true,
                    noteLabel: '期望颜色备注（选填）',
                    notePlaceholder: '参考实拍图填写颜色，如：白色 / 透明红 / 冰川蓝…',
                    inlineThumbTitle: '类原装壳 · 全色系实拍图',
                    inlineThumbSub: '点击查看大图，在下方填写您看中的颜色',
                    mediaKey: 'shell_oem',
                    bomCode: 'CASEOEM_CL',
                    bomQty: 1,
                    legacy: { shellUpgrade: 'color_skin', shellType: '换色类原装', noteField: 'shellColorNote' },
                    enabled: true,
                    optionGroups: []
                  },
                  {
                    id: 'item_shell_skin',
                    name: '类肤壳',
                    mutexGroup: 1,
                    subHint: '8色单选',
                    tag: '',
                    tagStyle: '',
                    pricingMode: 'by_option_tier',
                    priceKey: '',
                    defaultPrice: 40,
                    unit: '套',
                    desc: '经典四色 / 撞色四色 8 选 1',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: '', // 场景 B：明确不挂在主行，仅挂在下方「经典四色」「撞色四色」分组行
                    bomCode: 'CASE_SKIN',
                    bomQty: 1,
                    legacy: { shellUpgrade: 'color_skin', shellType: '类肤壳', colorField: 'shellSkinColor' },
                    enabled: true,
                    optionGroups: [
                      {
                        id: 'og_skin_40',
                        name: '经典四色',
                        mutexGroup: 1,
                        mode: 'single',
                        required: true,
                        mutexKey: 'skin_color',
                        priceKey: 'shellSkin40',
                        defaultPrice: 40,
                        unit: '套',
                        desc: '黑 / 白 / 红 / 蓝 四色同价',
                        mediaKey: 'shell_skin_40',
                        bomCode: 'CASE_SKIN',
                        enabled: true,
                        options: [
                          { id: 'opt_sk_bk', label: '黑', color: '#1e2022', mutexGroup: 1, enabled: true },
                          { id: 'opt_sk_wh', label: '白', color: '#f4f4f2', mutexGroup: 1, enabled: true },
                          { id: 'opt_sk_rd', label: '红', color: '#d92626', mutexGroup: 1, enabled: true },
                          { id: 'opt_sk_bl', label: '蓝', color: '#1d4ed8', mutexGroup: 1, enabled: true }
                        ]
                      },
                      {
                        id: 'og_skin_60',
                        name: '撞色四色',
                        mutexGroup: 1,
                        mode: 'single',
                        required: true,
                        mutexKey: 'skin_color',
                        priceKey: 'shellSkin60',
                        defaultPrice: 60,
                        unit: '套',
                        desc: '橙 / 青 / 紫 / 绿 四色同价',
                        mediaKey: 'shell_skin_60',
                        bomCode: 'CASE_SKIN_60',
                        enabled: true,
                        options: [
                          { id: 'opt_sk_or', label: '橙', color: '#f97316', mutexGroup: 1, enabled: true },
                          { id: 'opt_sk_cy', label: '青', color: '#67e8f9', mutexGroup: 1, enabled: true },
                          { id: 'opt_sk_pu', label: '紫', color: '#7c3aed', mutexGroup: 1, enabled: true },
                          { id: 'opt_sk_gn', label: '绿', color: '#166534', mutexGroup: 1, enabled: true }
                        ]
                      }
                    ]
                  },
                  {
                    id: 'item_shell_purple',
                    name: '动感紫透壳',
                    mutexGroup: 1,
                    subHint: '',
                    tag: '',
                    tagStyle: '',
                    priceKey: 'shellPurple',
                    defaultPrice: 70,
                    unit: '套',
                    desc: '透明紫定制壳体',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'shell_purple',
                    bomCode: 'CASE_PURPLE',
                    bomQty: 1,
                    legacy: { shellUpgrade: 'purple_clear' },
                    enabled: true,
                    optionGroups: []
                  },
                  {
                    id: 'item_shell_custom',
                    name: '定制外壳',
                    mutexGroup: 1,
                    subHint: '',
                    tag: '',
                    tagStyle: '',
                    priceKey: '',
                    defaultPrice: 0,
                    unit: '套',
                    desc: '支持自备定制外壳寄装',
                    isSelf: true,
                    hasNote: false,
                    mediaKey: 'shell_custom_self',
                    bomCode: '',
                    bomQty: 0,
                    legacy: { shellUpgrade: 'custom_self' },
                    enabled: true,
                    optionGroups: []
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        id: 'sec_stick',
        domId: 'sec-stick',
        catKey: 'stick',
        numLabel: '二',
        title: '二、摇杆总成',
        shortTitle: '摇杆',
        navTitle: '摇杆总成',
        hint: 'TMR 摇杆型号必选 · 标「/只」按单边计',
        icon: 'stick',
        enabled: true,
        parts: [
          {
            id: 'part_stick',
            domId: 'row-stick',
            name: '摇杆',
            enabled: true,
            standard: {
              exists: true,
              item: {
                id: 'std_stick',
                name: 'TMR 摇杆',
                subHint: '',
                mediaKey: 'std_stick_tmr',
                bomCode: 'STICK_JS13',
                bomQty: 2,
                bomNote: '标配',
                enabled: true,
                optionGroups: [
                  {
                    id: 'og_stick_model',
                    name: '可选型号',
                    mutexGroup: 1,
                    mode: 'single',
                    required: true,
                    legacyField: 'stickModel',
                    enabled: true,
                    options: [
                      { id: 'opt_st_js13', label: 'js13pro', bomCode: 'STICK_JS13', bomQty: 2, mutexGroup: 1, enabled: true },
                      { id: 'opt_st_rs13', label: 'rs13max', bomCode: 'STICK_RS13', bomQty: 2, mutexGroup: 1, enabled: true },
                      { id: 'opt_st_ds13', label: 'ds13max', bomCode: 'STICK_DS13', bomQty: 2, mutexGroup: 1, enabled: true }
                    ]
                  }
                ]
              }
            },
            hasAddons: true,
            addonGroups: [
              {
                id: 'grp_stick_addon',
                title: '摇杆进阶加配',
                mode: 'multi',
                relation: 'stack',
                ruleText: '支持按组叠加',
                enabled: true,
                items: [
                  {
                    id: 'item_stick_low',
                    name: '减阻尼摇杆',
                    mutexGroup: 1,
                    subHint: '-20%',
                    tag: '',
                    tagStyle: '',
                    relation: 'stack',
                    priceKey: 'lowDamp',
                    defaultPrice: 20,
                    unit: '/只',
                    desc: '按单只计价 · 双边自动 ×2',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'stick_low_damp',
                    bomCode: '', // 与左侧 TMR 标配摇杆或换装摇杆共用物料，仅附加 BOM 备注
                    bomQty: 0,
                    attachBomNotePrefix: '减阻尼',
                    legacy: { stickUpgrade: 'low_damp' },
                    enabled: true,
                    optionGroups: [
                      {
                        id: 'og_low_damp_side',
                        name: '选择加配边数',
                        mutexGroup: 1,
                        mode: 'single',
                        required: true,
                        legacyField: 'stickSide',
                        defaultOption: '双边',
                        showPriceInPill: true,
                        enabled: true,
                        options: [
                          { id: 'opt_ld_l', label: '仅左', priceMult: 1, mutexGroup: 1, enabled: true },
                          { id: 'opt_ld_r', label: '仅右', priceMult: 1, mutexGroup: 1, enabled: true },
                          { id: 'opt_ld_b', label: '双边', priceMult: 2, mutexGroup: 1, enabled: true }
                        ]
                      }
                    ]
                  },
                  {
                    id: 'item_stick_pick',
                    name: '特挑摇杆',
                    mutexGroup: 2,
                    subHint: '2%以内',
                    tag: '',
                    tagStyle: '',
                    relation: 'stack',
                    priceKey: 'cherryPick',
                    defaultPrice: 30,
                    unit: '/只',
                    desc: '按单只计价 · 双边自动 ×2',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'stick_cherry_pick',
                    bomCode: '',
                    bomQty: 0,
                    attachBomNotePrefix: '特挑2%',
                    legacy: { stickUpgrade: 'cherry_pick' },
                    enabled: true,
                    optionGroups: [
                      {
                        id: 'og_pick_side',
                        name: '选择加配边数',
                        mutexGroup: 1,
                        mode: 'single',
                        required: true,
                        legacyField: 'stickSide',
                        defaultOption: '双边',
                        showPriceInPill: true,
                        enabled: true,
                        options: [
                          { id: 'opt_pk_l', label: '仅左', priceMult: 1, mutexGroup: 1, enabled: true },
                          { id: 'opt_pk_r', label: '仅右', priceMult: 1, mutexGroup: 1, enabled: true },
                          { id: 'opt_pk_b', label: '双边', priceMult: 2, mutexGroup: 1, enabled: true }
                        ]
                      }
                    ]
                  },
                  {
                    id: 'item_stick_purple',
                    name: '动感定制紫 js13pro',
                    mutexGroup: 2,
                    subHint: '',
                    tag: '',
                    tagStyle: '',
                    relation: 'replace',
                    priceKey: 'stickDgPurple',
                    defaultPrice: 30,
                    unit: '/对',
                    desc: '整对换装',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'stick_purple',
                    bomCode: 'STICK_DG_PURPLE',
                    bomQty: 1,
                    legacy: { stickUpgrade: 'dg_purple' },
                    enabled: true,
                    optionGroups: []
                  }
                ]
              }
            ]
          },
          {
            id: 'part_cap',
            domId: 'row-cap',
            name: '摇杆帽',
            enabled: true,
            standard: {
              exists: true,
              item: {
                id: 'std_cap',
                name: '原装摇杆帽',
                subHint: '',
                mediaKey: 'std_cap_oem',
                bomCode: 'CAP_OEM',
                bomQty: 1,
                bomNote: '原装',
                enabled: true,
                optionGroups: []
              }
            },
            hasAddons: true,
            addonGroups: [
              {
                id: 'grp_cap_addon',
                title: '摇杆帽升级',
                mode: 'single',
                relation: 'replace',
                ruleText: '单选',
                enabled: true,
                items: [
                  {
                    id: 'item_cap_replace',
                    name: '可替换摇杆帽',
                    mutexGroup: 1,
                    subHint: '动感1、2号 / 类dse帽',
                    tag: '',
                    tagStyle: '',
                    priceKey: 'cap',
                    defaultPrice: 30,
                    unit: '套',
                    desc: '动感 1、2 号 / 类 dse 帽',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'cap_replace',
                    bomCode: 'CAP_DG',
                    bomQty: 1,
                    legacy: { boolField: 'capUpgrade' },
                    enabled: true,
                    optionGroups: [
                      {
                        id: 'og_cap_model',
                        name: '选择帽型',
                        mutexGroup: 1,
                        mode: 'single',
                        required: true,
                        legacyField: 'capModel',
                        defaultOption: '动感1号',
                        enabled: true,
                        options: [
                          { id: 'opt_cap_1', label: '动感1号', mutexGroup: 1, enabled: true },
                          { id: 'opt_cap_2', label: '动感2号', mutexGroup: 1, enabled: true },
                          { id: 'opt_cap_dse', label: '类dse帽', mutexGroup: 1, enabled: true }
                        ]
                      }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        id: 'sec_buttons',
        domId: 'sec-buttons',
        catKey: 'buttons',
        numLabel: '三',
        title: '三、正面按键',
        shortTitle: '按键',
        navTitle: '正面按键',
        hint: '按键材质、功能键升级与正八开关',
        icon: 'buttons',
        enabled: true,
        parts: [
          {
            id: 'part_btn',
            domId: 'row-btn',
            name: '按键',
            enabled: true,
            standard: {
              exists: true,
              item: {
                id: 'std_btn',
                name: '硅胶注塑',
                subHint: '',
                mediaKey: 'std_btn_silicone',
                bomCode: 'KEY_SIL',
                bomQty: 1,
                enabled: true,
                optionGroups: [
                  {
                    id: 'og_btn_color',
                    name: '选择颜色',
                    mutexGroup: 1,
                    mode: 'single',
                    required: true,
                    legacyField: 'btnColor',
                    enabled: true,
                    options: [
                      { id: 'opt_btn_bk', label: '黑', mutexGroup: 1, enabled: true },
                      { id: 'opt_btn_wh', label: '白', mutexGroup: 1, enabled: true },
                      { id: 'opt_btn_pk', label: '粉', mutexGroup: 1, enabled: true }
                    ]
                  }
                ]
              }
            },
            hasAddons: true,
            addonGroups: [
              {
                id: 'grp_btn_addon',
                title: '按键升级 / 自购',
                mode: 'single',
                relation: 'replace',
                ruleText: '框内单选',
                enabled: true,
                items: [
                  {
                    id: 'item_btn_uv',
                    name: '光固化防晃',
                    mutexGroup: 1,
                    subHint: '黑 / 白',
                    tag: '',
                    tagStyle: '',
                    priceKey: 'btnUv',
                    defaultPrice: 20,
                    unit: '套',
                    desc: '黑 / 白 二选一',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'btn_uv',
                    bomCode: 'KEY_UV',
                    bomQty: 1,
                    legacy: { btnUpgrade: 'uv_anti_wobble' },
                    enabled: true,
                    optionGroups: [
                      {
                        id: 'og_btn_uv_color',
                        name: '选择颜色',
                        mutexGroup: 1,
                        mode: 'single',
                        required: true,
                        legacyField: 'btnUvColor',
                        defaultOption: '黑',
                        enabled: true,
                        options: [
                          { id: 'opt_uv_bk', label: '黑', mutexGroup: 1, enabled: true },
                          { id: 'opt_uv_wh', label: '白', mutexGroup: 1, enabled: true }
                        ]
                      }
                    ]
                  },
                  {
                    id: 'item_btn_custom',
                    name: '定制按键',
                    mutexGroup: 1,
                    subHint: '',
                    tag: '',
                    tagStyle: '',
                    priceKey: '',
                    defaultPrice: 0,
                    unit: '套',
                    desc: '支持自备定制按键寄装',
                    isSelf: true,
                    hasNote: false,
                    mediaKey: 'btn_custom_self',
                    bomCode: '',
                    bomQty: 0,
                    legacy: { btnUpgrade: 'custom_self' },
                    enabled: true,
                    optionGroups: []
                  }
                ]
              }
            ]
          },
          {
            id: 'part_func',
            domId: 'row-func',
            name: '功能键',
            enabled: true,
            standard: {
              exists: true,
              item: {
                id: 'std_func',
                name: '原装功能键增高',
                subHint: '',
                mediaKey: 'std_func_oem',
                bomCode: 'FUNC_OEM',
                bomQty: 1,
                bomNote: '标配增高',
                enabled: true,
                optionGroups: []
              }
            },
            hasAddons: true,
            addonGroups: [
              {
                id: 'grp_func_addon',
                title: '功能键与触摸板加配',
                mode: 'multi',
                relation: 'stack',
                ruleText: '可多选叠加',
                enabled: true,
                items: [
                  {
                    id: 'item_func_menu',
                    name: '菜单背包微动',
                    mutexGroup: 1,
                    subHint: '',
                    tag: '',
                    tagStyle: '',
                    priceKey: 'funcMenu',
                    defaultPrice: 30,
                    unit: '项',
                    desc: '功能键加配（可多选）',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'func_menu_sw',
                    bomCode: 'SW_MENU',
                    bomQty: 1,
                    legacy: { multiField: 'funcUpgrades', multiValue: 'menu_sw' },
                    enabled: true,
                    optionGroups: []
                  },
                  {
                    id: 'item_func_tp_sw',
                    name: '触摸板微动',
                    mutexGroup: 2,
                    subHint: '',
                    tag: '',
                    tagStyle: '',
                    priceKey: 'funcTouchpadSw',
                    defaultPrice: 15,
                    unit: '项',
                    desc: '功能键加配（可多选）',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'func_touchpad_sw',
                    bomCode: 'SW_TOUCHPAD',
                    bomQty: 1,
                    legacy: { multiField: 'funcUpgrades', multiValue: 'touchpad_sw' },
                    enabled: true,
                    optionGroups: []
                  },
                  {
                    id: 'item_func_tp_ic',
                    name: '触摸板 IC',
                    mutexGroup: 3,
                    subHint: '触摸功能',
                    tag: '',
                    tagStyle: '',
                    priceKey: 'funcTouchpadIc',
                    defaultPrice: 30,
                    unit: '项',
                    desc: '功能键加配（可多选）',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'func_touchpad_ic',
                    bomCode: 'IC_TOUCHPAD',
                    bomQty: 1,
                    legacy: { multiField: 'funcUpgrades', multiValue: 'touchpad_ic' },
                    enabled: true,
                    optionGroups: []
                  }
                ]
              }
            ]
          },
          {
            id: 'part_face8',
            domId: 'row-face8',
            name: '正八',
            enabled: true,
            standard: {
              exists: true,
              item: {
                id: 'std_face8',
                name: '开关类型',
                subHint: '',
                mediaKey: 'std_face8_sw',
                bomCode: 'SW90',
                bomQty: 8,
                bomNote: '正八',
                enabled: true,
                optionGroups: [
                  {
                    id: 'og_face8_sw',
                    name: '开关二选一',
                    mutexGroup: 1,
                    mode: 'single',
                    required: true,
                    legacyField: 'face8Switch',
                    enabled: true,
                    options: [
                      { id: 'opt_f8_sw', label: '小微动', bomCode: 'SW90', bomQty: 8, mutexGroup: 1, enabled: true },
                      { id: 'opt_f8_tc', label: '轻触开关', bomCode: 'TOUCH70', bomQty: 8, mutexGroup: 1, enabled: true }
                    ]
                  }
                ]
              }
            },
            hasAddons: false,
            noAddonNote: '正八开关费用已包含在基础套餐内',
            addonGroups: []
          }
        ]
      },
      {
        id: 'sec_triggers',
        domId: 'sec-triggers',
        catKey: 'triggers',
        numLabel: '四',
        title: '四、肩键与扳机',
        shortTitle: '肩扳',
        navTitle: '肩键扳机',
        hint: '可按手感偏好升级大微动',
        icon: 'triggers',
        enabled: true,
        parts: [
          {
            id: 'part_shoulder',
            domId: 'row-shoulder',
            name: '肩键',
            enabled: true,
            standard: {
              exists: true,
              item: {
                id: 'std_shoulder',
                name: '标配开关',
                subHint: '',
                mediaKey: 'std_shoulder_sw',
                bomCode: 'SW90',
                bomQty: 2,
                bomNote: '肩键',
                enabled: true,
                optionGroups: [
                  {
                    id: 'og_shoulder_sw',
                    name: '开关二选一',
                    mutexGroup: 1,
                    mode: 'single',
                    required: true,
                    legacyField: 'shoulderSwitch',
                    enabled: true,
                    options: [
                      { id: 'opt_sh_sw', label: '小微动', bomCode: 'SW90', bomQty: 2, mutexGroup: 1, enabled: true },
                      { id: 'opt_sh_tc', label: '轻触开关', bomCode: 'TOUCH70', bomQty: 2, mutexGroup: 1, enabled: true }
                    ]
                  }
                ]
              }
            },
            hasAddons: true,
            addonGroups: [
              {
                id: 'grp_shoulder_addon',
                title: '肩键升级',
                mode: 'single',
                relation: 'replace',
                ruleText: '单选',
                enabled: true,
                items: [
                  {
                    id: 'item_shoulder_big',
                    name: '肩键大微动',
                    mutexGroup: 1,
                    subHint: '重/轻 ｜ 脆/弹 - 默认重脆',
                    tag: '',
                    tagStyle: '',
                    priceKey: 'shoulder',
                    defaultPrice: 50,
                    unit: '套',
                    desc: '重/轻 · 脆/弹 四手感可选',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'shoulder_big_sw',
                    bomCode: 'BIG_HARD',
                    bomQty: 2,
                    legacy: { boolField: 'shoulderUpgrade' },
                    enabled: true,
                    optionGroups: [
                      {
                        id: 'og_shoulder_feel',
                        name: '选择手感（默认重脆）',
                        mutexGroup: 1,
                        mode: 'single',
                        required: true,
                        legacyField: 'shoulderFeel',
                        defaultOption: '重脆',
                        enabled: true,
                        options: [
                          { id: 'opt_sf_zc', label: '重脆', displayLabel: '重脆（默认）', bomCode: 'BIG_HARD', bomQty: 2, mutexGroup: 1, enabled: true },
                          { id: 'opt_sf_qc', label: '轻脆', bomCode: 'BIG_HARD', bomQty: 2, mutexGroup: 1, enabled: true },
                          { id: 'opt_sf_zt', label: '重弹', bomCode: 'BIG_SOFT', bomQty: 2, mutexGroup: 1, enabled: true },
                          { id: 'opt_sf_qt', label: '轻弹', bomCode: 'BIG_SOFT', bomQty: 2, mutexGroup: 1, enabled: true }
                        ]
                      }
                    ]
                  }
                ]
              }
            ]
          },
          {
            id: 'part_trigger',
            domId: 'row-trigger',
            name: '扳机',
            enabled: true,
            standard: {
              exists: true,
              item: {
                id: 'std_trigger',
                name: 'SCUF 扳机小微动',
                subHint: '',
                mediaKey: 'std_trigger_scuf',
                bomCode: 'SCUF_MINI',
                bomQty: 1,
                bomNote: '扳机标配',
                enabled: true,
                optionGroups: []
              }
            },
            hasAddons: true,
            addonGroups: [
              {
                id: 'grp_trigger_addon',
                title: '扳机升级',
                mode: 'single',
                relation: 'replace',
                ruleText: '单选',
                enabled: true,
                items: [
                  {
                    id: 'item_trigger_big',
                    name: '扳机大微动',
                    mutexGroup: 1,
                    subHint: '重/轻 ｜ 脆/弹 - 默认重脆',
                    tag: '',
                    tagStyle: '',
                    priceKey: 'trigger',
                    defaultPrice: 25,
                    unit: '套',
                    desc: '重/轻 · 脆/弹 四手感可选',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'trigger_big_sw',
                    bomCode: 'BIG_HARD',
                    bomQty: 2,
                    legacy: { boolField: 'triggerUpgrade' },
                    enabled: true,
                    optionGroups: [
                      {
                        id: 'og_trigger_feel',
                        name: '选择手感（默认重脆）',
                        mutexGroup: 1,
                        mode: 'single',
                        required: true,
                        legacyField: 'triggerFeel',
                        defaultOption: '重脆',
                        enabled: true,
                        options: [
                          { id: 'opt_tf_zc', label: '重脆', displayLabel: '重脆（默认）', bomCode: 'BIG_HARD', bomQty: 2, mutexGroup: 1, enabled: true },
                          { id: 'opt_tf_qc', label: '轻脆', bomCode: 'BIG_HARD', bomQty: 2, mutexGroup: 1, enabled: true },
                          { id: 'opt_tf_zt', label: '重弹', bomCode: 'BIG_SOFT', bomQty: 2, mutexGroup: 1, enabled: true },
                          { id: 'opt_tf_qt', label: '轻弹', bomCode: 'BIG_SOFT', bomQty: 2, mutexGroup: 1, enabled: true }
                        ]
                      }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        id: 'sec_back',
        domId: 'sec-back',
        catKey: 'back',
        numLabel: '五',
        title: '五、拓展小肩与背键',
        shortTitle: '背键',
        navTitle: '小肩背键',
        hint: '基础套餐默认 2小肩 + 2背键，可换装或升级四背',
        icon: 'back',
        enabled: true,
        parts: [
          {
            id: 'part_mini_shoulder',
            domId: 'row-mini-shoulder',
            name: '小肩键',
            enabled: true,
            standard: {
              exists: true,
              item: {
                id: 'std_mini_shoulder',
                name: '动手小子微动两小肩',
                subHint: '',
                mediaKey: 'std_ms_dsxz',
                bomCode: 'MS_DSXZ',
                bomQty: 1,
                enabled: true,
                optionGroups: [
                  {
                    id: 'og_ms_color',
                    name: '选择颜色',
                    mutexGroup: 1,
                    mode: 'single',
                    required: true,
                    legacyField: 'miniShoulderColor',
                    enabled: true,
                    options: [
                      { id: 'opt_ms_bk', label: '黑', mutexGroup: 1, enabled: true },
                      { id: 'opt_ms_wh', label: '白', mutexGroup: 1, enabled: true },
                      { id: 'opt_ms_wt', label: '白透', mutexGroup: 1, enabled: true },
                      { id: 'opt_ms_pt', label: '粉透', mutexGroup: 1, enabled: true }
                    ]
                  }
                ]
              }
            },
            hasAddons: true,
            addonGroups: [
              {
                id: 'grp_ms_addon',
                title: '小肩键换装',
                mode: 'single',
                relation: 'replace',
                ruleText: '单选',
                enabled: true,
                items: [
                  {
                    id: 'item_ms_feiyi',
                    name: '换飞翼两小肩',
                    mutexGroup: 1,
                    subHint: '',
                    tag: '换装',
                    tagStyle: '',
                    priceKey: 'miniFeiyi',
                    defaultPrice: 20,
                    unit: '对',
                    desc: '替换标配动手小子两小肩',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'ms_feiyi',
                    bomCode: 'MS_FEIYI',
                    bomQty: 1,
                    legacy: { boolField: 'miniShoulderUpgrade' },
                    enabled: true,
                    optionGroups: []
                  }
                ]
              }
            ]
          },
          {
            id: 'part_back',
            domId: 'row-back',
            name: '背键',
            enabled: true,
            standard: {
              exists: true,
              item: {
                id: 'std_back',
                name: '4055 开关两背',
                subHint: '',
                mediaKey: 'std_back_4055',
                bomCode: 'BACK_4055',
                bomQty: 1,
                bomNotePrefix: '主两背',
                enabled: true,
                optionGroups: [
                  {
                    id: 'og_back_color',
                    name: '基础两背颜色',
                    mutexGroup: 1,
                    mode: 'single',
                    required: true,
                    legacyField: 'backColor',
                    enabled: true,
                    options: [
                      { id: 'opt_bk_bk', label: '黑', mutexGroup: 1, enabled: true },
                      { id: 'opt_bk_wh', label: '白', mutexGroup: 1, enabled: true },
                      { id: 'opt_bk_pk', label: '粉', mutexGroup: 1, enabled: true }
                    ]
                  },
                  {
                    id: 'og_back_shape',
                    name: '基础两背形状',
                    mutexGroup: 2,
                    mode: 'single',
                    required: true,
                    legacyField: 'backShape',
                    enabled: true,
                    options: [
                      { id: 'opt_bk_blade', label: '刀片', mutexGroup: 2, enabled: true },
                      { id: 'opt_bk_dot', label: '圆点', mutexGroup: 2, enabled: true }
                    ]
                  }
                ]
              }
            },
            hasAddons: true,
            addonGroups: [
              {
                id: 'grp_back_swap',
                title: '背键换装（替换标配两背）',
                mode: 'single',
                relation: 'replace',
                ruleText: '三选一',
                enabled: true,
                items: [
                  {
                    id: 'item_back_swap_sw',
                    name: '换微动两背',
                    mutexGroup: 1,
                    subHint: '',
                    tag: '',
                    tagStyle: '',
                    priceKey: 'backSwapSw',
                    defaultPrice: 30,
                    unit: '对',
                    desc: '替换标配 4055 开关两背',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'back_swap_sw',
                    bomCode: 'BACK_SW',
                    bomQty: 1,
                    bomNotePrefix: '换装两背',
                    legacy: { backUpgrade: 'swap_sw' },
                    enabled: true,
                    optionGroups: [
                      {
                        id: 'og_bup_color',
                        name: '颜色',
                        mutexGroup: 1,
                        mode: 'single',
                        required: true,
                        legacyField: 'backUpColor',
                        defaultOption: '黑',
                        enabled: true,
                        options: [
                          { id: 'opt_bup_bk', label: '黑', mutexGroup: 1, enabled: true },
                          { id: 'opt_bup_wh', label: '白', mutexGroup: 1, enabled: true },
                          { id: 'opt_bup_pk', label: '粉', mutexGroup: 1, enabled: true }
                        ]
                      },
                      {
                        id: 'og_bup_shape',
                        name: '形状',
                        mutexGroup: 2,
                        mode: 'single',
                        required: true,
                        legacyField: 'backUpShape',
                        defaultOption: '刀片',
                        enabled: true,
                        options: [
                          { id: 'opt_bup_bl', label: '刀片', mutexGroup: 2, enabled: true },
                          { id: 'opt_bup_dt', label: '圆点', mutexGroup: 2, enabled: true }
                        ]
                      }
                    ]
                  },
                  {
                    id: 'item_back_swap_dse',
                    name: '换类 dse 磁吸',
                    mutexGroup: 1,
                    subHint: '自备拨片',
                    tag: '',
                    tagStyle: '',
                    priceKey: 'backSwapDse',
                    defaultPrice: 60,
                    unit: '对',
                    desc: '替换标配两背（自备拨片）',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'back_dse',
                    bomCode: 'BACK_DSE',
                    bomQty: 1,
                    bomNotePrefix: '类dse磁吸',
                    legacy: { backUpgrade: 'swap_dse' },
                    enabled: true,
                    optionGroups: []
                  },
                  {
                    id: 'item_back_swap_xbox',
                    name: '换类 xbox 磁吸',
                    mutexGroup: 1,
                    subHint: '',
                    tag: '',
                    tagStyle: '',
                    priceKey: 'backSwapXbox',
                    defaultPrice: 100,
                    unit: '对',
                    desc: '替换标配两背',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'back_xbox',
                    bomCode: 'BACK_XBOX',
                    bomQty: 1,
                    bomNotePrefix: '类xbox磁吸',
                    legacy: { backUpgrade: 'swap_xbox' },
                    enabled: true,
                    optionGroups: []
                  }
                ]
              },
              {
                id: 'grp_back_add',
                title: '背键增配（升级四背）',
                mode: 'single',
                relation: 'stack',
                ruleText: '二选一 · 可与换装同时选',
                enabled: true,
                items: [
                  {
                    id: 'item_back_add_4055',
                    name: '加 4055 两背',
                    mutexGroup: 2,
                    subHint: '升级四背',
                    tag: '',
                    tagStyle: '',
                    priceKey: 'backAdd4055',
                    defaultPrice: 50,
                    unit: '对',
                    desc: '增配两背 · 可与换装同选',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'back_add_4055',
                    bomCode: 'BACK_4055',
                    bomQty: 1,
                    bomNotePrefix: '增两背',
                    linePartLabel: '增配背键',
                    legacy: { backAdd: 'add_4055' },
                    enabled: true,
                    optionGroups: [
                      {
                        id: 'og_badd4055_color',
                        name: '新增两背颜色',
                        mutexGroup: 1,
                        mode: 'single',
                        required: true,
                        legacyField: 'backAddColor',
                        defaultOption: '黑',
                        enabled: true,
                        options: [
                          { id: 'opt_ba4_bk', label: '黑', mutexGroup: 1, enabled: true },
                          { id: 'opt_ba4_wh', label: '白', mutexGroup: 1, enabled: true },
                          { id: 'opt_ba4_pk', label: '粉', mutexGroup: 1, enabled: true }
                        ]
                      },
                      {
                        id: 'og_badd4055_shape',
                        name: '新增两背形状',
                        mutexGroup: 2,
                        mode: 'single',
                        required: true,
                        legacyField: 'backAddShape',
                        defaultOption: '刀片',
                        enabled: true,
                        options: [
                          { id: 'opt_ba4_bl', label: '刀片', mutexGroup: 2, enabled: true },
                          { id: 'opt_ba4_dt', label: '圆点', mutexGroup: 2, enabled: true }
                        ]
                      }
                    ]
                  },
                  {
                    id: 'item_back_add_sw',
                    name: '加微动两背',
                    mutexGroup: 2,
                    subHint: '升级四背',
                    tag: '',
                    tagStyle: '',
                    priceKey: 'backAddSw',
                    defaultPrice: 70,
                    unit: '对',
                    desc: '增配两背 · 可与换装同选',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'back_add_sw',
                    bomCode: 'BACK_SW',
                    bomQty: 1,
                    bomNotePrefix: '增两背',
                    linePartLabel: '增配背键',
                    legacy: { backAdd: 'add_sw' },
                    enabled: true,
                    optionGroups: [
                      {
                        id: 'og_baddsw_color',
                        name: '新增两背颜色',
                        mutexGroup: 1,
                        mode: 'single',
                        required: true,
                        legacyField: 'backAddColor',
                        defaultOption: '黑',
                        enabled: true,
                        options: [
                          { id: 'opt_bas_bk', label: '黑', mutexGroup: 1, enabled: true },
                          { id: 'opt_bas_wh', label: '白', mutexGroup: 1, enabled: true },
                          { id: 'opt_bas_pk', label: '粉', mutexGroup: 1, enabled: true }
                        ]
                      },
                      {
                        id: 'og_baddsw_shape',
                        name: '新增两背形状',
                        mutexGroup: 2,
                        mode: 'single',
                        required: true,
                        legacyField: 'backAddShape',
                        defaultOption: '刀片',
                        enabled: true,
                        options: [
                          { id: 'opt_bas_bl', label: '刀片', mutexGroup: 2, enabled: true },
                          { id: 'opt_bas_dt', label: '圆点', mutexGroup: 2, enabled: true }
                        ]
                      }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        id: 'sec_accessories',
        domId: 'sec-accessories',
        catKey: 'accessories',
        numLabel: '六',
        title: '六、周边配件',
        shortTitle: '配件',
        navTitle: '周边配件',
        hint: '按需选配 · 支持多选叠加',
        icon: 'accessories',
        optionalSection: true,
        enabled: true,
        parts: [
          {
            id: 'part_accessories',
            domId: 'row-accessories',
            name: '配件',
            enabled: true,
            standard: {
              exists: false,
              emptyLabel: '按需加购',
              item: null
            },
            hasAddons: true,
            addonGroups: [
              {
                id: 'grp_acc_addon',
                title: '实用周边配件',
                mode: 'multi',
                relation: 'stack',
                ruleText: '可多选叠加',
                enabled: true,
                items: [
                  {
                    id: 'item_acc_cable',
                    name: '紫龙线',
                    mutexGroup: 1,
                    subHint: '',
                    tag: '',
                    tagStyle: '',
                    priceKey: 'accZilongCable',
                    defaultPrice: 25,
                    unit: '条',
                    desc: '周边配件（可多选加购）',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'acc_zilong_cable',
                    bomCode: 'CABLE',
                    bomQty: 1,
                    legacy: { multiField: 'accessories', multiValue: 'zilong_cable' },
                    enabled: true,
                    optionGroups: []
                  },
                  {
                    id: 'item_acc_bag',
                    name: '手柄包',
                    mutexGroup: 2,
                    subHint: '',
                    tag: '',
                    tagStyle: '',
                    priceKey: 'accControllerBag',
                    defaultPrice: 15,
                    unit: '个',
                    desc: '周边配件（可多选加购）',
                    isSelf: false,
                    hasNote: false,
                    mediaKey: 'acc_controller_bag',
                    bomCode: 'BAG',
                    bomQty: 1,
                    legacy: { multiField: 'accessories', multiValue: 'controller_bag' },
                    enabled: true,
                    optionGroups: []
                  }
                ]
              }
            ]
          }
        ]
      }
    ];
  }

  function createDefaultCatalog() {
    return {
      version: 2,
      revision: 'seed-v2.1',
      updatedAt: new Date().toISOString(),
      services: [
        {
          id: 'ps4_mod',
          name: 'PS4版型手柄改装',
          subtitle: '两小肩 + 两背键整机全包定制 · TMR 摇杆 / 大微动 / 磁吸背键',
          badgeText: '已上线',
          status: 'live', // 'live' | 'reserved'
          icon: 'ps4',
          basePackageName: '基础套餐（2+2）',
          basePackageDesc: '两小肩 + 两背键 · 整机全包标配',
          basePriceKey: 'base',
          basePrice: 650,
          enabled: true,
          sections: buildDefaultPs4Sections()
        },
        {
          id: 'ps5_mod',
          name: 'PS5版型手柄改装',
          subtitle: 'DualSense 版型深度改装与竞技升级方案筹备中，敬请期待',
          badgeText: '筹备中',
          status: 'reserved',
          icon: 'ps5',
          basePackageName: 'PS5 基础改装套餐',
          basePackageDesc: '全新 DualSense 改装方案 · 独立配置空间已就绪',
          basePriceKey: 'ps5_base',
          basePrice: 799,
          enabled: true,
          sections: []
        },
        {
          id: 'mail_in',
          name: '寄改手柄',
          subtitle: '支持自带原装手柄寄至工坊按需加装小肩 / 背键 / 摇杆 / 微动',
          badgeText: '筹备中',
          status: 'reserved',
          icon: 'mail_in',
          basePackageName: '寄改基础工时套餐',
          basePackageDesc: '客户寄来原装手柄，按需选配加改项目',
          basePriceKey: 'mail_in_base',
          basePrice: 0,
          enabled: true,
          sections: []
        },
        {
          id: 'repair',
          name: '售后维修',
          subtitle: '摇杆漂移更换、按键连击/失灵检修、排线微动保养维护',
          badgeText: '筹备中',
          status: 'reserved',
          icon: 'repair',
          basePackageName: '基础检修服务',
          basePackageDesc: '工坊质保与常规手柄维护方案',
          basePriceKey: 'repair_base',
          basePrice: 0,
          enabled: true,
          sections: []
        }
      ]
    };
  }

  // ============================================================================
  // L4 自选互斥序号（默认预设 1~5，可扩）：水合兼容、派生模式同步与公共目录脱敏
  // ============================================================================
  let _seedMutexCache = null;

  function buildSeedMutexMap() {
    if (_seedMutexCache) return _seedMutexCache;
    const map = {};
    const seed = createDefaultCatalog();
    (seed.services || []).forEach((svc) => {
      (svc.sections || []).forEach((sec) => {
        (sec.parts || []).forEach((part) => {
          const walkOgs = (ogs) => {
            (ogs || []).forEach((og) => {
              if (Number.isInteger(og.mutexGroup)) map[og.id] = og.mutexGroup;
              (og.options || []).forEach((o) => {
                if (Number.isInteger(o.mutexGroup)) map[o.id] = o.mutexGroup;
              });
            });
          };
          if (part.standard && part.standard.item) walkOgs(part.standard.item.optionGroups);
          (part.addonGroups || []).forEach((grp) => {
            (grp.items || []).forEach((it) => {
              if (Number.isInteger(it.mutexGroup)) map[it.id] = it.mutexGroup;
              walkOgs(it.optionGroups);
            });
          });
        });
      });
    });
    _seedMutexCache = map;
    return map;
  }

  function loadLocalMutexOverlay() {
    const raw = safeStorageGet(STORAGE_KEYS.MUTEX_OVERLAY, {});
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  function saveLocalMutexOverlay(catalog) {
    const out = {};
    (catalog && Array.isArray(catalog.services) ? catalog.services : []).forEach((svc) => {
      (svc.sections || []).forEach((sec) => {
        (sec.parts || []).forEach((part) => {
          const walkOgs = (ogs) => {
            (ogs || []).forEach((og) => {
              if (Number.isInteger(og.mutexGroup) && og.mutexGroup >= 1) out[og.id] = og.mutexGroup;
              (og.options || []).forEach((o) => {
                const omg = Number.isInteger(o.mutexGroup) ? o.mutexGroup : og.mutexGroup;
                if (Number.isInteger(omg) && omg >= 1) out[o.id] = omg;
              });
            });
          };
          if (part.standard && part.standard.item) walkOgs(part.standard.item.optionGroups);
          (part.addonGroups || []).forEach((grp) => {
            (grp.items || []).forEach((it) => {
              if (Number.isInteger(it.mutexGroup) && it.mutexGroup >= 1) out[it.id] = it.mutexGroup;
              walkOgs(it.optionGroups);
            });
          });
        });
      });
    });
    safeStorageSet(STORAGE_KEYS.MUTEX_OVERLAY, out);
    return out;
  }

  function clearLocalMutexOverlay() {
    if (typeof localStorage !== 'undefined') {
      try { localStorage.removeItem(STORAGE_KEYS.MUTEX_OVERLAY); } catch { /* ignore */ }
    }
  }

  /** 根据各 L4 / 下属选项的互斥序号，自动同步兼容用 mode 与跨组 mutexKey */
  function syncOptionGroupsDerivedModes(optionGroups) {
    const list = Array.isArray(optionGroups) ? optionGroups : [];
    const enabledGroups = list.filter((g) => g.enabled !== false);
    const keyUseCount = new Map();

    list.forEach((og) => {
      const opts = Array.isArray(og.options) ? og.options : [];
      const enabledOpts = opts.filter((o) => o.enabled !== false);
      const sourceOpts = enabledOpts.length ? enabledOpts : opts;
      const keys = new Set(sourceOpts.map((o) => getEffectiveMutexKey(o, getEffectiveMutexKey(og, 1))));
      og.mode = keys.size >= 2 ? 'multi' : 'single';
      if (og.enabled !== false && keys.size === 1) {
        const onlyKey = Array.from(keys)[0];
        keyUseCount.set(onlyKey, (keyUseCount.get(onlyKey) || 0) + 1);
      }
    });

    list.forEach((og) => {
      const opts = (og.options || []).filter((o) => o.enabled !== false);
      const keys = new Set(opts.map((o) => getEffectiveMutexKey(o, getEffectiveMutexKey(og, 1))));
      if (keys.size === 1) {
        const onlyKey = Array.from(keys)[0];
        if ((keyUseCount.get(onlyKey) || 0) >= 2) {
          if (!og.mutexKey || og.mutexKey.startsWith('mg_')) {
            og.mutexKey = `mg_${onlyKey}`;
          }
        } else if (og.mutexKey) {
          delete og.mutexKey;
        }
      } else if (og.mutexKey) {
        delete og.mutexKey;
      }
    });
  }

  function syncServiceDerivedModes(service) {
    if (!service || !Array.isArray(service.sections)) return service;
    service.sections.forEach((sec) => {
      (sec.parts || []).forEach((part) => {
        if (part.standard && part.standard.item) {
          syncOptionGroupsDerivedModes(part.standard.item.optionGroups);
        }
        (part.addonGroups || []).forEach((grp) => {
          const items = Array.isArray(grp.items) ? grp.items : [];
          const enabledItems = items.filter((it) => it.enabled !== false);
          const source = enabledItems.length ? enabledItems : items;
          const keys = new Set(source.map((it) => getEffectiveMutexKey(it, 1)));
          grp.mode = keys.size >= 2 ? 'multi' : 'single';
          items.forEach((it) => syncOptionGroupsDerivedModes(it.optionGroups));
        });
      });
    });
    return service;
  }

  function syncCatalogDerivedModes(catalog) {
    if (!catalog || !Array.isArray(catalog.services)) return catalog;
    catalog.services.forEach((svc) => syncServiceDerivedModes(svc));
    return catalog;
  }

  /**
   * 为缺少 mutexGroup（且无匿名 mutexToken）的目录节点补全互斥序号：
   *   1. 节点已带 server 下发的 mutexToken（公共脱敏目录）或 mutexGroup → 直接信任，绝不覆盖；
   *   2. 否则按 overlay（过渡期本机管理配置）→ seed 默认 12 行映射 → 旧 mode 推断依次补全。
   */
  function hydrateCatalogMutexGroups(catalog, overlayOverride = null) {
    if (!catalog || !Array.isArray(catalog.services)) return catalog;
    const seedMap = buildSeedMutexMap();
    const overlay = overlayOverride !== null ? (overlayOverride || {}) : loadLocalMutexOverlay();

    const hydrateOgs = (optionGroups) => {
      let nextFallback = 1;
      const legacyMutexKeySlot = new Map();
      (optionGroups || []).forEach((og) => {
        const ogHasToken = typeof og.mutexToken === 'string' && og.mutexToken;
        if (!ogHasToken && !(Number.isInteger(og.mutexGroup) && og.mutexGroup >= 1)) {
          if (Number.isInteger(overlay[og.id]) && overlay[og.id] >= 1) {
            og.mutexGroup = overlay[og.id];
          } else if (Number.isInteger(seedMap[og.id])) {
            og.mutexGroup = seedMap[og.id];
          } else if (og.mutexKey && legacyMutexKeySlot.has(og.mutexKey)) {
            og.mutexGroup = legacyMutexKeySlot.get(og.mutexKey);
          } else {
            og.mutexGroup = nextFallback;
            if (og.mutexKey) legacyMutexKeySlot.set(og.mutexKey, og.mutexGroup);
          }
        }
        const baseOgMg = Number.isInteger(og.mutexGroup) && og.mutexGroup >= 1 ? og.mutexGroup : nextFallback;
        let optSeq = baseOgMg;
        (og.options || []).forEach((o) => {
          const optHasToken = typeof o.mutexToken === 'string' && o.mutexToken;
          if (optHasToken || (Number.isInteger(o.mutexGroup) && o.mutexGroup >= 1)) return;
          if (Number.isInteger(overlay[o.id]) && overlay[o.id] >= 1) {
            o.mutexGroup = overlay[o.id];
          } else if (Number.isInteger(seedMap[o.id])) {
            o.mutexGroup = seedMap[o.id];
          } else if (og.mode === 'multi') {
            o.mutexGroup = optSeq;
            optSeq += 1;
          } else {
            o.mutexGroup = baseOgMg;
          }
        });
        nextFallback = Math.max(nextFallback + 1, baseOgMg + 1, optSeq);
      });
    };

    catalog.services.forEach((svc) => {
      (svc.sections || []).forEach((sec) => {
        (sec.parts || []).forEach((part) => {
          if (part.standard && part.standard.item) {
            hydrateOgs(part.standard.item.optionGroups);
          }
          let nextGroupSlot = 1;
          (part.addonGroups || []).forEach((grp) => {
            const groupStart = nextGroupSlot;
            let seq = groupStart;
            (grp.items || []).forEach((it) => {
              const hasToken = typeof it.mutexToken === 'string' && it.mutexToken;
              if (!hasToken && !(Number.isInteger(it.mutexGroup) && it.mutexGroup >= 1)) {
                if (Number.isInteger(overlay[it.id]) && overlay[it.id] >= 1) {
                  it.mutexGroup = overlay[it.id];
                } else if (Number.isInteger(seedMap[it.id])) {
                  it.mutexGroup = seedMap[it.id];
                } else if (grp.mode === 'multi') {
                  it.mutexGroup = seq;
                  seq += 1;
                } else {
                  it.mutexGroup = groupStart;
                }
              }
              if (Number.isInteger(it.mutexGroup) && it.mutexGroup >= nextGroupSlot) {
                nextGroupSlot = it.mutexGroup + 1;
              }
              hydrateOgs(it.optionGroups);
            });
            nextGroupSlot = Math.max(nextGroupSlot, seq + (grp.mode === 'multi' ? 0 : 1));
          });
        });
      });
      syncServiceDerivedModes(svc);
    });

    return catalog;
  }

  /**
   * 公共脱敏目录构建（前后端同构，供 GET /api/catalog 与 SSR window.__JH_CATALOG__ 直接调用）：
   *   1. 彻底过滤所有 enabled === false 的已下架节点；
   *   2. 在每个父级作用域内，将商家设置的数字 mutexGroup 映射为无数字匿名组键（mx_a / mx_b / ...）
   *      并删除原始 mutexGroup 数字字段，确保 C 端绝不暴露后台互斥序号。
   */
  function buildPublicCatalog(rawCatalog) {
    const cloned = hydrateCatalogMutexGroups(deepClone(rawCatalog || createDefaultCatalog()), {});

    const stripOptionGroups = (optionGroups) => {
      const enabledGroups = (optionGroups || []).filter((og) => og.enabled !== false);
      const tokenMap = new Map();
      const mapToken = (mg) => {
        const key = normalizeMutexGroup(mg, 1);
        if (!tokenMap.has(key)) tokenMap.set(key, indexToAlphaToken(tokenMap.size));
        return tokenMap.get(key);
      };

      const out = enabledGroups.map((og) => {
        const ogMg = normalizeMutexGroup(og.mutexGroup, 1);
        const ogToken = mapToken(ogMg);
        const opts = (og.options || [])
          .filter((o) => o.enabled !== false)
          .map((o) => {
            const copy = { ...o };
            const optMg = normalizeMutexGroup(o.mutexGroup !== undefined ? o.mutexGroup : ogMg, ogMg);
            copy.mutexToken = mapToken(optMg);
            delete copy.mutexGroup;
            return copy;
          });
        const ogCopy = { ...og, mutexToken: ogToken, options: opts };
        delete ogCopy.mutexGroup;
        return ogCopy;
      }).filter((og) => og.options.length > 0);

      syncOptionGroupsDerivedModes(out);
      return out;
    };

    const services = (cloned.services || [])
      .filter((s) => s.enabled !== false)
      .map((svc) => {
        const sections = (svc.sections || [])
          .filter((sec) => sec.enabled !== false)
          .map((sec) => {
            const parts = (sec.parts || [])
              .filter((p) => p.enabled !== false)
              .map((part) => {
                const pCopy = { ...part };
                if (pCopy.standard && pCopy.standard.exists && pCopy.standard.item && pCopy.standard.item.enabled !== false) {
                  pCopy.standard = {
                    ...pCopy.standard,
                    item: {
                      ...pCopy.standard.item,
                      optionGroups: stripOptionGroups(pCopy.standard.item.optionGroups)
                    }
                  };
                } else {
                  pCopy.standard = {
                    exists: false,
                    emptyLabel: (pCopy.standard && pCopy.standard.emptyLabel) || '按需加购',
                    item: null
                  };
                }

                // 在 L3 part 父级下统一映射所有上架 L4 加配项的匿名互斥组键
                const partTokenMap = new Map();
                const mapPartToken = (mg) => {
                  const key = normalizeMutexGroup(mg, 1);
                  if (!partTokenMap.has(key)) partTokenMap.set(key, indexToAlphaToken(partTokenMap.size));
                  return partTokenMap.get(key);
                };

                if (pCopy.hasAddons === false) {
                  pCopy.addonGroups = [];
                } else {
                  pCopy.addonGroups = (pCopy.addonGroups || [])
                    .filter((grp) => grp.enabled !== false)
                    .map((grp) => {
                      const items = (grp.items || [])
                        .filter((it) => it.enabled !== false)
                        .map((it) => {
                          const itCopy = {
                            ...it,
                            mutexToken: mapPartToken(it.mutexGroup),
                            optionGroups: stripOptionGroups(it.optionGroups)
                          };
                          delete itCopy.mutexGroup;
                          return itCopy;
                        });
                      return { ...grp, items };
                    })
                    .filter((grp) => grp.items.length > 0);
                }
                return pCopy;
              });
            return { ...sec, parts };
          });
        const nextSvc = { ...svc, sections };
        syncServiceDerivedModes(nextSvc);
        return nextSvc;
      });

    return {
      version: cloned.version || 2,
      revision: cloned.revision || 'seed-v2.1',
      updatedAt: cloned.updatedAt || new Date().toISOString(),
      services
    };
  }

  // ============================================================================
  // 后台互斥序号读取（直接读取各节点 mutexGroup；下架节点保留原序号，前台隐藏不参与有效互斥）
  // ============================================================================
  function collectOptionGroupNumbers(optionGroups, maps) {
    (optionGroups || []).forEach((og, ogIdx) => {
      const ogSaved = normalizeMutexGroup(og.mutexGroup, ogIdx + 1);
      maps.optGroupSavedNum.set(og.id, ogSaved);
      if (og.enabled === false) {
        maps.optGroupNum.set(og.id, null);
        (og.options || []).forEach((o) => {
          const oSaved = normalizeMutexGroup(o.mutexGroup !== undefined ? o.mutexGroup : ogSaved, ogSaved);
          maps.optSavedNum.set(o.id, oSaved);
          maps.optNum.set(o.id, null);
        });
        return;
      }
      const activeSet = new Set();
      (og.options || []).forEach((o) => {
        const oSaved = normalizeMutexGroup(o.mutexGroup !== undefined ? o.mutexGroup : ogSaved, ogSaved);
        maps.optSavedNum.set(o.id, oSaved);
        if (o.enabled === false) {
          maps.optNum.set(o.id, null);
        } else {
          maps.optNum.set(o.id, oSaved);
          activeSet.add(oSaved);
        }
      });
      const groups = Array.from(activeSet).sort((a, b) => a - b);
      if (!groups.length) {
        maps.optGroupNum.set(og.id, { num: ogSaved, groups: [ogSaved], mode: 'single' });
      } else if (groups.length === 1) {
        maps.optGroupNum.set(og.id, { num: groups[0], groups, mode: 'single' });
      } else {
        maps.optGroupNum.set(og.id, { from: groups[0], to: groups[groups.length - 1], groups, mode: 'multi' });
      }
    });
  }

  function computeServiceNumbers(service) {
    const maps = {
      addonGroupNum: new Map(),    // addonGroupId -> { num?, groups: number[], mode } | null
      itemNum: new Map(),          // itemId -> number | null (上架中返回 mutexGroup，下架返回 null)
      itemSavedNum: new Map(),     // itemId -> number (含已下架节点保留的原 mutexGroup)
      optGroupNum: new Map(),      // optGroupId -> { num?, groups: number[], mode } | null
      optGroupSavedNum: new Map(), // optGroupId -> number
      optNum: new Map(),           // optionId -> number | null
      optSavedNum: new Map()       // optionId -> number
    };
    if (!service || !Array.isArray(service.sections)) return maps;

    service.sections.forEach((sec) => {
      (sec.parts || []).forEach((part) => {
        if (part.standard && part.standard.exists && part.standard.item) {
          collectOptionGroupNumbers(part.standard.item.optionGroups, maps);
        }
        const groups = part.hasAddons === false ? [] : (part.addonGroups || []);
        groups.forEach((grp, gIdx) => {
          const grpActiveSet = new Set();
          (grp.items || []).forEach((it, iIdx) => {
            const fallback = grp.mode === 'multi' ? (iIdx + 1) : (gIdx + 1);
            const saved = normalizeMutexGroup(it.mutexGroup, fallback);
            maps.itemSavedNum.set(it.id, saved);
            if (grp.enabled === false || it.enabled === false) {
              maps.itemNum.set(it.id, null);
            } else {
              maps.itemNum.set(it.id, saved);
              grpActiveSet.add(saved);
            }
            collectOptionGroupNumbers(it.optionGroups, maps);
          });
          if (grp.enabled === false) {
            maps.addonGroupNum.set(grp.id, null);
          } else {
            const arr = Array.from(grpActiveSet).sort((a, b) => a - b);
            if (!arr.length) maps.addonGroupNum.set(grp.id, null);
            else if (arr.length === 1) maps.addonGroupNum.set(grp.id, { num: arr[0], groups: arr, mode: 'single' });
            else maps.addonGroupNum.set(grp.id, { from: arr[0], to: arr[arr.length - 1], groups: arr, mode: 'multi' });
          }
        });
      });
    });

    return maps;
  }

  // ============================================================================
  // 动态价格解析（兼容基础 PRICE_TABLES + 任意后台新增配件价格）
  // ============================================================================
  function resolveBasePrice(service, prices = {}) {
    if (!service) return 0;
    if (service.basePriceKey && prices && Number.isFinite(Number(prices[service.basePriceKey]))) {
      return Math.max(0, Math.round(Number(prices[service.basePriceKey])));
    }
    return Math.max(0, Math.round(Number(service.basePrice) || 0));
  }

  function resolveNodePrice(node, prices = {}) {
    if (!node) return 0;
    if (node.isSelf) return 0;
    if (node.priceKey && prices && Number.isFinite(Number(prices[node.priceKey]))) {
      return Math.max(0, Math.round(Number(prices[node.priceKey])));
    }
    if (Number.isFinite(Number(node.defaultPrice))) {
      return Math.max(0, Math.round(Number(node.defaultPrice)));
    }
    return 0;
  }

  /** 通用读取：无论单选字符串还是多选数组，一律返回匹配到的上架选项数组 */
  function getSelectedOptionsList(og, bucket) {
    if (!og || !bucket) return [];
    const raw = bucket[og.id];
    const enabledOpts = (og.options || []).filter((o) => o.enabled !== false);
    if (Array.isArray(raw)) {
      return enabledOpts.filter((o) => raw.includes(o.label));
    }
    if (typeof raw === 'string' && raw) {
      const hit = enabledOpts.find((o) => o.label === raw);
      return hit ? [hit] : [];
    }
    return [];
  }

  function getSelectedOptionForGroup(og, bucket) {
    if (!og || !bucket) return null;
    const list = getSelectedOptionsList(og, bucket);
    if (og.mode === 'multi' || list.length > 1) {
      return list;
    }
    return list[0] || null;
  }

  function getAddonItemEffectivePrice(item, addonOptBucket, prices) {
    if (!item || item.isSelf) return 0;
    if (item.pricingMode === 'by_option_tier') {
      const enabledGroups = (item.optionGroups || []).filter((g) => g.enabled !== false);
      let matchedTotal = 0;
      let matchedAny = false;
      for (const og of enabledGroups) {
        const list = getSelectedOptionsList(og, addonOptBucket);
        if (list.length > 0) {
          matchedAny = true;
          matchedTotal += resolveNodePrice(og, prices);
        }
      }
      if (matchedAny) return matchedTotal;
      // 未选色时返回第一个有效价档的参考价
      return enabledGroups[0] ? resolveNodePrice(enabledGroups[0], prices) : resolveNodePrice(item, prices);
    }
    const unitPrice = resolveNodePrice(item, prices);
    let mult = 1;
    (item.optionGroups || []).filter((g) => g.enabled !== false).forEach((og) => {
      const list = getSelectedOptionsList(og, addonOptBucket);
      list.forEach((sel) => {
        if (sel && Number(sel.priceMult) > mult) {
          mult = Number(sel.priceMult);
        }
      });
    });
    return unitPrice * mult;
  }

  // ============================================================================
  // 默认选配状态构建 & 动态互斥校验 / 计价 / BOM 拆解
  // ============================================================================
  function createDefaultState(service) {
    const st = {
      v: 2,
      serviceType: (service && service.id) || 'ps4_mod',
      std: {},
      addons: {},
      addonOpts: {},
      notes: {}
    };
    if (!service || !Array.isArray(service.sections)) return st;
    service.sections.filter((s) => s.enabled !== false).forEach((sec) => {
      (sec.parts || []).filter((p) => p.enabled !== false).forEach((part) => {
        if (part.standard && part.standard.exists && part.standard.item && part.standard.item.enabled !== false) {
          const item = part.standard.item;
          const bucket = {};
          const chosenMutexKeys = new Set();
          (item.optionGroups || []).filter((og) => og.enabled !== false).forEach((og) => {
            const enabledOpts = (og.options || []).filter((o) => o.enabled !== false);
            if (!og.required || !enabledOpts.length) return;
            const defOpt = enabledOpts.find((o) => o.label === og.defaultOption) || enabledOpts[0];
            const mKey = getEffectiveMutexKey(defOpt, getEffectiveMutexKey(og, 1));
            if (chosenMutexKeys.has(mKey)) return;
            bucket[og.id] = defOpt.label;
            chosenMutexKeys.add(mKey);
          });
          if (Object.keys(bucket).length) st.std[part.id] = bucket;
        }
      });
    });
    return st;
  }

  function ensureDynState(raw, service) {
    const base = {
      v: 2,
      serviceType: (service && service.id) || 'ps4_mod',
      std: {},
      addons: {},
      addonOpts: {},
      notes: {}
    };
    if (!raw || typeof raw !== 'object') return createDefaultState(service);
    if (raw.v === 2) {
      base.serviceType = raw.serviceType || base.serviceType;
      base.std = raw.std && typeof raw.std === 'object' ? deepClone(raw.std) : {};
      base.addons = raw.addons && typeof raw.addons === 'object' ? deepClone(raw.addons) : {};
      base.addonOpts = raw.addonOpts && typeof raw.addonOpts === 'object' ? deepClone(raw.addonOpts) : {};
      base.notes = raw.notes && typeof raw.notes === 'object' ? deepClone(raw.notes) : {};
      return base;
    }
    return legacyToDynamicState(raw, service);
  }

  /**
   * 将已有选配状态与当前最新上架目录对齐（用于目录动态更新 / 配件或颜色软下架后自动清理已失效选择，避免前端残留死锁）：
   *   返回 { state, pruned: string[] }
   */
  function reconcileStateWithService(service, rawState) {
    const st = ensureDynState(rawState, service);
    const pruned = [];
    if (!service || !Array.isArray(service.sections)) return { state: st, pruned };

    const validPartIds = new Set();
    const validGrpMap = new Map();
    const validAddonItemMap = new Map();

    service.sections.filter((s) => s.enabled !== false).forEach((sec) => {
      (sec.parts || []).filter((p) => p.enabled !== false).forEach((part) => {
        validPartIds.add(part.id);
        if (part.hasAddons !== false) {
          (part.addonGroups || []).filter((g) => g.enabled !== false).forEach((grp) => {
            validGrpMap.set(grp.id, { part, grp });
            (grp.items || []).filter((it) => it.enabled !== false).forEach((it) => {
              validAddonItemMap.set(it.id, it);
            });
          });
        }
      });
    });

    const cleanOptBucket = (optionGroups, bucket, ownerLabel) => {
      if (!bucket || typeof bucket !== 'object') return {};
      const ogMap = new Map((optionGroups || []).filter((g) => g.enabled !== false).map((g) => [g.id, g]));
      const nextBucket = {};
      for (const [ogId, rawVal] of Object.entries(bucket)) {
        const og = ogMap.get(ogId);
        const vals = Array.isArray(rawVal) ? rawVal : (rawVal ? [rawVal] : []);
        if (!vals.length) continue;
        if (!og) {
          pruned.push(ownerLabel);
          continue;
        }
        const enabledLabels = new Set((og.options || []).filter((o) => o.enabled !== false).map((o) => o.label));
        const kept = vals.filter((lbl) => {
          const ok = enabledLabels.has(lbl);
          if (!ok) pruned.push(`${ownerLabel}·${lbl}`);
          return ok;
        });
        if (kept.length === 1) nextBucket[ogId] = kept[0];
        else if (kept.length > 1) nextBucket[ogId] = kept;
      }
      return nextBucket;
    };

    // 1. 清理已下架的加配组与加配项
    const nextAddons = {};
    for (const [grpId, rawSel] of Object.entries(st.addons || {})) {
      const hit = validGrpMap.get(grpId);
      const ids = Array.isArray(rawSel) ? rawSel.filter(Boolean) : (rawSel ? [rawSel] : []);
      if (!ids.length) continue;
      if (!hit) {
        pruned.push(grpId);
        continue;
      }
      const { grp } = hit;
      const enabledItemIds = new Set((grp.items || []).filter((it) => it.enabled !== false).map((it) => it.id));
      const kept = ids.filter((id) => {
        const ok = enabledItemIds.has(id);
        if (!ok) pruned.push(id);
        return ok;
      });
      if (kept.length === 1) nextAddons[grpId] = kept[0];
      else if (kept.length > 1) nextAddons[grpId] = kept;
      else nextAddons[grpId] = grp.mode === 'multi' ? [] : '';
    }
    st.addons = nextAddons;

    // 2. 清理已选加配项的下属选项，并为必选组补齐有效默认值
    const selectedItemIds = new Set();
    Object.values(st.addons).forEach((v) => {
      if (Array.isArray(v)) v.forEach((x) => x && selectedItemIds.add(x));
      else if (v) selectedItemIds.add(v);
    });
    const nextAddonOpts = {};
    selectedItemIds.forEach((itemId) => {
      const it = validAddonItemMap.get(itemId);
      if (!it) return;
      const cleaned = cleanOptBucket(it.optionGroups, st.addonOpts && st.addonOpts[itemId], it.name);
      const enabledOgs = (it.optionGroups || []).filter((g) => g.enabled !== false);
      const occupiedKeys = new Set();
      enabledOgs.forEach((og) => {
        const ogKey = getEffectiveMutexKey(og, 1);
        getSelectedOptionsList(og, cleaned).forEach((o) => occupiedKeys.add(getEffectiveMutexKey(o, ogKey)));
      });
      enabledOgs.forEach((og) => {
        if (!og.required) return;
        const enabledOpts = (og.options || []).filter((o) => o.enabled !== false);
        if (!enabledOpts.length || getSelectedOptionsList(og, cleaned).length > 0) return;
        const ogKey = getEffectiveMutexKey(og, 1);
        const defOpt = enabledOpts.find((o) => o.label === og.defaultOption) || enabledOpts[0];
        const defKey = getEffectiveMutexKey(defOpt, ogKey);
        if (occupiedKeys.has(defKey)) return;
        cleaned[og.id] = defOpt.label;
        occupiedKeys.add(defKey);
      });
      if (Object.keys(cleaned).length) nextAddonOpts[itemId] = cleaned;
    });
    st.addonOpts = nextAddonOpts;

    // 3. 清理标配项下属选项，并为生效必选组自动补齐有效默认值
    const nextStd = {};
    service.sections.filter((s) => s.enabled !== false).forEach((sec) => {
      (sec.parts || []).filter((p) => p.enabled !== false).forEach((part) => {
        const stdExists = Boolean(part.standard && part.standard.exists && part.standard.item && part.standard.item.enabled !== false);
        if (!stdExists) {
          if (st.std && st.std[part.id] && Object.keys(st.std[part.id]).length) pruned.push(part.name);
          return;
        }
        const stdItem = part.standard.item;
        const cleaned = cleanOptBucket(stdItem.optionGroups, st.std && st.std[part.id], `${part.name}·${stdItem.name}`);
        const enabledOgs = (stdItem.optionGroups || []).filter((g) => g.enabled !== false);
        const occupiedKeys = new Set();
        enabledOgs.forEach((og) => {
          const ogKey = getEffectiveMutexKey(og, 1);
          getSelectedOptionsList(og, cleaned).forEach((o) => occupiedKeys.add(getEffectiveMutexKey(o, ogKey)));
        });
        enabledOgs.forEach((og) => {
          if (!og.required) return;
          const enabledOpts = (og.options || []).filter((o) => o.enabled !== false);
          if (!enabledOpts.length || getSelectedOptionsList(og, cleaned).length > 0) return;
          const ogKey = getEffectiveMutexKey(og, 1);
          const defOpt = enabledOpts.find((o) => o.label === og.defaultOption) || enabledOpts[0];
          const defKey = getEffectiveMutexKey(defOpt, ogKey);
          if (occupiedKeys.has(defKey)) return;
          cleaned[og.id] = defOpt.label;
          occupiedKeys.add(defKey);
        });
        if (Object.keys(cleaned).length) nextStd[part.id] = cleaned;
      });
    });
    for (const partId of Object.keys(st.std || {})) {
      if (!validPartIds.has(partId) && st.std[partId] && Object.keys(st.std[partId]).length) {
        pruned.push(partId);
      }
    }
    st.std = nextStd;

    return { state: st, pruned: [...new Set(pruned)] };
  }

  /** 通用读取：兼容单选字符串与多选数组 */
  function getSelectedAddonIds(grp, dynState) {
    const raw = dynState && dynState.addons ? dynState.addons[grp.id] : null;
    if (Array.isArray(raw)) {
      return [...new Set(raw.filter((x) => typeof x === 'string' && x))];
    }
    return typeof raw === 'string' && raw ? [raw] : [];
  }

  function isPartStandardOverridden(part, dynState) {
    if (!part || part.hasAddons === false) return false;
    for (const grp of (part.addonGroups || [])) {
      if (grp.enabled === false) continue;
      const selIds = getSelectedAddonIds(grp, dynState);
      for (const id of selIds) {
        const it = (grp.items || []).find((x) => x.id === id && x.enabled !== false);
        if (!it) continue;
        const rel = it.relation || grp.relation || 'replace';
        if (isReplaceRelation(rel)) return true;
      }
    }
    return false;
  }

  /**
   * 全层级互斥序号强校验（前后端同构，供服务端下单/改单直接返回 400 INVALID_OPTION）：
   *   同一父级下，任意相同互斥序号（mutexGroup / mutexToken）最多只能选中 1 个上架项/选项。
   */
  function validateMutexConstraints(service, rawState) {
    const st = ensureDynState(rawState, service);
    if (!service || !Array.isArray(service.sections)) return { ok: true };

    const checkItemOptionMutex = (item, bucket, fieldDomId) => {
      if (!item || !bucket) return null;
      const seen = new Map(); // mutexKey -> { og, opt }
      const enabledGroups = (item.optionGroups || []).filter((g) => g.enabled !== false);
      for (const og of enabledGroups) {
        const ogKey = getEffectiveMutexKey(og, 1);
        const list = getSelectedOptionsList(og, bucket);
        for (const opt of list) {
          const mKey = getEffectiveMutexKey(opt, ogKey);
          if (seen.has(mKey)) {
            const prev = seen.get(mKey);
            return {
              ok: false,
              code: 'INVALID_OPTION',
              field: fieldDomId,
              error: `「${item.name}」中「${prev.opt.label}」与「${opt.label}」为互斥选项，不能同时选择`
            };
          }
          seen.set(mKey, { og, opt });
        }
      }
      return null;
    };

    for (const sec of service.sections) {
      if (sec.enabled === false) continue;
      for (const part of (sec.parts || [])) {
        if (part.enabled === false) continue;
        const fieldDomId = part.domId || part.id;

        // 1. 同一 L3 部件下，所有上架加配项按互斥键校验（同号最多选 1 项）
        const seenAddonMutex = new Map(); // mutexKey -> item
        const groups = part.hasAddons === false ? [] : (part.addonGroups || []).filter((g) => g.enabled !== false);
        for (const grp of groups) {
          const ids = getSelectedAddonIds(grp, st);
          for (const id of ids) {
            const it = (grp.items || []).find((x) => x.id === id && x.enabled !== false);
            if (!it) continue;
            const mKey = getEffectiveMutexKey(it, 1);
            if (seenAddonMutex.has(mKey)) {
              const prev = seenAddonMutex.get(mKey);
              return {
                ok: false,
                code: 'INVALID_OPTION',
                field: fieldDomId,
                error: `「${part.name}」中「${prev.name}」与「${it.name}」互斥，不能同时选择`
              };
            }
            seenAddonMutex.set(mKey, it);
            const optErr = checkItemOptionMutex(it, st.addonOpts && st.addonOpts[it.id], fieldDomId);
            if (optErr) return optErr;
          }
        }

        // 2. 标配项的下属选项互斥校验（未被替换时）
        if (part.standard && part.standard.exists && part.standard.item && part.standard.item.enabled !== false) {
          if (!isPartStandardOverridden(part, st)) {
            const stdErr = checkItemOptionMutex(part.standard.item, st.std && st.std[part.id], fieldDomId);
            if (stdErr) return stdErr;
          }
        }
      }
    }

    return { ok: true };
  }

  /**
   * 100% 目录驱动的计价、校验、板块预览统计与配置单生成
   */
  function evaluateService(service, rawState, prices = {}) {
    const st = ensureDynState(rawState, service);
    const P = prices || {};
    const basePrice = resolveBasePrice(service, P);
    const addons = [];
    const freeAddons = [];
    const selfItems = [];
    const errors = [];
    const lines = [];
    const sectionStats = {};

    const mutexCheck = validateMutexConstraints(service, st);
    if (!mutexCheck.ok) {
      errors.push({ field: mutexCheck.field || '', msg: mutexCheck.error, code: mutexCheck.code });
    }

    const addCost = (label, price, secId) => {
      if (price > 0) {
        addons.push({ label, price, tag: `+¥${price}`, secId });
      } else if (price === 0) {
        freeAddons.push({ label, price: 0, tag: '限时免费', secId });
      }
    };

    const validateOptionGroups = (optionGroups, bucket, ownerLabel, fieldDomId) => {
      const enabledGroups = (optionGroups || []).filter((g) => g.enabled !== false);
      const chosenLabels = [];
      const selectedMutexKeys = new Set();
      const mutexKeyGroupCount = new Map();
      let chosenTierGroup = null;
      let missing = false;

      // 统计跨组共享的互斥键（如 类肤壳 经典四色 & 撞色四色 同设序号 1）
      enabledGroups.forEach((og) => {
        const ogKey = getEffectiveMutexKey(og, 1);
        const enabledOpts = (og.options || []).filter((o) => o.enabled !== false);
        const groupKeys = new Set(enabledOpts.map((o) => getEffectiveMutexKey(o, ogKey)));
        groupKeys.forEach((k) => mutexKeyGroupCount.set(k, (mutexKeyGroupCount.get(k) || 0) + 1));

        const list = getSelectedOptionsList(og, bucket);
        list.forEach((opt) => {
          selectedMutexKeys.add(getEffectiveMutexKey(opt, ogKey));
        });
        if (list.length > 0) {
          chosenLabels.push(list.map((o) => o.label).join(' / '));
          if (!chosenTierGroup && og.priceKey) chosenTierGroup = og;
        }
      });

      const reportedCrossMutex = new Set();
      enabledGroups.forEach((og) => {
        if (!og.required) return;
        const enabledOpts = (og.options || []).filter((o) => o.enabled !== false);
        if (!enabledOpts.length) return;
        const list = getSelectedOptionsList(og, bucket);
        if (list.length > 0) return;

        const ogKey = getEffectiveMutexKey(og, 1);
        const groupKeys = [...new Set(enabledOpts.map((o) => getEffectiveMutexKey(o, ogKey)))];
        if (groupKeys.length === 1 && (mutexKeyGroupCount.get(groupKeys[0]) || 0) >= 2) {
          // 跨分组同号互斥（如 类肤壳 经典四色/撞色四色）：任一分组已选即满足必选
          if (selectedMutexKeys.has(groupKeys[0])) return;
          if (!reportedCrossMutex.has(groupKeys[0])) {
            reportedCrossMutex.add(groupKeys[0]);
            missing = true;
            errors.push({ field: fieldDomId, msg: `请选择「${ownerLabel}」的规格选项` });
          }
          return;
        }

        missing = true;
        errors.push({ field: fieldDomId, msg: `请选择「${ownerLabel} · ${og.name}」` });
      });

      return { chosenLabels, chosenTierGroup, missing };
    };

    (service && service.sections ? service.sections : []).filter((s) => s.enabled !== false).forEach((sec) => {
      const secLineItems = [];
      let secDelta = 0;
      let secHasAddon = false;
      let secHasSelf = false;
      let secHasFree = false;
      const l3PartsSummary = [];

      (sec.parts || []).filter((p) => p.enabled !== false).forEach((part) => {
        const fieldDomId = part.domId || part.id;
        const overridden = isPartStandardOverridden(part, st);
        const stdExists = Boolean(part.standard && part.standard.exists && part.standard.item && part.standard.item.enabled !== false);
        const stdItem = stdExists ? part.standard.item : null;

        let partUpgraded = false;
        let partHasSelf = false;
        let partHasFree = false;

        // 1. 收集选中的加配项
        const selectedAddons = [];
        const groups = part.hasAddons === false ? [] : (part.addonGroups || []).filter((g) => g.enabled !== false);
        groups.forEach((grp) => {
          const ids = getSelectedAddonIds(grp, st);
          ids.forEach((id) => {
            const it = (grp.items || []).find((x) => x.id === id);
            if (!it || it.enabled === false) return; // 已下架自动忽略
            selectedAddons.push({ grp, item: it, relation: it.relation || grp.relation || 'replace' });
          });
        });

        // 2. 处理标配区（未被替换且存在时）
        let stdPrefixText = '';
        if (stdExists && !overridden) {
          const stdBucket = (st.std && st.std[part.id]) || {};
          const { chosenLabels } = validateOptionGroups(stdItem.optionGroups, stdBucket, `${part.name} · ${stdItem.name}`, fieldDomId);
          const optText = chosenLabels.length ? ` - ${chosenLabels.join(' / ')}` : '';
          stdPrefixText = `${stdItem.name}${optText}`;

          // 检查是否存在叠加在标配上的加配（如 减阻尼摇杆、特挑摇杆、功能键多选）
          const stackOnStd = selectedAddons.filter((a) => isAppendRelation(a.relation) && !a.item.linePartLabel);
          if (stackOnStd.length === 0) {
            secLineItems.push({
              part: part.name,
              partId: part.id,
              text: `${stdPrefixText}（标配）`,
              price: 0
            });
          }
        }

        // 3. 处理加配项（兼容单选替换、多选叠加、以及「替换 + 叠加」混合如 减阻尼 + 动感定制紫）
        const stackedSimple = selectedAddons.filter((a) => isAppendRelation(a.relation) && !a.item.linePartLabel && stdExists && !overridden);
        const otherAddons = selectedAddons
          .filter((a) => !stackedSimple.includes(a))
          // 若同一部件既有 replace（如 动感定制紫）又有 append（如 减阻尼），主替换项排前展示更清晰
          .sort((a, b) => (isReplaceRelation(a.relation) ? 0 : 1) - (isReplaceRelation(b.relation) ? 0 : 1));

        if (stackedSimple.length > 0) {
          partUpgraded = true;
          secHasAddon = true;
          const names = [];
          let sumP = 0;
          let anyFree = false;
          stackedSimple.forEach(({ item }) => {
            const bucket = (st.addonOpts && st.addonOpts[item.id]) || {};
            const { chosenLabels } = validateOptionGroups(item.optionGroups, bucket, item.name, fieldDomId);
            const p = getAddonItemEffectivePrice(item, bucket, P);
            sumP += p;
            if (p === 0 && !item.isSelf) {
              anyFree = true;
              partHasFree = true;
              secHasFree = true;
            }
            secDelta += p;
            const note = item.hasNote ? cleanStr((st.notes && st.notes[item.id]) || '', 30) : '';
            const subStr = chosenLabels.length ? ` [${chosenLabels.join(' / ')}]` : '';
            const hintStr = item.subHint && !item.subHint.includes('默认') ? `(${item.subHint})` : '';
            const noteStr = note ? `（${note}）` : '';
            names.push(`${item.name}${hintStr}${subStr}${noteStr}`);
            addCost(`${part.name}：${item.name}${chosenLabels.length ? `(${chosenLabels.join('/')})` : ''}`, p, sec.id);
          });
          secLineItems.push({
            part: part.name,
            partId: part.id,
            text: `${stdPrefixText} + ${names.join(' + ')}`,
            price: sumP,
            ...(sumP === 0 && anyFree ? { isFreeAddon: true } : {})
          });
        }

        otherAddons.forEach(({ item }) => {
          partUpgraded = true;
          secHasAddon = true;
          const bucket = (st.addonOpts && st.addonOpts[item.id]) || {};
          const { chosenLabels } = validateOptionGroups(item.optionGroups, bucket, item.name, fieldDomId);
          const note = item.hasNote ? cleanStr((st.notes && st.notes[item.id]) || '', 30) : '';
          const partLabel = item.linePartLabel || part.name;

          if (item.isSelf) {
            partHasSelf = true;
            secHasSelf = true;
            selfItems.push(item.name);
            secLineItems.push({
              part: partLabel,
              partId: part.id,
              itemId: item.id,
              text: `${item.name}（自购）${note ? `（${note}）` : ''}`,
              price: 0,
              isSelf: true
            });
            return;
          }

          const p = getAddonItemEffectivePrice(item, bucket, P);
          secDelta += p;
          if (p === 0) {
            partHasFree = true;
            secHasFree = true;
          }
          const tagPrefix = item.tag && !item.name.startsWith(item.tag) ? `${item.tag}：` : '';
          const optPart = chosenLabels.length ? ` - ${chosenLabels.join(' / ')}` : '';
          const notePart = note ? `（${note}）` : '';
          const subPart = (item.subHint && (item.subHint.includes('自备') || item.subHint.includes('四背') || item.subHint.includes('%')))
            ? `（${item.subHint}）`
            : '';
          secLineItems.push({
            part: partLabel,
            partId: part.id,
            itemId: item.id,
            text: `${tagPrefix}${item.name}${subPart}${optPart}${notePart}`,
            price: p,
            ...(p === 0 ? { isFreeAddon: true } : {})
          });
          addCost(`${partLabel}：${item.name}${chosenLabels.length ? `(${chosenLabels.join('/')})` : ''}`, p, sec.id);
        });

        l3PartsSummary.push({
          id: part.id,
          name: part.name,
          upgraded: partUpgraded,
          hasSelf: partHasSelf,
          hasFree: partHasFree
        });
      });

      if (secLineItems.length > 0) {
        lines.push({ group: sec.title, secId: sec.id, items: secLineItems });
      }

      let status = sec.optionalSection ? 'optional' : 'standard';
      let statusLabel = sec.optionalSection ? '可选' : '标配';
      if (secHasAddon) {
        if (secDelta > 0 || secHasFree) {
          status = 'addon';
          statusLabel = '加配';
        } else if (secHasSelf) {
          status = 'self';
          statusLabel = '自购';
        } else {
          status = 'addon';
          statusLabel = '加配';
        }
      }

      sectionStats[sec.id] = {
        secId: sec.id,
        domId: sec.domId || sec.id,
        title: sec.title,
        shortTitle: sec.shortTitle || sec.navTitle || sec.title,
        delta: secDelta,
        status,
        statusLabel,
        hasAddon: secHasAddon,
        hasSelf: secHasSelf,
        hasFree: secHasFree,
        l3Parts: l3PartsSummary
      };
    });

    const addonTotal = addons.reduce((s, a) => s + a.price, 0);
    const totalPrice = basePrice + addonTotal;
    const selectedCount = addons.length + freeAddons.length + selfItems.length;

    return {
      serviceType: (service && service.id) || 'ps4_mod',
      serviceName: (service && service.name) || 'PS4版型手柄改装',
      basePackageName: (service && service.basePackageName) || '基础套餐（2+2）',
      state: st,
      prices: { ...P },
      basePrice,
      addonTotal,
      totalPrice,
      addons,
      freeAddons,
      selfItems,
      selectedCount,
      lines,
      sectionStats,
      errors,
      valid: errors.length === 0
    };
  }

  /**
   * 100% 目录驱动的 BOM 拆解（新增颜色共用大类物料编码，备注自动展示颜色名；支持 替换+附加工艺 混合备注）
   */
  function buildBomService(service, rawState) {
    const st = ensureDynState(rawState, service);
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

    const resolveItemBom = (item, bucket, fallbackNote, extraNote) => {
      let code = item.bomCode || '';
      let qty = Number(item.bomQty) || 0;
      const optLabels = [];

      (item.optionGroups || []).filter((g) => g.enabled !== false).forEach((og) => {
        const list = getSelectedOptionsList(og, bucket);
        list.forEach((o) => {
          optLabels.push(o.label);
          if (o.bomCode) code = o.bomCode;
          else if (og.bomCode) code = og.bomCode;
          if (Number(o.bomQty) > 0) qty = Number(o.bomQty);
        });
      });

      if (!code) return;
      if (qty <= 0) qty = 1;
      const userNote = item.hasNote ? cleanStr((st.notes && st.notes[item.id]) || '', 30) : '';
      let note = '';
      if (extraNote) {
        note = extraNote;
      } else if (item.bomNotePrefix) {
        note = optLabels.length ? `${item.bomNotePrefix}(${optLabels.join('/')})` : item.bomNotePrefix;
      } else if (optLabels.length) {
        note = optLabels.join('/');
      } else if (userNote) {
        note = userNote;
      } else if (item.bomNote) {
        note = item.bomNote;
      } else {
        note = fallbackNote || item.name;
      }
      push(code, qty, note);
    };

    (service && service.sections ? service.sections : []).filter((s) => s.enabled !== false).forEach((sec) => {
      (sec.parts || []).filter((p) => p.enabled !== false).forEach((part) => {
        const overridden = isPartStandardOverridden(part, st);
        const stdExists = Boolean(part.standard && part.standard.exists && part.standard.item && part.standard.item.enabled !== false);
        const groups = part.hasAddons === false ? [] : (part.addonGroups || []).filter((g) => g.enabled !== false);

        // 收集 attachBomNotePrefix（如 减阻尼 / 特挑 附加到左侧标配摇杆或换装动感定制紫 BOM 备注）
        const attachedNotes = [];
        const selectedAddons = [];
        groups.forEach((grp) => {
          getSelectedAddonIds(grp, st).forEach((id) => {
            const it = (grp.items || []).find((x) => x.id === id && x.enabled !== false);
            if (!it) return;
            selectedAddons.push({ item: it, relation: it.relation || grp.relation || 'replace' });
            if (it.attachBomNotePrefix) {
              const b = (st.addonOpts && st.addonOpts[it.id]) || {};
              const lbls = [];
              (it.optionGroups || []).forEach((og) => {
                getSelectedOptionsList(og, b).forEach((s) => lbls.push(s.label));
              });
              attachedNotes.push(`${it.attachBomNotePrefix}(${lbls.join('/') || '默认'})`);
            }
          });
        });

        let attachedConsumed = false;
        if (stdExists && !overridden) {
          const stdBucket = (st.std && st.std[part.id]) || {};
          resolveItemBom(part.standard.item, stdBucket, part.name, attachedNotes.join(' + '));
          attachedConsumed = true;
        }

        selectedAddons.forEach(({ item: it, relation }) => {
          if (it.isSelf || !it.bomCode) return;
          const b = (st.addonOpts && st.addonOpts[it.id]) || {};
          let extra = '';
          if (!attachedConsumed && attachedNotes.length > 0 && isReplaceRelation(relation)) {
            extra = attachedNotes.join(' + ');
            attachedConsumed = true;
          }
          resolveItemBom(it, b, part.name, extra);
        });
      });
    });

    return Array.from(map.values());
  }

  /**
   * 后台专属：带全层级互斥序号 [1]/[2] 的订单内部配置明细（绝不用于 C 端或对客复制）
   */
  function buildAdminNumberedSummary(service, rawState, prices = {}) {
    const st = ensureDynState(rawState, service);
    const nums = computeServiceNumbers(service);
    const rows = [];

    (service && service.sections ? service.sections : []).filter((s) => s.enabled !== false).forEach((sec) => {
      (sec.parts || []).filter((p) => p.enabled !== false).forEach((part) => {
        const overridden = isPartStandardOverridden(part, st);
        const stdExists = Boolean(part.standard && part.standard.exists && part.standard.item && part.standard.item.enabled !== false);

        if (stdExists && !overridden) {
          const stdItem = part.standard.item;
          const bucket = (st.std && st.std[part.id]) || {};
          const optBadges = [];
          (stdItem.optionGroups || []).filter((g) => g.enabled !== false).forEach((og) => {
            getSelectedOptionsList(og, bucket).forEach((o) => {
              const onum = nums.optNum.get(o.id) || nums.optSavedNum.get(o.id) || null;
              optBadges.push({ num: onum, text: o.label });
            });
          });
          rows.push({
            secTitle: sec.title,
            partName: part.name,
            kind: '标配',
            itemNum: null,
            itemName: stdItem.name,
            itemId: stdItem.id,
            partId: part.id,
            optBadges,
            price: 0
          });
        }

        const groups = part.hasAddons === false ? [] : (part.addonGroups || []).filter((g) => g.enabled !== false);
        groups.forEach((grp) => {
          getSelectedAddonIds(grp, st).forEach((id) => {
            const it = (grp.items || []).find((x) => x.id === id);
            if (!it) return;
            const bucket = (st.addonOpts && st.addonOpts[it.id]) || {};
            const optBadges = [];
            (it.optionGroups || []).filter((g) => g.enabled !== false).forEach((og) => {
              getSelectedOptionsList(og, bucket).forEach((o) => {
                const onum = nums.optNum.get(o.id) || nums.optSavedNum.get(o.id) || null;
                optBadges.push({ num: onum, text: o.label });
              });
            });
            const note = it.hasNote ? cleanStr((st.notes && st.notes[it.id]) || '', 30) : '';
            if (note) optBadges.push({ num: null, text: `备注:${note}` });
            rows.push({
              secTitle: sec.title,
              partName: part.name,
              kind: it.isSelf ? '自购' : '加配',
              itemNum: nums.itemNum.get(it.id) || nums.itemSavedNum.get(it.id) || null,
              itemName: it.name,
              itemId: it.id,
              partId: part.id,
              optBadges,
              price: it.isSelf ? 0 : getAddonItemEffectivePrice(it, bucket, prices),
              isSelf: Boolean(it.isSelf)
            });
          });
        });
      });
    });

    return rows;
  }

  // ============================================================================
  // 历史 28 字段 <-> v2 动态状态 双向无损适配
  // ============================================================================
  function legacyToDynamicState(rawLegacy, service) {
    const s = rawLegacy && typeof rawLegacy === 'object' ? rawLegacy : {};
    const st = createDefaultState(service);
    if (!service || service.id !== 'ps4_mod') return st;

    // 壳料
    if (s.shellUpgrade === 'color_skin') {
      if (s.shellType === '类肤壳') {
        st.addons.grp_shell_addon = 'item_shell_skin';
        if (s.shellSkinColor) {
          const is60 = ['橙', '青', '紫', '绿'].includes(s.shellSkinColor);
          st.addonOpts.item_shell_skin = is60
            ? { og_skin_60: s.shellSkinColor }
            : { og_skin_40: s.shellSkinColor };
        }
      } else {
        st.addons.grp_shell_addon = 'item_shell_oem';
        if (s.shellColorNote) st.notes.item_shell_oem = s.shellColorNote;
      }
    } else if (s.shellUpgrade === 'purple_clear') {
      st.addons.grp_shell_addon = 'item_shell_purple';
    } else if (s.shellUpgrade === 'custom_self') {
      st.addons.grp_shell_addon = 'item_shell_custom';
    }

    // 摇杆
    if (s.stickModel) st.std.part_stick = { og_stick_model: s.stickModel };
    if (s.stickUpgrade === 'low_damp') {
      st.addons.grp_stick_addon = 'item_stick_low';
      if (s.stickSide) st.addonOpts.item_stick_low = { og_low_damp_side: s.stickSide };
    } else if (s.stickUpgrade === 'cherry_pick') {
      st.addons.grp_stick_addon = 'item_stick_pick';
      if (s.stickSide) st.addonOpts.item_stick_pick = { og_pick_side: s.stickSide };
    } else if (s.stickUpgrade === 'dg_purple') {
      st.addons.grp_stick_addon = 'item_stick_purple';
    }

    // 摇杆帽
    if (s.capUpgrade) {
      st.addons.grp_cap_addon = 'item_cap_replace';
      if (s.capModel) st.addonOpts.item_cap_replace = { og_cap_model: s.capModel };
    }

    // 按键
    if (s.btnColor) st.std.part_btn = { og_btn_color: s.btnColor };
    if (s.btnUpgrade === 'uv_anti_wobble') {
      st.addons.grp_btn_addon = 'item_btn_uv';
      if (s.btnUvColor) st.addonOpts.item_btn_uv = { og_btn_uv_color: s.btnUvColor };
    } else if (s.btnUpgrade === 'custom_self') {
      st.addons.grp_btn_addon = 'item_btn_custom';
    }

    // 功能键
    if (Array.isArray(s.funcUpgrades) && s.funcUpgrades.length) {
      const fMap = { menu_sw: 'item_func_menu', touchpad_sw: 'item_func_tp_sw', touchpad_ic: 'item_func_tp_ic' };
      st.addons.grp_func_addon = s.funcUpgrades.map((k) => fMap[k]).filter(Boolean);
    }

    // 正八
    if (s.face8Switch) st.std.part_face8 = { og_face8_sw: s.face8Switch };

    // 肩键 & 扳机
    if (s.shoulderSwitch) st.std.part_shoulder = { og_shoulder_sw: s.shoulderSwitch };
    if (s.shoulderUpgrade) {
      st.addons.grp_shoulder_addon = 'item_shoulder_big';
      if (s.shoulderFeel) st.addonOpts.item_shoulder_big = { og_shoulder_feel: s.shoulderFeel };
    }
    if (s.triggerUpgrade) {
      st.addons.grp_trigger_addon = 'item_trigger_big';
      if (s.triggerFeel) st.addonOpts.item_trigger_big = { og_trigger_feel: s.triggerFeel };
    }

    // 小肩键
    if (s.miniShoulderColor) st.std.part_mini_shoulder = { og_ms_color: s.miniShoulderColor };
    if (s.miniShoulderUpgrade) st.addons.grp_ms_addon = 'item_ms_feiyi';

    // 背键
    st.std.part_back = {
      ...(st.std.part_back || {}),
      ...(s.backColor ? { og_back_color: s.backColor } : {}),
      ...(s.backShape ? { og_back_shape: s.backShape } : {})
    };
    if (s.backUpgrade === 'swap_sw') {
      st.addons.grp_back_swap = 'item_back_swap_sw';
      st.addonOpts.item_back_swap_sw = {
        ...(s.backUpColor ? { og_bup_color: s.backUpColor } : {}),
        ...(s.backUpShape ? { og_bup_shape: s.backUpShape } : {})
      };
    } else if (s.backUpgrade === 'swap_dse') {
      st.addons.grp_back_swap = 'item_back_swap_dse';
    } else if (s.backUpgrade === 'swap_xbox') {
      st.addons.grp_back_swap = 'item_back_swap_xbox';
    }
    if (s.backAdd === 'add_4055') {
      st.addons.grp_back_add = 'item_back_add_4055';
      st.addonOpts.item_back_add_4055 = {
        ...(s.backAddColor ? { og_badd4055_color: s.backAddColor } : {}),
        ...(s.backAddShape ? { og_badd4055_shape: s.backAddShape } : {})
      };
    } else if (s.backAdd === 'add_sw') {
      st.addons.grp_back_add = 'item_back_add_sw';
      st.addonOpts.item_back_add_sw = {
        ...(s.backAddColor ? { og_baddsw_color: s.backAddColor } : {}),
        ...(s.backAddShape ? { og_baddsw_shape: s.backAddShape } : {})
      };
    }

    // 配件
    if (Array.isArray(s.accessories) && s.accessories.length) {
      const aMap = { zilong_cable: 'item_acc_cable', controller_bag: 'item_acc_bag' };
      st.addons.grp_acc_addon = s.accessories.map((k) => aMap[k]).filter(Boolean);
    }

    return st;
  }

  function dynamicToLegacyState(dynState, service) {
    const st = ensureDynState(dynState, service);
    const out = {
      shellUpgrade: '',
      shellType: '',
      shellSkinColor: '',
      shellColorNote: '',
      stickModel: (st.std.part_stick && st.std.part_stick.og_stick_model) || 'js13pro',
      stickUpgrade: '',
      stickSide: '',
      capUpgrade: false,
      capModel: '',
      btnColor: (st.std.part_btn && st.std.part_btn.og_btn_color) || '黑',
      btnUpgrade: '',
      btnUvColor: '',
      funcUpgrades: [],
      face8Switch: (st.std.part_face8 && st.std.part_face8.og_face8_sw) || '小微动',
      shoulderSwitch: (st.std.part_shoulder && st.std.part_shoulder.og_shoulder_sw) || '小微动',
      shoulderUpgrade: false,
      shoulderFeel: '',
      triggerUpgrade: false,
      triggerFeel: '',
      miniShoulderColor: (st.std.part_mini_shoulder && st.std.part_mini_shoulder.og_ms_color) || '黑',
      miniShoulderUpgrade: false,
      backColor: (st.std.part_back && st.std.part_back.og_back_color) || '黑',
      backShape: (st.std.part_back && st.std.part_back.og_back_shape) || '刀片',
      backUpgrade: '',
      backUpColor: '',
      backUpShape: '',
      backAdd: '',
      backAddColor: '',
      backAddShape: '',
      accessories: []
    };

    const idsOf = (grpId) => {
      const raw = st.addons ? st.addons[grpId] : null;
      if (Array.isArray(raw)) return raw.filter(Boolean);
      return typeof raw === 'string' && raw ? [raw] : [];
    };
    const firstOpt = (bucket, ogId) => {
      const v = bucket && bucket[ogId];
      return Array.isArray(v) ? (v[0] || '') : (typeof v === 'string' ? v : '');
    };

    const shellIds = idsOf('grp_shell_addon');
    if (shellIds.includes('item_shell_oem')) {
      out.shellUpgrade = 'color_skin';
      out.shellType = '换色类原装';
      out.shellColorNote = (st.notes && st.notes.item_shell_oem) || '';
    } else if (shellIds.includes('item_shell_skin')) {
      out.shellUpgrade = 'color_skin';
      out.shellType = '类肤壳';
      const sk = (st.addonOpts && st.addonOpts.item_shell_skin) || {};
      out.shellSkinColor = firstOpt(sk, 'og_skin_40') || firstOpt(sk, 'og_skin_60') || '';
    } else if (shellIds.includes('item_shell_purple')) {
      out.shellUpgrade = 'purple_clear';
    } else if (shellIds.includes('item_shell_custom')) {
      out.shellUpgrade = 'custom_self';
    }

    const stickIds = idsOf('grp_stick_addon');
    if (stickIds.includes('item_stick_purple')) {
      out.stickUpgrade = 'dg_purple';
    } else if (stickIds.includes('item_stick_pick')) {
      out.stickUpgrade = 'cherry_pick';
      out.stickSide = firstOpt(st.addonOpts.item_stick_pick, 'og_pick_side');
    } else if (stickIds.includes('item_stick_low')) {
      out.stickUpgrade = 'low_damp';
      out.stickSide = firstOpt(st.addonOpts.item_stick_low, 'og_low_damp_side');
    }

    if (idsOf('grp_cap_addon').includes('item_cap_replace')) {
      out.capUpgrade = true;
      out.capModel = firstOpt(st.addonOpts.item_cap_replace, 'og_cap_model');
    }

    const btnIds = idsOf('grp_btn_addon');
    if (btnIds.includes('item_btn_uv')) {
      out.btnUpgrade = 'uv_anti_wobble';
      out.btnUvColor = firstOpt(st.addonOpts.item_btn_uv, 'og_btn_uv_color');
    } else if (btnIds.includes('item_btn_custom')) {
      out.btnUpgrade = 'custom_self';
    }

    const funcArr = idsOf('grp_func_addon');
    const revFunc = { item_func_menu: 'menu_sw', item_func_tp_sw: 'touchpad_sw', item_func_tp_ic: 'touchpad_ic' };
    out.funcUpgrades = funcArr.map((id) => revFunc[id]).filter(Boolean);

    if (idsOf('grp_shoulder_addon').includes('item_shoulder_big')) {
      out.shoulderUpgrade = true;
      out.shoulderFeel = firstOpt(st.addonOpts.item_shoulder_big, 'og_shoulder_feel');
    }
    if (idsOf('grp_trigger_addon').includes('item_trigger_big')) {
      out.triggerUpgrade = true;
      out.triggerFeel = firstOpt(st.addonOpts.item_trigger_big, 'og_trigger_feel');
    }
    if (idsOf('grp_ms_addon').includes('item_ms_feiyi')) {
      out.miniShoulderUpgrade = true;
    }

    const backSwapIds = idsOf('grp_back_swap');
    if (backSwapIds.includes('item_back_swap_sw')) {
      out.backUpgrade = 'swap_sw';
      out.backUpColor = firstOpt(st.addonOpts.item_back_swap_sw, 'og_bup_color');
      out.backUpShape = firstOpt(st.addonOpts.item_back_swap_sw, 'og_bup_shape');
    } else if (backSwapIds.includes('item_back_swap_dse')) {
      out.backUpgrade = 'swap_dse';
    } else if (backSwapIds.includes('item_back_swap_xbox')) {
      out.backUpgrade = 'swap_xbox';
    }

    const backAddIds = idsOf('grp_back_add');
    if (backAddIds.includes('item_back_add_4055')) {
      out.backAdd = 'add_4055';
      out.backAddColor = firstOpt(st.addonOpts.item_back_add_4055, 'og_badd4055_color');
      out.backAddShape = firstOpt(st.addonOpts.item_back_add_4055, 'og_badd4055_shape');
    } else if (backAddIds.includes('item_back_add_sw')) {
      out.backAdd = 'add_sw';
      out.backAddColor = firstOpt(st.addonOpts.item_back_add_sw, 'og_baddsw_color');
      out.backAddShape = firstOpt(st.addonOpts.item_back_add_sw, 'og_baddsw_shape');
    }

    const accArr = idsOf('grp_acc_addon');
    const revAcc = { item_acc_cable: 'zilong_cable', item_acc_bag: 'controller_bag' };
    out.accessories = accArr.map((id) => revAcc[id]).filter(Boolean);

    return out;
  }

  /** 判断当前状态是否选中了超出旧 28 字段白名单的后台动态新增配件 / 新颜色 / 新服务 */
  function hasDynamicOnlySelections(dynState, service) {
    if (!service || service.id !== 'ps4_mod') return true;
    const legacy = dynamicToLegacyState(dynState, service);
    if (root && root.JH_CALC && typeof root.JH_CALC.validateStateTypes === 'function') {
      const check = root.JH_CALC.validateStateTypes(legacy);
      if (!check.ok) return true;
    }
    // 检查是否选中了任何没有 legacy 标记的自定义加配项
    const st = ensureDynState(dynState, service);
    for (const sec of (service.sections || [])) {
      for (const part of (sec.parts || [])) {
        for (const grp of (part.addonGroups || [])) {
          const ids = getSelectedAddonIds(grp, st);
          for (const id of ids) {
            const it = (grp.items || []).find((x) => x.id === id);
            if (it && !it.legacy) return true;
          }
        }
      }
    }
    return false;
  }

  function pricingSignatureDynamic(service, dynState) {
    const st = ensureDynState(dynState, service);
    const sig = { serviceType: st.serviceType, addons: {}, tiers: {}, mults: {} };
    (service && service.sections ? service.sections : []).forEach((sec) => {
      (sec.parts || []).forEach((part) => {
        (part.addonGroups || []).forEach((grp) => {
          const ids = getSelectedAddonIds(grp, st).slice().sort();
          if (!ids.length) return;
          sig.addons[grp.id] = ids;
          ids.forEach((id) => {
            const it = (grp.items || []).find((x) => x.id === id);
            if (!it) return;
            const b = (st.addonOpts && st.addonOpts[id]) || {};
            if (it.pricingMode === 'by_option_tier') {
              const tierIds = [];
              for (const og of (it.optionGroups || [])) {
                if (getSelectedOptionsList(og, b).length > 0) tierIds.push(og.id);
              }
              if (tierIds.length) sig.tiers[id] = tierIds.join(',');
            }
            let maxMult = 1;
            (it.optionGroups || []).forEach((og) => {
              getSelectedOptionsList(og, b).forEach((sel) => {
                if (sel && Number(sel.priceMult) > maxMult) maxMult = Number(sel.priceMult);
              });
            });
            if (maxMult > 1) sig.mults[id] = maxMult;
          });
        });
      });
    });
    return JSON.stringify(sig);
  }

  function diffDynamicStates(service, oldState, newState, oldPrices, newPrices) {
    const collect = (st, P) => {
      const map = new Map();
      evaluateService(service, st, P).lines.forEach((grp) => {
        grp.items.forEach((it) => {
          const key = it.part;
          const cur = map.get(key);
          if (cur) {
            cur.text += ` + ${it.text}`;
            cur.price += Number(it.price) || 0;
          } else {
            map.set(key, { group: grp.group, part: it.part, text: it.text, price: Number(it.price) || 0 });
          }
        });
      });
      return map;
    };
    const a = collect(oldState, oldPrices);
    const b = collect(newState, newPrices);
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
  }

  // ============================================================================
  // 从目录动态派生：媒体与视频槽位树 + 价格管理条目
  // ============================================================================
  function collectMediaTree(service) {
    const nums = computeServiceNumbers(service);
    const tree = [];
    if (!service || !Array.isArray(service.sections)) return tree;

    service.sections.forEach((sec) => {
      const secNode = {
        secId: sec.id,
        secTitle: sec.title,
        secShort: sec.shortTitle || sec.navTitle || sec.title,
        enabled: sec.enabled !== false,
        parts: []
      };

      (sec.parts || []).forEach((part) => {
        const stdSlots = [];
        const addonSlots = [];
        const partEnabled = sec.enabled !== false && part.enabled !== false;

        // 标配槽位
        if (part.standard && part.standard.exists && part.standard.item) {
          const std = part.standard.item;
          const hasSubMedia = (std.optionGroups || []).some((og) => Boolean(og.mediaKey));
          if (hasSubMedia) {
            (std.optionGroups || []).forEach((og) => {
              if (!og.mediaKey) return;
              stdSlots.push({
                key: og.mediaKey,
                title: `${std.name} · ${og.name}`,
                kind: '标配',
                num: null,
                priceKey: og.priceKey || '',
                enabled: partEnabled && std.enabled !== false && og.enabled !== false
              });
            });
          } else if (std.mediaKey) {
            stdSlots.push({
              key: std.mediaKey,
              title: std.name,
              kind: '标配',
              num: null,
              priceKey: '',
              enabled: partEnabled && std.enabled !== false
            });
          }
        }

        // 加配槽位（严格遵守场景 A / 场景 B：子分组有 mediaKey 时不生成主行槽位）
        const groups = part.hasAddons === false ? [] : (part.addonGroups || []);
        groups.forEach((grp) => {
          (grp.items || []).forEach((it) => {
            const itEnabled = partEnabled && grp.enabled !== false && it.enabled !== false;
            const itNum = nums.itemNum.get(it.id);
            const itSavedNum = nums.itemSavedNum.get(it.id);
            const hasSubMedia = (it.optionGroups || []).some((og) => Boolean(og.mediaKey));
            if (hasSubMedia) {
              (it.optionGroups || []).forEach((og) => {
                if (!og.mediaKey) return;
                addonSlots.push({
                  key: og.mediaKey,
                  title: `${it.name} · ${og.name}`,
                  kind: it.isSelf ? '自购' : (sec.optionalSection ? '配件' : '加配'),
                  num: itNum,
                  savedNum: itSavedNum,
                  priceKey: og.priceKey || '',
                  enabled: itEnabled && og.enabled !== false
                });
              });
            } else if (it.mediaKey) {
              addonSlots.push({
                key: it.mediaKey,
                title: it.name,
                kind: it.isSelf ? '自购' : (sec.optionalSection ? '配件' : '加配'),
                num: itNum,
                savedNum: itSavedNum,
                priceKey: it.priceKey || '',
                enabled: itEnabled
              });
            }
          });
        });

        if (stdSlots.length || addonSlots.length) {
          secNode.parts.push({
            partId: part.id,
            partName: part.name,
            enabled: partEnabled,
            stdSlots,
            addonSlots
          });
        }
      });

      if (secNode.parts.length) tree.push(secNode);
    });

    return tree;
  }

  function collectPriceEntries(service) {
    const nums = computeServiceNumbers(service);
    const entries = [];
    if (!service || !Array.isArray(service.sections)) return entries;

    service.sections.forEach((sec) => {
      (sec.parts || []).forEach((part) => {
        if (part.hasAddons === false) return;
        (part.addonGroups || []).forEach((grp) => {
          (grp.items || []).forEach((it) => {
            if (it.isSelf) return;
            const enabled = sec.enabled !== false && part.enabled !== false && grp.enabled !== false && it.enabled !== false;
            const itNum = nums.itemNum.get(it.id);
            const itSavedNum = nums.itemSavedNum.get(it.id);
            if (it.pricingMode === 'by_option_tier') {
              (it.optionGroups || []).forEach((og) => {
                if (!og.priceKey) return;
                entries.push({
                  key: og.priceKey,
                  secId: sec.id,
                  secTitle: sec.title,
                  partId: part.id,
                  partName: part.name,
                  itemId: it.id,
                  optGroupId: og.id,
                  name: `${it.name} · ${og.name}`,
                  desc: og.desc || `${(og.options || []).filter((o) => o.enabled !== false).map((o) => o.label).join(' / ')} 同价`,
                  unit: og.unit || it.unit || '套',
                  defaultPrice: Number.isInteger(og.seedPrice) ? og.seedPrice : (Number(og.defaultPrice) || 0),
                  catalogPrice: Number(og.defaultPrice) || 0,
                  allowZero: true,
                  min: 0,
                  max: 9999,
                  backendNum: itNum,
                  savedNum: itSavedNum,
                  enabled: enabled && og.enabled !== false
                });
              });
            } else if (it.priceKey) {
              entries.push({
                key: it.priceKey,
                secId: sec.id,
                secTitle: sec.title,
                partId: part.id,
                partName: part.name,
                itemId: it.id,
                name: it.name,
                desc: it.desc || it.subHint || `${part.name}加配`,
                unit: it.unit || '套',
                defaultPrice: Number.isInteger(it.seedPrice) ? it.seedPrice : (Number(it.defaultPrice) || 0),
                catalogPrice: Number(it.defaultPrice) || 0,
                allowZero: true,
                min: 0,
                max: 9999,
                backendNum: itNum,
                savedNum: itSavedNum,
                enabled
              });
            }
          });
        });
      });
    });

    return entries;
  }

  /** 构建服务全量价格字典（合并 runtime prices 与目录默认价格） */
  function buildMergedPriceMap(catalog, runtimePrices = {}) {
    const out = { ...(runtimePrices || {}) };
    (catalog && catalog.services ? catalog.services : []).forEach((svc) => {
      if (svc.basePriceKey && !Number.isFinite(Number(out[svc.basePriceKey]))) {
        out[svc.basePriceKey] = Number(svc.basePrice) || 0;
      }
      collectPriceEntries(svc).forEach((e) => {
        if (!Number.isFinite(Number(out[e.key]))) {
          out[e.key] = Number.isFinite(Number(e.catalogPrice)) ? e.catalogPrice : e.defaultPrice;
        }
      });
    });
    return out;
  }

  // ============================================================================
  // 前端预览期本地持久化桥接（待后端 v2 API 上线后自动无缝切换至云端 SQLite）
  // ============================================================================
  function safeStorageGet(key, fallback) {
    if (typeof localStorage === 'undefined') return fallback;
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  function safeStorageSet(key, val) {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(key, JSON.stringify(val));
      localStorage.setItem(STORAGE_KEYS.SYNC_PING, `${key}:${Date.now()}`);
    } catch { /* ignore */ }
  }

  function loadLocalCatalog() {
    const saved = safeStorageGet(STORAGE_KEYS.CATALOG, null);
    if (saved && saved.version === 2 && Array.isArray(saved.services) && saved.services.length > 0) {
      return hydrateCatalogMutexGroups(saved);
    }
    return hydrateCatalogMutexGroups(createDefaultCatalog());
  }

  function saveLocalCatalog(catalog) {
    syncCatalogDerivedModes(catalog);
    const next = {
      ...catalog,
      version: 2,
      revision: `local-${Date.now().toString(36)}`,
      updatedAt: new Date().toISOString()
    };
    safeStorageSet(STORAGE_KEYS.CATALOG, next);
    return next;
  }

  function resetLocalCatalog() {
    clearLocalMutexOverlay();
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem(STORAGE_KEYS.CATALOG);
        localStorage.setItem(STORAGE_KEYS.SYNC_PING, `reset:${Date.now()}`);
      } catch { /* ignore */ }
    }
    return createDefaultCatalog();
  }

  function loadLocalVideos() {
    const raw = safeStorageGet(STORAGE_KEYS.VIDEOS, {});
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  function saveLocalVideo(key, url) {
    const all = loadLocalVideos();
    const clean = extractVideoUrl(url);
    if (clean) all[key] = { videoUrl: clean, updatedAt: new Date().toISOString() };
    else delete all[key];
    safeStorageSet(STORAGE_KEYS.VIDEOS, all);
    return all;
  }

  function loadLocalCustomInventory() {
    const raw = safeStorageGet(STORAGE_KEYS.CUSTOM_INV, []);
    return Array.isArray(raw) ? raw : [];
  }

  function saveLocalCustomInventory(list) {
    safeStorageSet(STORAGE_KEYS.CUSTOM_INV, Array.isArray(list) ? list : []);
    return list;
  }

  function loadLocalPreviewOrders() {
    const raw = safeStorageGet(STORAGE_KEYS.PREVIEW_ORDERS, []);
    return Array.isArray(raw) ? raw : [];
  }

  function saveLocalPreviewOrders(list) {
    safeStorageSet(STORAGE_KEYS.PREVIEW_ORDERS, Array.isArray(list) ? list : []);
    return list;
  }

  return {
    MAX_ACTIVE_ORDERS,
    ACTIVE_ORDER_STATUSES,
    RELEASED_ORDER_STATUSES,
    DEFAULT_MUTEX_PRESETS,
    MAX_MUTEX_GROUP,
    STORAGE_KEYS,
    deepClone,
    cleanStr,
    genId,
    normalizeMutexGroup,
    isReplaceRelation,
    isAppendRelation,
    getEffectiveMutexKey,
    isActiveOrderStatus,
    isValidHttpUrl,
    extractVideoUrl,
    createDefaultCatalog,
    hydrateCatalogMutexGroups,
    syncServiceDerivedModes,
    syncCatalogDerivedModes,
    buildPublicCatalog,
    computeServiceNumbers,
    resolveBasePrice,
    resolveNodePrice,
    getAddonItemEffectivePrice,
    createDefaultState,
    ensureDynState,
    reconcileStateWithService,
    getSelectedAddonIds,
    getSelectedOptionsList,
    getSelectedOptionForGroup,
    isPartStandardOverridden,
    validateMutexConstraints,
    evaluateService,
    buildBomService,
    buildAdminNumberedSummary,
    legacyToDynamicState,
    dynamicToLegacyState,
    hasDynamicOnlySelections,
    pricingSignatureDynamic,
    diffDynamicStates,
    collectMediaTree,
    collectPriceEntries,
    buildMergedPriceMap,
    loadLocalCatalog,
    saveLocalCatalog,
    resetLocalCatalog,
    loadLocalMutexOverlay,
    saveLocalMutexOverlay,
    clearLocalMutexOverlay,
    loadLocalVideos,
    saveLocalVideo,
    loadLocalCustomInventory,
    saveLocalCustomInventory,
    loadLocalPreviewOrders,
    saveLocalPreviewOrders
  };
});
