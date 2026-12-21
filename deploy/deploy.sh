#!/usr/bin/env bash
# 海洋手柄工坊 · 一键发布脚本（在本地 Mac 上执行）
#
# 用法：
#   ./deploy/deploy.sh                    # 默认发布到 ~/.ssh/config 中的 jinghai（ubuntu@119.91.63.248）
#   SKIP_TESTS=1 ./deploy/deploy.sh       # 跳过本地自动化测试（不推荐）
#
# 流程（任何一步失败都会停止，线上不受影响）：
#   1. 本地跑完整自动化测试（npm test）
#   2. 线上数据库热备份（/var/backups/jinghai-studio/pre-deploy，保留最近 10 份）
#   3. 保留当前线上代码到 /opt/jinghai-studio.prev（用于一键回滚）
#   4. rsync 新代码（绝不覆盖数据库）→ 重启服务
#   5. 健康检查 + 版本核对；失败则自动回滚到上一版代码并重启
#
# 数据库迁移只做「加列 / 回填」，旧版代码可直接读新库，因此回滚代码无需回滚数据库。
set -euo pipefail

SSH_TARGET="${SSH_TARGET:-jinghai}"   # ~/.ssh/config 中的别名：ubuntu@119.91.63.248 + 部署密钥
REMOTE_DIR="${REMOTE_DIR:-/opt/jinghai-studio}"
REMOTE_DB="${REMOTE_DB:-/var/lib/jinghai-studio/studio.db}"
NODE_BIN="/usr/local/bin/node --disable-warning=ExperimentalWarning"
LOCAL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
LOCAL_VERSION="$(node -p "require('${LOCAL_DIR}/package.json').version")"

if [ "${SKIP_TESTS:-0}" != "1" ]; then
  echo "==> [1/5] 本地自动化测试"
  (cd "${LOCAL_DIR}" && npm test --silent)
else
  echo "==> [1/5] 已跳过本地测试（SKIP_TESTS=1）"
fi

echo "==> [2/5] 线上数据库热备份"
ssh "${SSH_TARGET}" "sudo mkdir -p /var/backups/jinghai-studio/pre-deploy && cd ${REMOTE_DIR} && sudo DB_PATH=${REMOTE_DB} BACKUP_DIR=/var/backups/jinghai-studio/pre-deploy KEEP=10 ${NODE_BIN} scripts/backup.js"

echo "==> [3/5] 保留当前线上代码（用于回滚）"
ssh "${SSH_TARGET}" "sudo rsync -a --delete ${REMOTE_DIR}/ ${REMOTE_DIR}.prev/"

echo "==> [4/5] 同步 v${LOCAL_VERSION}：${LOCAL_DIR} → ${SSH_TARGET}:${REMOTE_DIR}"
rsync -az --delete \
  --exclude '.git/' \
  --exclude 'node_modules/' \
  --exclude 'data/' \
  --exclude '*.db' --exclude '*.db-wal' --exclude '*.db-shm' \
  --exclude '.DS_Store' \
  --exclude 'preview-mobile/' \
  --exclude '*.md' \
  --rsync-path="sudo rsync" \
  "${LOCAL_DIR}/" "${SSH_TARGET}:${REMOTE_DIR}/"

echo "==> [5/5] 重载 Nginx、重启服务并健康检查"
if ssh "${SSH_TARGET}" "sudo nginx -t && sudo systemctl reload nginx && sudo systemctl restart jinghai-order && for i in \$(seq 1 15); do
      sleep 1
      out=\$(curl -fsS http://127.0.0.1:8090/api/health 2>/dev/null) && echo \"\$out\" | grep -q '\"version\":\"${LOCAL_VERSION}\"' && { echo \"\$out\"; exit 0; }
    done; echo '健康检查失败'; sudo journalctl -u jinghai-order -n 30 --no-pager; exit 1"; then
  ssh "${SSH_TARGET}" "curl -fsSk -o /dev/null -w 'via nginx /order/api/health -> %{http_code}\n' https://119.91.63.248/order/api/health"
  echo "==> 发布完成 v${LOCAL_VERSION}：https://119.91.63.248/order/"
else
  echo "!!! 新版本启动失败，正在自动回滚到上一版代码…"
  ssh "${SSH_TARGET}" "sudo rsync -a --delete ${REMOTE_DIR}.prev/ ${REMOTE_DIR}/ && sudo systemctl restart jinghai-order && sleep 2 && curl -fsS http://127.0.0.1:8090/api/health"
  echo "!!! 已回滚，线上恢复为上一版。请根据上面的日志排查后再发布。"
  exit 1
fi
