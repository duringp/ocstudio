# 海洋手柄工坊（v2.1）· 后端 API 接口与数据库迁移开发文档

> **用途说明（给后端开发 AI 的直接执行规范）**：  
> 本文档是「海洋手柄工坊（`鲸海工作室官网/`）」v2.0 / v2.1 大改版的**唯一权威后端 API 与数据库迁移开发规范**。  
> 最新版前端（`index.html`、`admin.html`、`css/style.css`、`js/catalog.js`、`js/catalog-v2.js`）已完成同步升级，全面接入 **L4 自选互斥序号（`mutexGroup` 预设 `1~5`，支持按需扩展 `6、7…`）** 模型与匿名脱敏公共目录。  
> 请你严格按本文档改造/更新 `server.js` 与自动化测试（`scripts/selftest.js` / `scripts/robustness.js`）。

---

## ⭐ v2.1 增量更新速览（基于已有 v4 `server.js` 的 6 项必改点）

如果当前 `server.js` 已完成 v2.0（`SCHEMA_VERSION = 4`）基础搭建，本次需求更新（**放弃 L3 粗粒度单/多选，改为第四级 L4 及下属选项自选互斥序号 `mutexGroup: 1~5`，可扩**）需要你在 `server.js` 中精确落地以下 **6 处改造**：

| 序号 | 涉及位置 | 必须落地的改造内容 |
| :---: | :--- | :--- |
| **1** | `sanitizeOption` / `sanitizeOptionGroup` / `sanitizeAddonItem` / `sanitizeAddonGroup` | ① 校验并持久化 **`mutexGroup`**（正整数 `1 ~ 99`，默认 `1`）；<br>② `relation` 同时接受 `'replace'`、`'append'`、`'stack'`（将 `'append'` 与 `'stack'` 视为等价的叠加标配关系）；<br>③ 清洗后调用 **`JH_V2.syncCatalogDerivedModes(catalog)`** 自动派生兼容用 `mode` 与跨组 `mutexKey`；<br>④ 软下架节点（`enabled: false`）**完整保留其原 `mutexGroup`**，以便重新上架原位恢复。 |
| **2** | 启动加载 `settings.catalog_config_v2` 迁移回填 | 若现有 v4 SQLite 库中已存的 `catalog_config_v2` 尚未包含 `mutexGroup` 字段，启动时自动调用 **`JH_V2.hydrateCatalogMutexGroups(catalog, {})`** 补齐权威默认值（特别是 `摇杆`：`item_stick_low = 1`、`item_stick_pick = 2`、`item_stick_purple = 2`，`grp_stick_addon.mode = 'multi'`）并写回 `settings.catalog_config_v2`。 |
| **3** | `GET /api/catalog` 与 `index.html` SSR `window.__JH_CATALOG__` | 直接调用同构方法 **`JH_V2.buildPublicCatalog(catalog)`**：在过滤全部 `enabled === false` 节点的同时，将每个父级作用域内的数字 `mutexGroup` 脱敏映射为**不含任何数字的匿名组键 `mutexToken`**（如 `'mx_a'` / `'mx_b'` / `'mx_c'`），并彻底删除原始 `mutexGroup` 字段，**杜绝任何后台数字序号泄露至 C 端**。 |
| **4** | `assertDynamicSelectionAvailable`（下单/改单校验） | ① **移除**原 `grp.mode !== 'multi' && Array.isArray(rawSel)` 与 `og.mode !== 'multi' && Array.isArray(rawVal)` 的硬拦截（统一兼容字符串或数组入参，支持同框多选如 `['item_stick_low', 'item_stick_pick']` 或 `['item_stick_low', 'item_stick_purple']`）；<br>② 强制调用 **`JH_V2.validateMutexConstraints(service, dynState)`**：若同一父级下选中了 **≥ 2 个相同 `mutexGroup`** 的上架配件或选项，直接抛 **`HttpError(400, 'INVALID_OPTION', res.error, { field: res.field })`** 拒绝！ |
| **5** | `POST /api/orders` & `PUT /api/orders/:id` 多加配混选算价与 BOM | 直接复用已升级的 **`JH_V2.evaluateService()`** 与 **`JH_V2.buildBomService()`**：完整支持「叠加 + 叠加」（如 `减阻尼[1] + 特挑[2]` → 左侧 TMR 保持生效，`+¥40 + +¥60 = +¥100`）与「叠加 + 替换」（如 `减阻尼[1] + 动感定制紫[2]` → 左侧 TMR 自动免选，`+¥40 + +¥30 = +¥70`，且 BOM `STICK_DG_PURPLE` 自动附带备注 `减阻尼(双边)`）。 |
| **6** | 细粒度目录接口 `POST/PATCH .../items` & `option-groups` | 全面接收并持久化请求体中的 `mutexGroup`（`1~99`）与 `relation`（`'replace' | 'append' | 'stack'`），返回最新目录并刷新 `catalogRevision`。 |

---

## 一、工程基准与不可破坏红线（开发前必读）

### 1. 当前项目目录结构（`/Users/du/Documents/Du/手柄/鲸海工作室官网/`）
```text
鲸海工作室官网/
├── index.html                           # [已更新 v2.1] C 端：L1 首屏 + L2~L4 全动态选配 + 匿名互斥组自动适配单选/多选 + 图文双按键 + 3单上限
├── admin.html                           # [已更新 v2.1] B 端：L1 切换 + 5大Tab + L4/选项组行内 1~5(+扩展) 彩色互斥序号选择器
├── css/style.css                        # [已更新 v2.1] 海蓝 + 瓷白 + iOS 26 液态玻璃响应式样式（含混合互斥子组样式）
├── js/
│   ├── catalog.js                       # [已适配 v2] 既有计价/BOM兼容层 + 全量 v2 JH_API 客户端（./api/...）
│   └── catalog-v2.js                    # [已更新 v2.1] 前后端同构引擎：L1~L4 种子(含12行默认mutexGroup)、buildPublicCatalog 脱敏、validateMutexConstraints、动态计价/BOM/视频URL校验
├── server.js                            # [待同步更新 v2.1] Node 原生 http + node:sqlite + node:crypto 单进程后端（SCHEMA_VERSION = 4）
├── data/studio.db                       # 本地 SQLite 开发库（线上位于 /var/lib/jinghai-studio/studio.db）
├── assets/
│   ├── logo.png                         # 海洋手柄工坊 Logo
│   └── seed-media/                      # 首次建库默认种子实拍图（shell_oem / shell_skin_40 / shell_skin_60）
├── deploy/
│   ├── nginx-order.conf                 # 腾讯云 Nginx /order/ 子路径反代（含 /order/api/admin/media/ 8m 限额）
│   ├── jinghai-order.service            # systemd 守护进程模板
│   └── deploy.sh                        # 一键备份、同步、重启、健康检查与失败自动回滚脚本
├── scripts/
│   ├── selftest.js                      # 核心功能自动化测试（需补充 v2.1 互斥序号用例）
│   ├── robustness.js                    # 鲁棒性/并发/安全边界测试（需补充 v2.1 互斥序号并发/非法提交用例）
│   └── backup.js                        # SQLite 线上热备份脚本
├── 海洋手柄工坊_网页改版需求文档_v2.md      # v2.0/v2.1 业务需求总规范
└── 海洋手柄工坊_后端API接口与部署开发文档_v2.md  # 本文档
```

### 2. 六条严禁触碰的工程红线
1. **零第三方依赖**：保持 `node:http` + `node:sqlite`（Node >= 22.13，`better-sqlite3` 兜底）+ `node:crypto`，无需 `npm install`。
2. **前后端同构复用**：`server.js` 直接 `require('./js/catalog.js')` 与 `require('./js/catalog-v2.js')`，统一调用 `JH_V2.hydrateCatalogMutexGroups()`、`JH_V2.syncCatalogDerivedModes()`、`JH_V2.buildPublicCatalog()`、`JH_V2.validateMutexConstraints()`、`JH_V2.evaluateService()`、`JH_V2.buildBomService()`、`JH_V2.extractVideoUrl()`，**绝不信任前端传入的任何金额、BOM 或报价快照**。
3. **线上历史数据无损迁移**：腾讯云生产库 `/var/lib/jinghai-studio/studio.db` 存有真实客户订单（老 28 字段格式）、自定义实时价目表、31 项库存与实拍图片 BLOB，升级迁移必须幂等平滑，老订单查单、导单、改单、查看修订历史、撤销扣库存零报错。
4. **后台互斥序号绝对隔离**：商家设置的数字互斥序号 `mutexGroup`（`1/2/3/4/5…`）**仅允许在 `/api/admin/*` 与后台页面出现**，严禁出现在 `GET /api/catalog`、`window.__JH_CATALOG__`、C 端 UI、对客配置文字或配置长图中；C 端只接收匿名非数字组键 `mutexToken`（如 `mx_a` / `mx_b`）。
5. **已收货与已发货删单不退库存**：`DELETE /api/admin/orders/:id` 必须严格判断 `cur.stockDeducted && cur.status !== '已发货' && cur.status !== '已收货'`，绝不能把已寄出/已收货的物料退回库存！
6. **部署零冲突与安全红线**：继续监听 `127.0.0.1:8090` 并挂载于腾讯云 Nginx 子路径 `/order/`（公网 `https://119.91.63.248/order/`），不触碰 `/` 或 `/home`；写接口继续校验同源 CSRF；前端源码中严禁出现管理员密码字面量。

---

## 二、SQLite 数据库平滑迁移方案（`SCHEMA_VERSION = 4` + v2.1 回填）

### 1. `media_assets` 表（支持「仅存视频链接、无图片 BLOB」+ 按 `service_type` 隔离）
```sql
CREATE TABLE IF NOT EXISTS media_assets_v4 (
  key          TEXT PRIMARY KEY,
  service_type TEXT NOT NULL DEFAULT 'ps4_mod',
  title        TEXT NOT NULL DEFAULT '',
  caption      TEXT NOT NULL DEFAULT '',
  mime_type    TEXT NOT NULL DEFAULT '',
  data         BLOB,                              -- 允许为 NULL（仅配视频链接时）
  etag         TEXT NOT NULL DEFAULT '',
  video_url    TEXT NOT NULL DEFAULT '',          -- 仅允许 http(s)://，空字符串表示无视频
  updated_at   TEXT NOT NULL
);
```
> **记录清理规则**：
> - 删除图片（`DELETE /api/admin/media/:key`）时：若 `video_url !== ''`，仅清空 `data = NULL, mime_type = '', etag = ''`；仅当 `video_url === ''` 时才 `DELETE` 整行。
> - 清空视频（`PUT /api/admin/media/:key/video` 传空字符串）时：若 `data IS NOT NULL`，仅更新 `video_url = ''`；若 `data IS NULL` 则 `DELETE` 整行。

### 2. `orders` 表扩展（服务归属 + 动态状态 + BOM 不可变快照 + 3 单上限索引）
```sql
ALTER TABLE orders ADD COLUMN service_type TEXT NOT NULL DEFAULT 'ps4_mod';
ALTER TABLE orders ADD COLUMN v2_state_json TEXT NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN bom_json TEXT NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN customer_cid TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_orders_service_status ON orders (service_type, status);
CREATE INDEX IF NOT EXISTS idx_orders_customer_active ON orders (status, customer_cid);
CREATE INDEX IF NOT EXISTS idx_orders_contact_active ON orders (status, contact);
```
- **历史订单迁移回填**：遍历 `bom_json = ''` 的历史订单，用 `JH_CALC.buildBom(JSON.parse(row.state_json))` 计算并回填 `bom_json`，`service_type` 设为 `'ps4_mod'`。

### 3. `settings` 表键值与 v2.1 `mutexGroup` 启动自动回填
| `settings.key` | 存储内容 | 说明 |
| :--- | :--- | :--- |
| `schema_version` | `"4"` | 迁移完成后更新 |
| `catalog_config_v2` | `{ version: 2, revision: "cat-...", updatedAt: "...", services: [...] }` | 完整 **L1 → L2 → L3 → L4 → optionGroups → options** JSON 目录树；每个 L4 配件、每个 `optionGroup`、每个 `option` 均持久化 **`mutexGroup`（整数 `1~99`，预设 `1~5`）**。<br>**v2.1 启动幂等回填**：启动加载 `catalog_config_v2` 后，检测是否存在缺少 `mutexGroup` 的节点（例如由旧版 v4 初始化的目录）；若检测到缺失，立即调用 `JH_V2.hydrateCatalogMutexGroups(catalog, {})` 补全全部 12 项默认互斥序号（含 `摇杆`：`item_stick_low = 1`、`item_stick_pick = 2`、`item_stick_purple = 2`、`grp_stick_addon.mode = 'multi'`）并持久化写回 `settings.catalog_config_v2`！ |
| `active_prices` | `{ revision: "p-...", updatedAt: "...", prices: { base: 650, ..., p_item_xxx: 35 } }` | 取消固定 23 项限制，动态合并目录树中所有 `basePriceKey` 与 `priceKey`；启动迁移保留原库已调实时价格并补全目录新节点默认价。 |

### 4. `index.html` 首屏 SSR 内联注入（严格脱敏）
`serveStatic` 返回 `/index.html` 时，在 `</head>` 前同时注入**脱敏后的公共目录**与**实时价目表**，并将 `catalogRevision` 纳入 `ETag` 计算：
```html
<script>window.__JH_CATALOG__=<publicCatalogJson>;window.__JH_PRICES__=<priceSnapshotJson>;</script>
</head>
```
> **安全铁律**：`publicCatalogJson` 必须由 **`JH_V2.buildPublicCatalog(activeCatalog)`** 生成——自动剥离全部 `enabled === false` 节点、彻底删除数字 `mutexGroup` 字段、仅保留每父级作用域内的无数字匿名组键 `mutexToken`（`'mx_a'` / `'mx_b'`…），并对 `<` 做 `\u003c` 转义防 XSS。

---

## 三、核心业务引擎与边界逻辑（服务端强制执行）

### 1. L4 自选互斥序号（`mutexGroup` 预设 `1~5`，可扩）权威规则
- **核心铁律（同号互斥、异号可同选）**：
  - 每个 L4 配件（`item.mutexGroup`）、每个下属选项组（`og.mutexGroup`）以及每个具体选项（`opt.mutexGroup`，缺省继承所属 `og.mutexGroup`）均携带一个正整数 **`mutexGroup`（`1 ~ 99`，后台快捷预设 `1、2、3、4、5`，可点 `+` 扩展 `6、7…`）**。
  - **L4 配件作用域（同一 L3 `part` 父级下）**：
    - 相同 `mutexGroup` 的所有上架 L4 配件互斥，最多只能选中 1 项（例如 `摇杆` 中 `特挑摇杆 = 2` 与 `动感定制紫 js13pro = 2` 互斥二选一；`壳料` 4 项全为 `1` 四选一；`背键` 换装 3 项全 `1`、增配 2 项全 `2`）。
    - 不同 `mutexGroup` 的上架 L4 配件可同时勾选叠加（例如 `摇杆` 中 `减阻尼摇杆 = 1` 可与 `特挑摇杆 = 2` **或** `动感定制紫 js13pro = 2` 同时选中；`功能键` `1 / 2 / 3` 自由多选；`配件` `1 / 2` 自由多选）。
  - **L4 下属选项作用域（同一标配项或加配项下，含跨选项组）**：
    - 相同 `mutexGroup` 的上架选项互斥（例如 `类肤壳` 下 `经典四色` 与 `撞色四色` 两组 8 色全设 `1`，8 选 1 严格互斥）。
    - 不同 `mutexGroup` 的上架选项可同时选（例如 `背键` 颜色全 `1` + 形状全 `2`，颜色与形状可同时选；或在单个选项组内将各选项分别设为 `1 / 2 / 3` 即自动变为多选叠加）。
  - **软下架与互斥序号**：`enabled: false` 的节点在后台保留原 `mutexGroup` 以便重新上架原位恢复，但在前台完全隐藏且不参与有效互斥计数。

### 2. 全层级动态校验、互斥拦截、软下架拦截与权威算价
收到 `POST /api/orders` 或 `PUT /api/orders/:id` 时，按以下顺序严格执行：
1. **服务可用性校验**：定位 `service = catalog.services.find(s => s.id === serviceType)`，必须存在且 `service.enabled !== false && service.status === 'live'`，否则返 `400 SERVICE_UNAVAILABLE`。
2. **动态状态归一化**：优先取 `body.v2State`（需 `v === 2`），未传则 `JH_V2.legacyToDynamicState(body.state, service)` 兼容老客户端。`addons[grpId]` 和 `std[partId][ogId]` / `addonOpts[itemId][ogId]` 均同时兼容**单字符串或字符串数组**（不再按 `grp.mode !== 'multi'` 粗暴拒绝数组！）。
3. **软下架与节点存在性拦截**：遍历客户本次选中的所有 L2/L3/L4 配件与下属选项/颜色，任意节点在当前最新 `catalog` 中不存在或 `enabled === false`，返 **`400 ITEM_UNAVAILABLE`**（`error: "所选配件「xxx」已下架或失效，请刷新页面后重新选择"`）。
4. **互斥序号强校验（⭐ v2.1 新增红线）**：
   ```js
   const mutexCheck = JH_V2.validateMutexConstraints(service, dynState);
   if (!mutexCheck.ok) {
     throw new HttpError(400, 'INVALID_OPTION', mutexCheck.error, { field: mutexCheck.field });
   }
   ```
   - 只要请求在同一 L3 下同时提交了 2 个相同 `mutexGroup` 的加配项（如同时传 `item_stick_pick` 和 `item_stick_purple`），或在同一配件下同时提交了 2 个相同 `mutexGroup` 的选项（如 `类肤壳` 同时传 `og_skin_40: "黑"` 与 `og_skin_60: "橙"`），**立即返回 HTTP `400` + `code: "INVALID_OPTION"` 拒绝**！
5. **标配覆盖、必选项校验与权威算价**：
   - 调用 `JH_V2.evaluateService(service, dynState, activePrices)`：
     - 同一 L3 下同时选中多个不同序号加配时，只要其中**任意一项**的 `relation === 'replace'`（如 `动感定制紫 js13pro`），左侧标配区自动视为被替换并免除标配必选校验；若所选全为 `'append'` / `'stack'`（如 `减阻尼 + 特挑`），左侧标配区继续生效且必选。
     - 校验失败返 `400 INVALID_CONFIG`（附带 `field: ev.errors[0].field`）。
6. **不可变 BOM 快照与双态持久化**：
   - 调用 `JH_V2.buildBomService(service, dynState)` 生成 `bom` 快照写入 `bom_json`（当 `减阻尼[1, stack]` 与 `动感定制紫[2, replace]` 同选时，`STICK_DG_PURPLE` 自动带上备注 `减阻尼(双边)`；当 `减阻尼[1] + 特挑[2]` 同选时，`STICK_JS13` 自动带上 `减阻尼(双边) + 特挑2%(双边)`）。
   - 同步生成兼容旧版的 `state_json`（`JH_V2.dynamicToLegacyState(dynState, service)`）并落库 `v2_state_json` 与 `quote_json`。

### 3. 单顾客同时最多 3 笔进行中订单限制（含「已收货」状态）
- **状态枚举**：
  - `ORDER_STATUSES = ['待确认', '已锁单备料', '装机中', '已发货', '已收货', '已取消']`
  - **占额状态（进行中）**：`待确认`、`已锁单备料`、`装机中`、`已发货`
  - **释放额度状态**：**`已收货`**、**`已取消`**（以及已被删除的订单）
- **无登录顾客多维度去重识别**：
  1. **长效匿名 Cookie `jh_cid`**（主力维度）：请求无有效 `jh_cid` 时签发 `cid_<16字节hex>`，`Set-Cookie: jh_cid=...; HttpOnly; SameSite=Lax; Max-Age=31536000; Path=<publicPrefix || '/'>`（HTTPS 下追加 `; Secure`），订单写入 `orders.customer_cid`。
  2. **联系方式归并**（跨设备维度）：规范化 `contact`（去首尾空格、压缩空白、转小写）非空时，合并去重统计同 `contact` 的活跃单。
  3. **无痕兜底**：无 `jh_cid` 且 `contact` 为空、但 `customerName` 非空且非 `'匿名客户'` 时，按同 `client_ip` + 同 `customer_name` 辅助归并。
- **事务内原子校验顺序（⚠️ 严禁颠倒）**：
  1. 在 `POST /api/orders` 的 `IMMEDIATE` 事务内，**先检查 10 分钟同 IP + 同 `clientFingerprint` 幂等防重**（命中直接返回 `200 { ok: true, reused: true, ... }`，绝不误拦第 3 单手抖连点）。
  2. 确认是新单后，去重统计 `status NOT IN ('已取消', '已收货')` 的活跃单 `activeRows`；若 `>= 3`，返回 HTTP **`409 ACTIVE_ORDER_LIMIT_REACHED`**（附 `{ limit: 3, activeCount, activeCodes }`）。
  3. 客户修改已有 `待确认` 订单（`PUT /api/orders/:id`）与管理员恢复订单状态均**不受 3 单上限拦截**。

### 4. 改价保护机制（未改配置沿用旧价 / 改配置按新价）
- **新下单**：`priceRevision` 过期返 `409 PRICE_CHANGED` 并附最新 `{ prices: getPriceSnapshot() }`。
- **修改已有订单（`PUT /api/orders/:id`）**：
  - 用 `JH_V2.pricingSignatureDynamic(service, oldDynState) !== JH_V2.pricingSignatureDynamic(service, newDynState)` 判定是否变更了计价配置项。
  - 未改计价配置 → 沿用该单 `quote_json.prices` 旧价目重算，`reusedOldPricing: true`。
  - 改动了计价配置 → 校验 `priceRevision` 并按最新云端价目重算，`reusedOldPricing: false`。

---

## 四、全量 API 接口契约（Base Path: `/order/api`）

> 统一约定：
> - 所有 JSON 接口均为 `Content-Type: application/json; charset=utf-8`，带 `Cache-Control: no-store`。
> - 错误统一格式：`{ "ok": false, "code": "ERROR_CODE", "error": "中文可读提示", ...extra }`。
> - 管理员写接口（`POST` / `PUT` / `PATCH` / `DELETE`）均须校验管理员 Session Cookie 与同源 CSRF（`Origin` / `Referer`）。

---

### 模块 A：公共接口（C 端调用，无需管理员登录）

#### 1. 健康检查
- **`GET /api/health`**
- **响应 `200`**（数据库异常返 `503 DB_UNAVAILABLE`）：
  ```json
  {
    "ok": true,
    "service": "jinghai-studio-order",
    "version": "2.1.0",
    "schema": 4,
    "priceVersion": "2026-12-15",
    "priceRevision": "p-...",
    "catalogRevision": "cat-...",
    "uptimeSec": 120,
    "time": "2026-12-20T07:45:00.000Z"
  }
  ```

#### 2. 获取公共动态目录（已上架节点 + 匿名互斥组键，绝不含数字 `mutexGroup`）⭐ v2.1 升级
- **`GET /api/catalog`**
- **服务端实现**：直接调用 `JH_V2.buildPublicCatalog(getCatalogConfig())`。
- **响应 `200`**：
  ```json
  {
    "ok": true,
    "revision": "cat-1766216700",
    "updatedAt": "2026-12-20T07:45:00.000Z",
    "catalog": {
      "version": 2,
      "revision": "cat-1766216700",
      "services": [
        {
          "id": "ps4_mod",
          "name": "PS4版型手柄改装",
          "status": "live",
          "enabled": true,
          "sections": [
            {
              "id": "sec_stick",
              "parts": [
                {
                  "id": "part_stick",
                  "addonGroups": [
                    {
                      "id": "grp_stick_addon",
                      "mode": "multi",
                      "items": [
                        { "id": "item_stick_low", "name": "减阻尼摇杆", "relation": "stack", "mutexToken": "mx_a" },
                        { "id": "item_stick_pick", "name": "特挑摇杆", "relation": "stack", "mutexToken": "mx_b" },
                        { "id": "item_stick_purple", "name": "动感定制紫 js13pro", "relation": "replace", "mutexToken": "mx_b" }
                      ]
                    }
                  ]
                }
              ]
            }
          ]
        },
        { "id": "ps5_mod", "name": "PS5版型手柄改装", "status": "reserved", "enabled": true, "sections": [] },
        { "id": "mail_in", "name": "寄改手柄", "status": "reserved", "enabled": true, "sections": [] },
        { "id": "repair", "name": "售后维修", "status": "reserved", "enabled": true, "sections": [] }
      ]
    }
  }
  ```
- **强制脱敏要求**：
  - 响应 JSON 中**严禁出现**任何 `enabled: false` 节点；
  - 响应 JSON 中**严禁出现** `"mutexGroup"` 键名或任何后台数字标号字段；
  - `mutexToken` 仅使用无数字字母标识（`'mx_a'`, `'mx_b'`, `'mx_c'`…），同一父级下保持与 `mutexGroup` 完全一致的等价划分。

#### 3. 获取当前生效的实时价目表
- **`GET /api/prices`**
- **响应 `200`**：`{ "ok": true, "revision": "p-...", "updatedAt": "...", "prices": { "base": 650, "shellOem": 20, ..., "p_item_custom1": 35 } }`

#### 4. 获取实拍图片与 B 站视频元数据列表
- **`GET /api/media`**（可选 `?serviceType=ps4_mod`）
- **响应 `200`**（覆盖仅传图 / 仅传视频 / 图文兼有三类记录）：
  ```json
  {
    "ok": true,
    "media": [
      {
        "key": "shell_oem",
        "serviceType": "ps4_mod",
        "title": "换色类原装",
        "hasImage": true,
        "imageUrl": "./api/media/shell_oem?v=a1b2c3d4",
        "url": "./api/media/shell_oem?v=a1b2c3d4",
        "hasVideo": true,
        "videoUrl": "https://b23.tv/xxxxxx",
        "updatedAt": "2026-12-20T07:45:00.000Z"
      }
    ]
  }
  ```

#### 5. 获取单张实拍图片二进制流
- **`GET /api/media/:key`**
- 校验 `key` 合法正则 `/^[a-z0-9_]{2,64}$/`；若记录不存在或 `data IS NULL` 返回 `404 MEDIA_NOT_FOUND`。支持 `ETag` / `304`。

#### 6. 客户提交选配生成配置单 ⭐ v2.1 升级（同框混选数组 + `400 INVALID_OPTION` 互斥拦截）
- **`POST /api/orders`**（限流：同 IP 每分钟 15 次）
- **请求体示例（含摇杆「减阻尼 + 动感定制紫」跨序号混选）**：
  ```json
  {
    "serviceType": "ps4_mod",
    "customerName": "小海",
    "contact": "wx_xiaohai",
    "remark": "右摇杆顺滑一点",
    "state": { "...兼容旧版28字段，可选..." },
    "v2State": {
      "v": 2,
      "serviceType": "ps4_mod",
      "std": { "part_btn": { "og_btn_color": "蓝" } },
      "addons": {
        "grp_shell_addon": "item_shell_skin",
        "grp_stick_addon": ["item_stick_low", "item_stick_purple"],
        "grp_acc_addon": ["item_acc_cable", "item_acc_bag"]
      },
      "addonOpts": {
        "item_shell_skin": { "og_skin_60": "橙" },
        "item_stick_low": { "og_low_damp_side": "双边" }
      },
      "notes": {}
    },
    "priceRevision": "p-1766216700",
    "clientFingerprint": "fp_..."
  }
  ```
- **响应 `201`（幂等命中时 `200`）**：下发/续期 `jh_cid` Cookie，返回 `{ ok: true, reused: false, order: <ClientOrder>, access: { token, pin } }`。
- **关键错误码**：
  - **`400 INVALID_OPTION`** ⭐ v2.1 新增：同一父级下非法同时选中了 ≥ 2 个相同 `mutexGroup` 的加配项或选项（如 `["item_stick_pick", "item_stick_purple"]` 或 `类肤壳` 同时传黑与橙）
  - `400 ITEM_UNAVAILABLE`：选中了已下架的配件或颜色
  - `400 INVALID_CONFIG`：缺少必选项（附带 `field`）
  - `409 ACTIVE_ORDER_LIMIT_REACHED`：已达 3 笔进行中订单上限（附 `limit: 3, activeCount, activeCodes`）
  - `409 PRICE_CHANGED`：价目表已更新（附最新 `prices` 快照）
  - `429 RATE_LIMITED`

#### 7. 批量同步「我的订单」
- **`POST /api/orders/mine`**（限流：60 次/分）→ `{ "tokens": [...] }` → `{ "ok": true, "items": [...] }`

#### 8. 凭「配置码 + 查询码」找回订单
- **`POST /api/orders/lookup`**（IP 5 次/60s + 单号 10 次/15min 锁）→ `{ "code": "...", "pin": "123456" }` → `{ "ok": true, "order": <ClientOrder>, "access": { "token", "pin" } }`

#### 9. 客户修改未锁单订单 ⭐ v2.1 升级（支持多加配混选 + `400 INVALID_OPTION`）
- **`PUT /api/orders/:id`**（限流：20 次/分；免 3 单上限检）
- **请求体**：`{ "token", "expectVersion", "priceRevision", "customerName", "contact", "remark", "state", "v2State" }`
- **响应 `200`**：`{ "ok": true, "order": <ClientOrder>, "reusedOldPricing": true|false }`
- **错误码**：`400 INVALID_OPTION`、`400 ITEM_UNAVAILABLE`、`400 INVALID_CONFIG`、`409 ORDER_LOCKED`、`409 VERSION_CONFLICT`、`409 PRICE_CHANGED`。

#### 10. 客户取消未锁单订单（立即释放 1 笔活跃额度）
- **`POST /api/orders/:id/cancel`**（限流：20 次/分）→ `{ "token", "expectVersion" }` → `{ "ok": true, "order": <ClientOrder> }`

---

### 模块 B：管理员鉴权（沿用既有实现）

| 方法与路径 | 请求体 | 响应 `200` / 关键错误 |
| :--- | :--- | :--- |
| `POST /api/admin/login` | `{ "password": "..." }` | 种下 `jh_admin_sid` HttpOnly Cookie，返回 `{ "ok": true }`；连续错 5 次返 `429` 锁 60 秒 |
| `GET /api/admin/me` | — | `{ "ok": true, "authenticated": true }`（未登录 `401`） |
| `POST /api/admin/logout` | `{}` | 清除 Session 与 Cookie，返回 `{ "ok": true }` |
| `POST /api/admin/password` | `{ "oldPassword": "...", "newPassword": "..." }` | 更新 scrypt 哈希并注销其余旧 Session，返回 `{ "ok": true }` |

---

### 模块 C：L1~L4 动态目录与互斥序号管理（管理员鉴权 + CSRF）⭐ v2.1 升级

> 任意写操作成功后须原子写入 `settings.catalog_config_v2`，调用 `JH_V2.syncCatalogDerivedModes(catalog)` 刷新派生模式，刷新 `catalogRevision`，并自动将新增的 `basePriceKey` / `priceKey` 补录至 `settings.active_prices`。

#### 11. 获取后台完整目录树（含已下架项、全部节点原始 `mutexGroup` 与预留服务）
- **`GET /api/admin/catalog`**
- **响应 `200`**：
  ```json
  {
    "ok": true,
    "revision": "cat-1766216700",
    "updatedAt": "2026-12-20T07:45:00.000Z",
    "catalog": {
      "version": 2,
      "revision": "cat-1766216700",
      "services": [
        /* 完整 L1~L4 树，包含 enabled: false 节点，以及每个 L4 item / optionGroup / option 上的原始整数 mutexGroup (1~99) */
      ]
    }
  }
  ```

#### 12. 整树原子保存（`admin.html` 主保存接口）⭐ v2.1 升级
- **`PUT /api/admin/catalog/:serviceId`**
- **请求体**：兼容 `{ "catalog": { "version": 2, "services": [...] } }` 与 `{ "service": { ... } }` 两种格式。
- **服务端字段校验清单（重点核对！）**：
  - 节点 ID 正则 `/^[a-zA-Z0-9_-]{2,64}$/` 且同树唯一；
  - 价格整数 `[0, 9999]`；`status ∈ ['live', 'reserved']`；`enabled` 为布尔值；
  - **`mutexGroup`（L4 `item`、`optionGroup`、`option` 均支持）**：若传入则必须是正整数 **`1 ~ 99`**（非法返 `400 INVALID_CATALOG`）；未传则默认回退 `1`（`option` 缺省继承所属 `optionGroup.mutexGroup`）；
  - **`relation`（`addonGroup` 与 L4 `item` 均支持）**：允许 **`'replace'` | `'append'` | `'stack'`**（兼容新旧命名，统一视 `'append'` 与 `'stack'` 为叠加在标配上）；
  - **派生同步**：校验通过后统一调用 `JH_V2.syncCatalogDerivedModes(nextCatalog)` 自动维护 `grp.mode`、`og.mode`、`og.mutexKey`；
  - **软下架保真**：`enabled: false` 的节点**必须原样保留其 `mutexGroup`、价格键、媒体键与名称**，严禁清除 `mutexGroup` 或物理删除 `media_assets` / `active_prices` 记录！
- **响应 `200`**：`{ "ok": true, "revision": "cat-...", "updatedAt": "...", "catalog": <FullCatalog>, "prices": <PriceSnapshot> }`

#### 13. 细粒度 REST CRUD 接口 ⭐ v2.1 同步扩展 `mutexGroup` & `relation`

| 级别 | 方法与路径 | 用途与核心请求字段 | 响应 `200/201` |
| :---: | :--- | :--- | :--- |
| **L1** | `POST /api/admin/catalog/services` | 新增一级服务：`{ name, subtitle, status, icon, basePackageName, basePackageDesc, basePrice }` | `{ ok, service, catalog, revision }` |
| **L1** | `PATCH /api/admin/catalog/services/:serviceId` | L1 改名/上下架/切换上线或预留/改基础套餐/排序：`{ name?, subtitle?, status?, enabled?, basePackageName?, basePrice?, order? }` | `{ ok, service, catalog, revision }` |
| **L2** | `POST /api/admin/catalog/:serviceId/sections` | 新增二级大类：`{ title, shortTitle, navTitle?, hint?, optionalSection?, icon? }` | `{ ok, section, catalog, revision }` |
| **L2** | `PATCH /api/admin/catalog/:serviceId/sections/:secId` | L2 改名/改简称/上下架/排序：`{ title?, shortTitle?, navTitle?, hint?, enabled?, order? }` | `{ ok, section, catalog, revision }` |
| **L3** | `POST /api/admin/catalog/:serviceId/sections/:secId/parts` | 新增三级部件：`{ name, standard: { exists, item? }, hasAddons, addonGroups? }` | `{ ok, part, catalog, revision }` |
| **L3** | `PATCH /api/admin/catalog/:serviceId/parts/:partId` | L3 改名/上下架/切标配与加配关系/排序：`{ name?, enabled?, standard?, hasAddons?, addonGroups?, order? }` | `{ ok, part, catalog, revision }` |
| **L4** | `POST /api/admin/catalog/:serviceId/parts/:partId/items` | 在指定 `addonGroupId` 下新增 L4 配件：`{ addonGroupId, name, mutexGroup: 1~99, relation?: 'replace'\|'append'\|'stack', subHint?, defaultPrice, unit?, isSelf?, hasNote?, bomCode?, bomQty? }` | `{ ok, item, catalog, prices, revision }` |
| **L4** | `PATCH /api/admin/catalog/:serviceId/items/:itemId` | L4 改名/改互斥序号/改标配关系/上下架/调属性/排序：`{ name?, mutexGroup?, relation?, subHint?, enabled?, defaultPrice?, unit?, isSelf?, hasNote?, bomCode?, order? }` | `{ ok, item, catalog, prices, revision }` |
| **L4组** | `POST /api/admin/catalog/:serviceId/items/:itemId/option-groups` | 为标配项或加配项新增下属选项分组：`{ target: 'std'\|'addon', name, mutexGroup: 1~99, required?, priceKey?, defaultPrice?, options: [{ label, mutexGroup?, color?, priceMult? }] }` | `{ ok, optionGroup, catalog, revision }` |
| **L4组** | `PATCH /api/admin/catalog/:serviceId/option-groups/:groupId` | 选项组改名/改组 `mutexGroup`/整组上下架，及组内选项增删/软下架/改名/改单选项 `mutexGroup`/改色点/改倍率：`{ name?, mutexGroup?, enabled?, required?, defaultPrice?, options? }` | `{ ok, optionGroup, catalog, revision }` |

---

### 模块 D：实拍图片与 B 站视频库管理（管理员鉴权）

#### 14. 上传 / 替换实拍图（保留既有视频链接）
- **`PUT /api/admin/media/:key`**（Nginx 此路径已放宽 `client_max_body_size 8m`）
- 魔数校验真实 JPG/PNG/WebP/GIF（<= 5MB），UPSERT 图片列，**绝不覆盖该记录原有的 `video_url`**。
- **响应 `200`**：`{ "ok": true, "item": {...}, "media": [...] }`

#### 15. 删除实拍图（有视频时保留视频记录）
- **`DELETE /api/admin/media/:key`**
- 若该行存在非空 `video_url`，仅清空 `data = NULL, mime_type = '', etag = ''`；否则删除整行。
- **响应 `200`**：`{ "ok": true, "media": [...] }`

#### 16. 保存 / 清空 B 站实拍视频跳转链接
- **`PUT /api/admin/media/:key/video`**
- **请求体**：`{ "videoUrl": "【实拍】https://b23.tv/xxxxxx", "serviceType": "ps4_mod", "title": "换色类原装" }`
- 非空时用 `JH_V2.extractVideoUrl(body.videoUrl)` 提取并校验 `http(s)://`（非法返 `400 INVALID_VIDEO_URL`），独立支持 `data IS NULL` 仅存视频记录；清空且无图时删除空行。
- **响应 `200`**：`{ "ok": true, "item": {...}, "media": [...] }`

---

### 模块 E：订单、动态价格与库存管理（管理员鉴权）

| 序号 | 方法与路径 | 核心能力与关键红线 |
| :---: | :--- | :--- |
| **17** | `GET /api/admin/orders?q=&status=&serviceType=` | 支持按 `serviceType` 与 6 态 `status`（含 `已收货`）过滤；返回 `v2State`, `quote`, `bom`, `pin` 等完整字段 |
| **18** | `GET /api/admin/orders/stamp` | 返回 `{ ok: true, stamp: "<bootId>-<seq>" }` |
| **19** | `PATCH /api/admin/orders/:id` | 支持将 `status` 更新为 **`已收货`**（立即释放顾客 3 笔进行中额度）及更新 `adminAdjust` / `adminAdjustNote` / `internalSwitchNote` |
| **20** | `POST /api/admin/orders/:id/toggle-stock` | 单 `IMMEDIATE` 事务内锁单扣减/撤销扣减，优先读取不可变 `bom_json` 快照 |
| **21** | `DELETE /api/admin/orders/:id` | **红线**：仅当 `cur.stockDeducted && cur.status !== '已发货' && cur.status !== '已收货'` 时归还库存，已收货订单删除返回 `restoredStock: false` |
| **22** | `POST .../ack` / `GET .../revisions` / `POST .../reset-pin` | 核对提醒、查看修改历史、重置 6 位查询码 |
| **23** | `GET / PUT /api/admin/prices` & `POST /api/admin/prices/reset` | 动态采集全目录所有 `basePriceKey` & `priceKey`（支持 `0` 元限时免费），同步回写 `catalog_config_v2` 默认价并刷新 `priceRevision` |
| **24** | `GET / POST /api/admin/inventory` & `PATCH .../:code` & `POST .../reset` | 支持后台 `+ 新增物料编码`（`code` 匹配 `/^[A-Z0-9_]{2,24}$/`，重复返 `409 DUPLICATE_SKU`） |

---

## 五、前后端平滑衔接说明（零改前端即可切换）

当前前端代码（`js/catalog-v2.js`、`index.html`、`admin.html`）已全面直连真实 v2 API，并针对 `server.js` 升级前后的过渡期内置了**全自动无感切换机制**：

1. **`GET /api/admin/catalog` 与 `PUT /api/admin/catalog/:serviceId`**：
   - 前端会直接随目录树提交每个 L4 配件与下属选项组/选项的 `mutexGroup` 字段。
   - 在 `server.js` 尚未持久化 `mutexGroup` 的过渡期，前端用 `localStorage.jh_v2_mutex_overlay_v1` 做轻量兜底；**一旦 `server.js` 按本文档完成改造并返回 `mutexGroup`，`JH_V2.hydrateCatalogMutexGroups()` 检测到节点自带 `mutexGroup` 后会自动 100% 信任服务端数据，无需再修改前端代码！**
2. **`GET /api/catalog` 与 SSR `window.__JH_CATALOG__`**：
   - 一旦 `server.js` 改用 `JH_V2.buildPublicCatalog(catalog)` 下发匿名 `mutexToken`（如 `'mx_a'` / `'mx_b'`），`index.html` 自动直接识别 `mutexToken` 渲染圆点单选 / 方框多选与混合子组，完全不依赖本地兜底。
3. **错误码联动**：
   - `index.html` 的下单与改单流程已监听 `400 INVALID_OPTION` / `ITEM_UNAVAILABLE` / `SERVICE_UNAVAILABLE`，触发后自动静默刷新最新目录并提示顾客重新确认。

---

## 六、腾讯云部署配置与后端验收测试清单

### 1. Nginx 与部署约束（已就绪，发版时保持）
- 配置文件：[deploy/nginx-order.conf](file:///Users/du/Documents/Du/%E6%89%8B%E6%9F%84/%E9%B2%B8%E6%B5%B7%E5%B7%A5%E4%BD%9C%E5%AE%A4%E5%AE%98%E7%BD%91/deploy/nginx-order.conf)（`/order/` 反代至 `127.0.0.1:8090`，`/order/api/admin/media/` `client_max_body_size 8m`，`/order/api/admin/catalog/` 建议确保允许至少 `512k` 请求体以承载整树 JSON）。
- 发布脚本：[deploy/deploy.sh](file:///Users/du/Documents/Du/%E6%89%8B%E6%9F%84/%E9%B2%B8%E6%B5%B7%E5%B7%A5%E4%BD%9C%E5%AE%A4%E5%AE%98%E7%BD%91/deploy/deploy.sh)（自动热备份、排除 `*.md` 与 `preview-mobile/`、发版失败自动回滚）。

### 2. 后端自动化验收清单（`scripts/selftest.js` & `scripts/robustness.js` 必测项）
- [ ] **v3/v4 → v2.1 无损迁移与 `mutexGroup` 自动回填**：
  - 用既有数据库（含老 28 字段订单、自定义价格、种子图及无 `mutexGroup` 的旧 `catalog_config_v2`）启动更新后的 `server.js`，`GET /api/admin/catalog` 自动补全全部 12 项默认 `mutexGroup`（特别是摇杆 `减阻尼=1`、`特挑=2`、`动感定制紫=2`），历史订单查询/导单/改单/撤销扣库存零报错。
- [ ] **公共目录绝对脱敏（零数字序号泄露）**：
  - `GET /api/catalog` 与 `GET /`（SSR `window.__JH_CATALOG__`）均不含任何 `enabled: false` 节点，均不含 `"mutexGroup"` 字段；
  - `摇杆` 三个上架加配项携带无数字 `mutexToken`，且满足 `t(减阻尼) !== t(特挑)`、`t(特挑) === t(动感定制紫)`。
- [ ] **L4 自选互斥序号（1~5 及扩展 6+）持久化与动态规则生效**：
  - 管理员通过 `PUT /api/admin/catalog/ps4_mod` 或 `PATCH /api/admin/catalog/ps4_mod/items/:itemId` 将配件 `mutexGroup` 在 `1~5` 间修改或扩展至 `6`，重启服务后配置不丢失；
  - 软下架某配件（`enabled: false`）后，`GET /api/admin/catalog` 中其原 `mutexGroup` 保持不变，重新上架即刻原位恢复。
- [ ] **混合互斥 + 叠加下单 & `400 INVALID_OPTION` 强校验**：
  - 提交 `摇杆: 减阻尼[1](双边) + 特挑[2](双边)` → 下单成功（`201`），左侧 TMR 保持生效，`addonTotal = 100`，`bom` 中 `STICK_JS13` 同时附带 `减阻尼(双边)` 与 `特挑2%(双边)`；
  - 提交 `摇杆: 减阻尼[1](双边) + 动感定制紫[2]` → 下单成功（`201`），左侧 TMR 自动免选，`addonTotal = 70`，`bom` 中不含 `STICK_JS13` 且 `STICK_DG_PURPLE` 附带 `减阻尼(双边)`；
  - 非法提交同号互斥项 `摇杆: 特挑[2] + 动感定制紫[2]` → 服务端直接拦截返回 **`400 INVALID_OPTION`**；
  - 非法提交同号互斥选项 `类肤壳: 经典四色黑[1] + 撞色四色橙[1]` → 服务端直接拦截返回 **`400 INVALID_OPTION`**；
  - 修改订单（`PUT /api/orders/:id`）非法传入同号互斥项同样返回 **`400 INVALID_OPTION`**。
- [ ] **全层级 CRUD & 软下架闭环**：新增 L2 / L3 / L4 配件与新颜色（如硅胶按键加「蓝」）后，`GET /api/catalog`、`GET /api/prices` 立即同步；软下架后新单提交返 `400 ITEM_UNAVAILABLE`，老单零报错，重新上架秒恢复。
- [ ] **B 站视频独立存取与安全校验**：仅配视频链接（`data IS NULL`）成功落库；`javascript:` 链接返 `400`；传图/删图/清视频互不破坏。
- [ ] **单顾客 3 笔进行中上限 & 已收货删单不退库存**：
  - 同设备（`jh_cid`）与跨设备同 `contact` 均受 3 笔上限约束（第 4 单 `409 ACTIVE_ORDER_LIMIT_REACHED`）；第 3 单幂等复用返 `200`；改单不受限；取消或改为 **`已收货`** 立即释放额度；
  - 已扣库存订单置为 `已收货` 后删除，`restoredStock === false` 且库存不增加。
- [ ] **全量回归通过**：`scripts/selftest.js` 与 `scripts/robustness.js` 全部通过，且前端源码无 `*******` 泄露。
