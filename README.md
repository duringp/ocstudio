<div align="center">
  <img src="./assets/logo.png" alt="海洋手柄工坊 Logo" width="88" />
  <h1>海洋手柄工坊 · Oceanic Controller Studio</h1>
  <p><strong>定制手柄在线可视化选配、实时算价与后台出单库存一体化系统</strong></p>
  <p>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.13.0-339933?logo=node.js&logoColor=white" alt="Node.js >= 22.13.0" />
    <img src="https://img.shields.io/badge/SQLite-node%3Asqlite-003B57?logo=sqlite&logoColor=white" alt="Built-in SQLite" />
    <img src="https://img.shields.io/badge/Dependencies-Zero-0A84FF" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/Version-2.1.0-5856D6" alt="Version 2.1.0" />
  </p>
</div>

---

## 项目简介

**OC Studio（海洋手柄工坊 / 鲸海工作室官网选配系统）** 是一套面向定制游戏手柄改装工坊的全栈 Web 系统，涵盖 **C 端客户自助选配下单** 与 **B 端工坊订单、BOM 物料库存、动态目录及图库管理**。

全栈采用 **零第三方依赖** 架构：后端仅基于 Node.js 原生内置模块（`node:http` + `node:sqlite` + `node:crypto`），前端采用原生 HTML / CSS（海蓝 + 瓷白 + 液态玻璃响应式视觉）与前后端同构 JavaScript 计价引擎，无需 `npm install` 即可开箱运行。

---

## 核心特性

### 1. C 端在线选配与自助查单（`index.html`）
- **L1 → L4 四级动态目录架构**
  - **L1 独立首屏**：清晰呈现四大业务入口（`PS4版型手柄改装`、`PS5版型手柄改装`、`寄改手柄`、`售后维修`），底层数据按 `serviceType` 独立隔离。
  - **L2 双态总览与悬浮差价导航**：顶部 6 宫格模块总览卡 + 向下滚动自动浮现的液态玻璃胶囊导航条，实时计算并高亮各模块加配差价。
  - **L3 / L4 标配与加配对照**：直观对比基础标配与可选升级方案，替换型加配自动免除左侧标配必选校验。
- **灵活互斥与叠加选配规则**：支持同一部位下「同组互斥、异组叠加」（例如摇杆同时勾选减阻尼与特挑/定制方案），服务端向公共接口输出时自动脱敏为匿名 `mutexToken`。
- **实拍图文与视频预览**：支持按方案或选项分组查看高清实拍图与 B 站实拍视频。
- **配置单生成与 5 步订单追踪**：一键提交生成标准配置单、私密访问链接（`#order=<token>`）与找回查询码；未锁单前支持客户自助修改或取消；支持 `待确认 → 已锁单备料 → 装机中 → 已发货 → 已收货` 全流程进度展示，并内置单顾客进行中订单上限保护（最多 3 笔未完成订单）。

### 2. B 端工坊管理后台（`admin.html`）
- **订单出单台**：订单状态流转、一键锁单并按 BOM 自动扣减库存、解锁/取消自动回退库存（`已发货` / `已收货` 删单严格保护不退库存）、订单修订历史对比与查询码重置。
- **全层级选配分级管理**：可视化对 L1~L4 各级节点执行新增、软下架 / 一键重新上架、重命名、排序及互斥组配置，无需改代码即可上下新配件。
- **实时库存、详情图库与价格管理**：28+ 项物料库存预警与盘点；SQLite 图片 BLOB 与外链视频独立存取；多版本价目表与订单报价快照隔离（调价不影响历史订单金额与明细）。

### 3. 工程与安全保障
- **前后端同构引擎（`js/catalog.js` & `js/catalog-v2.js`）**：前后端共用同一套计价、互斥校验与 BOM 拆解逻辑；服务端下单/改单全部独立重算，绝不信任客户端上传的金额。
- **安全机制**：管理员密码 `scrypt` 哈希存储、客户查询码 `AES-256-GCM` 加密落库、`HttpOnly` 会话 Cookie、写接口同源 CSRF 校验、按 IP 登录与查单防暴力破解限流锁定。
- **自动化验证与平滑运维**：内置 220+ 项功能验收自测与 4 轮并发/边界鲁棒性压测（全程使用临时库，不污染本地数据），支持 SQLite 在线热备份与失败自动回滚发布。

---

## 界面预览（移动端竖屏实拍）

| L1 独立首屏服务入口 | L2 模块总览与差价高亮 | 配置单抽屉与 5 步进度 | B 端手机管理后台 |
| :---: | :---: | :---: | :---: |
| <img src="./preview-mobile/01_l1_home.png" width="200" alt="L1 独立首屏" /> | <img src="./preview-mobile/02_ps4_l2_preview.png" width="200" alt="L2 预览框" /> | <img src="./preview-mobile/05_order_sheet.png" width="200" alt="配置单抽屉" /> | <img src="./preview-mobile/06_admin_mobile.png" width="200" alt="管理后台" /> |

---

## 目录结构

```text
ocstudio/
├── server.js                 # Node 原生后端服务（node:http + node:sqlite + node:crypto）
├── package.json              # 项目元信息与运行脚本（零第三方依赖）
├── index.html                # C 端客户在线选配与查单页面
├── admin.html                # B 端工坊订单、目录、库存、图库与价格管理后台
├── css/
│   └── style.css             # 响应式视觉样式表（桌面端 + 移动端安全区适配）
├── js/
│   ├── catalog.js            # 基准价目表、BOM 兼容层与前端 API 客户端
│   └── catalog-v2.js         # 前后端同构 L1~L4 动态目录、互斥脱敏、计价与 BOM 引擎
├── assets/
│   ├── logo.png              # 品牌 Logo
│   └── seed-media/           # 首次建库默认写入的种子实拍图
├── scripts/
│   ├── test-all.js           # npm test 一键全量自动化测试入口
│   ├── selftest.js           # 核心业务与安全边界验收自测
│   ├── robustness.js         # 四轮并发、幂等与异常输入鲁棒性压测
│   └── backup.js             # SQLite 在线热备份与历史备份轮转脚本
├── deploy/
│   ├── nginx-order.conf      # Nginx 子路径（/order/）反向代理配置片段
│   ├── jinghai-order.service # systemd 守护进程服务单元
│   ├── deploy.sh             # 一键测试 → 线上热备份 → 同步发布 → 健康检查/自动回滚
│   ├── rollback.sh           # 一键手动回滚至上一版代码
│   └── README.md             # 服务器部署与日常运维手册
└── preview-mobile/           # 移动端（390×844）真实渲染预览截图
```

---

## 快速开始

### 环境要求
- **Node.js `>= 22.13.0`**（使用内置 `node:sqlite`，无需安装任何 npm 依赖包；若在低版本 Node 环境运行，可自行安装 `better-sqlite3` 作为自动回退驱动）。

### 本地启动

```bash
# 克隆仓库
git clone https://github.com/duringp/ocstudio.git
cd ocstudio

# 启动服务（默认监听 http://127.0.0.1:8090，首次启动自动初始化 data/studio.db）
npm start

# 开发模式（文件变更自动重启）
npm run dev
```

启动后访问：
- **C 端选配首页**：`http://127.0.0.1:8090/`
- **B 端管理后台**：`http://127.0.0.1:8090/admin.html`（首次建库默认初始密码为 `*******`，亦可通过环境变量 `JH_ADMIN_INITIAL_PASSWORD` 指定，上线后请立即在后台修改密码）
- **健康检查接口**：`http://127.0.0.1:8090/api/health`

### 运行自动化测试

```bash
# 一键运行验收自测 + 四轮鲁棒性压测（自动创建隔离临时库，不触碰 data/studio.db）
npm test
```

---

## 环境变量配置

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | 服务端监听地址（生产环境建议保持 `127.0.0.1` 并由 Nginx 反代） |
| `PORT` | `8090` | 服务端监听端口 |
| `DB_PATH` | `./data/studio.db` | SQLite 数据库文件路径（本地 `data/` 目录已被 `.gitignore` 排除） |
| `PUBLIC_BASE_PATH` | 空 | 对外挂载子路径（如 `/order`）；Nginx 已透传 `X-Forwarded-Prefix` 时可省略 |
| `JH_ADMIN_INITIAL_PASSWORD` | `*******` | **仅首次建库**时写入的管理员初始密码 |
| `COOKIE_SECURE` | 自动 | 设为 `1` 时强制会话 Cookie 携带 `Secure` 属性（默认按 `X-Forwarded-Proto` 自动判断） |
| `JH_DATA_ENC_KEY` | 自动生成 | 可选 64 位十六进制查询码加密密钥；不设置时首次建库自动生成并保存在数据库 `settings` 表中 |

---

## 生产部署与备份

生产环境推荐使用 **systemd + Nginx 子路径反向代理** 部署，完整初始化步骤、Nginx 配置、定时热备份与故障排查请参阅 [deploy/README.md](./deploy/README.md)。

```bash
# 本地一键发布（自动执行本地全量测试 → 远端数据库热备份 → 同步代码 → 健康检查，失败自动回滚）
./deploy/deploy.sh

# 手动回滚到上一版代码（保留线上数据库不动）
./deploy/rollback.sh

# 手动执行数据库在线热备份
DB_PATH=./data/studio.db BACKUP_DIR=./backups KEEP=30 npm run backup
```
