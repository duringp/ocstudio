# 鲸海工作室选配与出单系统 · 腾讯云部署手册

> 目标：在 **不影响现有 `/` 与 `/home` 业务、不改动 80/443 监听** 的前提下，把系统挂载到
> `https://119.91.63.248/order/`，后端只监听 `127.0.0.1:8090`。

## 目录结构

```text
鲸海工作室官网/
├── server.js                 # 后端（零第三方依赖：node:http + node:sqlite + node:crypto）
├── package.json
├── index.html / admin.html   # 前端页面（已对接 ./api/...）
├── css/ js/ assets/          # 静态资源（js/catalog.js 前后端共用计价 / BOM 规则）
├── scripts/
│   ├── test-all.js           # npm test：一键跑完全部测试
│   ├── selftest.js           # 验收自测（146 项）
│   ├── robustness.js         # 鲁棒性压测（137 项，4 轮）
│   └── backup.js             # SQLite 在线热备份 + 轮转
└── deploy/
    ├── nginx-order.conf      # Nginx 子路径片段（粘进现有 443 server 块）
    ├── jinghai-order.service # systemd 守护
    ├── deploy.sh             # 一键发布（测试 → 备份 → 发布 → 健康检查 → 失败自动回滚）
    └── rollback.sh           # 手动回滚到上一版代码
```

## 一、一次性初始化（只做一次）

### 1. 安装 Node.js ≥ 22.13（内置 `node:sqlite`，无需 npm install）

线上已安装官方二进制 **v22.23.5 → `/usr/local/bin/node`**（版本与校验和取自 nodejs.org，安装包走 npmmirror 国内镜像）：

```bash
V=v22.23.5; F=node-$V-linux-x64.tar.xz; cd /tmp
curl -fsSL https://nodejs.org/dist/$V/SHASUMS256.txt | grep " $F$" > node.sha
curl -fsSLo $F https://registry.npmmirror.com/-/binary/node/$V/$F && sha256sum -c node.sha
sudo tar -xJf $F -C /usr/local --strip-components=1 --exclude=CHANGELOG.md --exclude=LICENSE --exclude=README.md
node -v && node -e "require('node:sqlite'); console.log('sqlite OK')"
```

> 若无法升级 Node，可在项目目录执行 `npm i better-sqlite3`，`server.js` 会自动回退使用它。

### 2. 上传代码

```bash
# 本地 Mac 执行（首次需先在服务器建目录）
ssh jinghai "sudo mkdir -p /opt/jinghai-studio"     # jinghai = ~/.ssh/config 中的部署别名
./deploy/deploy.sh   # 首次 restart 会报服务不存在，忽略，继续下一步
```

### 3. 安装 systemd 服务

```bash
sudo cp /opt/jinghai-studio/deploy/jinghai-order.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now jinghai-order
systemctl status jinghai-order --no-pager
curl -s http://127.0.0.1:8090/api/health
```

数据库位于 `/var/lib/jinghai-studio/studio.db`（由 `StateDirectory` 自动创建），首次启动会自动：
建表 → 写入 28 项初始库存 → 写入初始管理员密码 `*******` 的 **scrypt 哈希**。

### 4. 接入 Nginx（只加一行 include，不动其他配置）

本服务器上各项目统一采用「在 IP 站点的 443 server 块里 include 项目自带片段」的方式（同 xinzhan-lab / zhuangdian）：

```bash
F=/etc/nginx/sites-available/default
sudo cp -a $F /etc/nginx/backup-default-$(date +%Y%m%d-%H%M%S).conf      # 先备份
# 在 include /opt/zhuangdian/nginx-location.conf; 下一行加入：
#     include /opt/jinghai-studio/deploy/nginx-order.conf;
sudo nginx -t && sudo systemctl reload nginx
```

> 已于 2026-11-27 完成上线，备份文件：`/etc/nginx/backup-default-20261127-233147.conf`。
> 回滚：删掉上面那一行 include → `sudo nginx -t && sudo systemctl reload nginx` → `sudo systemctl disable --now jinghai-order`。

### 5. 验证

```bash
curl -sk https://119.91.63.248/order/api/health
curl -sk -o /dev/null -w '%{http_code}\n' https://119.91.63.248/order/
curl -sk -o /dev/null -w '%{http_code}\n' https://119.91.63.248/order/admin.html
curl -sk -o /dev/null -w '%{http_code}\n' https://119.91.63.248/          # 原有业务仍应正常
```

> [!IMPORTANT]
> 上线后请立即登录后台 → 「修改密码」，替换初始密码 `*******`。

### 6. 每日自动备份（推荐）

```bash
sudo mkdir -p /var/backups/jinghai-studio
sudo crontab -e
# 追加一行：每天 03:30 备份，保留 30 份
30 3 * * * cd /opt/jinghai-studio && DB_PATH=/var/lib/jinghai-studio/studio.db BACKUP_DIR=/var/backups/jinghai-studio KEEP=30 /usr/local/bin/node scripts/backup.js >> /var/log/jinghai-backup.log 2>&1
```

恢复：`sudo systemctl stop jinghai-order && sudo cp /var/backups/jinghai-studio/studio-XXXX.db /var/lib/jinghai-studio/studio.db && sudo rm -f /var/lib/jinghai-studio/studio.db-wal /var/lib/jinghai-studio/studio.db-shm && sudo systemctl start jinghai-order`

## 二、日常发布

```bash
./deploy/deploy.sh      # 一条命令完成：本地全量测试 → 线上数据库备份 → 保留旧版代码 → 同步新代码 → 重启 → 健康检查
./deploy/rollback.sh    # 手动回滚到上一次发布前的代码（数据库不动）
```

- 发布前会自动跑 `npm test`，任何用例失败都不会发布（紧急情况可 `SKIP_TESTS=1 ./deploy/deploy.sh`，不推荐）。
- 每次发布前自动热备份线上库到 `/var/backups/jinghai-studio/pre-deploy/`（保留最近 10 份）。
- 新版本 15 秒内健康检查不通过（或版本号对不上）会**自动回滚**到上一版代码并重启。
- 数据库升级只会「加列 / 回填」，旧版代码也能读新库，所以回滚代码不需要回滚数据库。
- 发布前请把 `package.json` 的 `version` 加一位，健康检查会核对线上版本号。

## 三、改价方法（只改一处）

所有价格都在 [js/catalog.js](../js/catalog.js) 顶部的 `PRICE_TABLES`：

1. 复制最新一版（例如 `'2026-12-15'`），改成今天的日期，修改需要调整的数字；
2. 把 `CURRENT_PRICE_VERSION` 指向新日期；
3. 旧版本**不要删除**；
4. `npm test` 通过后执行 `./deploy/deploy.sh`。

改完后，选配页上所有价格标签、计价、配置单、后端校验都会自动跟随，不需要再改 `index.html`。

历史订单不受影响：每张订单在下单 / 修改时都会保存当时的报价快照，查看或复制配置单时显示下单时的价格。
旧版本价目表用来还原「快照功能上线前」的历史订单；总价对不上任何价目表的极老订单，只显示总价，不显示分项价格。

## 四、本地开发与自测

```bash
npm start      # http://127.0.0.1:8090/ 与 /admin.html（数据在 data/studio.db）
npm test       # 一键全量测试：验收自测 + 四轮鲁棒性压测，全程使用临时库，不碰 data/studio.db
```

## 五、运行与维护

- **健康检查**：`curl -s http://127.0.0.1:8090/api/health`，会返回版本号、数据库结构版本、价目表版本、运行时长；数据库不可用时返回 503。
- **业务日志**：下单、改单、取消、锁单、解锁、删单、重置查询码都会记一行审计日志：
  `journalctl -u jinghai-order | grep audit`
- **自动维护**：服务每 6 小时自动执行 `PRAGMA optimize` 并合并 WAL 日志，长期运行数据库不会膨胀。
- **数据库升级**：启动时自动执行（`settings.schema_version` 记录当前结构版本），无需手工改库。
- **查询码加密密钥**：保存在数据库 `settings.data_enc_key` 中，随每日备份一起备份；恢复备份即可恢复所有查询码。
  如果设置了 `JH_DATA_ENC_KEY` 环境变量且与库中密钥不一致，服务会**拒绝启动**，并在日志里说明原因，避免查询码静默失效。
- **后台轮询**：后台每 8 秒检查一次「订单变更戳」，只有出现新单、改单、取消等变化时才重新拉取订单列表，订单再多也不会拖慢后台。

## 六、环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | 监听地址（勿改为 0.0.0.0） |
| `PORT` | `8090` | 监听端口 |
| `DB_PATH` | `./data/studio.db` | SQLite 文件路径 |
| `PUBLIC_BASE_PATH` | 空 | 对外子路径（Cookie Path 用）；Nginx 已透传 `X-Forwarded-Prefix` 时可不设 |
| `JH_ADMIN_INITIAL_PASSWORD` | `*******` | **仅首次建库**时写入的初始密码 |
| `COOKIE_SECURE` | 自动 | 设为 `1` 强制 Cookie 带 `Secure`（默认按 `X-Forwarded-Proto` 判断） |
| `JH_DATA_ENC_KEY` | 不设置 | 可选，64 位十六进制的查询码加密密钥；不设置时自动生成并存入数据库（推荐不设置） |

## 七、常见问题

- **登录后立刻又要求登录**：检查 Nginx 是否传了 `X-Forwarded-Proto` / `X-Forwarded-Prefix`；Cookie Path 必须为 `/order/api`。
- **所有人共用一个限流 / 登录锁**：说明 Nginx 没有传 `X-Real-IP`，后端拿到的都是 127.0.0.1。
- **客户说找回订单提示「已临时锁定」**：同一配置码累计输错 10 次会锁定 15 分钟（防暴力猜码）。在后台该订单点「重置」查询码，把新码发给客户，锁定立即解除。
- **忘记管理员密码**：
  ```bash
  sudo systemctl stop jinghai-order
  sudo sqlite3 /var/lib/jinghai-studio/studio.db "DELETE FROM settings WHERE key='admin_password_hash'; DELETE FROM sessions;"
  sudo systemctl start jinghai-order   # 重新写入初始密码 *******（或 JH_ADMIN_INITIAL_PASSWORD）
  ```
- **查看日志**：`journalctl -u jinghai-order -f`
