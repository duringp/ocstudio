#!/usr/bin/env bash
# 海洋手柄工坊 · 手动回滚到上一次发布前的代码（数据库不动）
#   ./deploy/rollback.sh
set -euo pipefail
SSH_TARGET="${SSH_TARGET:-jinghai}"
REMOTE_DIR="${REMOTE_DIR:-/opt/jinghai-studio}"

ssh "${SSH_TARGET}" "test -d ${REMOTE_DIR}.prev || { echo '没有可回滚的上一版（${REMOTE_DIR}.prev 不存在）'; exit 1; }
  sudo rsync -a --delete ${REMOTE_DIR}.prev/ ${REMOTE_DIR}/ && sudo systemctl restart jinghai-order && sleep 2 && curl -fsS http://127.0.0.1:8090/api/health && echo"
echo "==> 已回滚到上一版代码"
