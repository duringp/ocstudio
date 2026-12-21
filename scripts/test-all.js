#!/usr/bin/env node
/**
 * 一键跑完全部自动化测试：npm test
 *   1. 用临时数据库拉起独立服务 → 跑验收自测（selftest）
 *   2. 跑四轮鲁棒性压测（robustness，自带临时服务）
 * 全程不碰 data/studio.db；任一环节失败即以非 0 退出（deploy.sh 发布前会自动调用）。
 */
'use strict';
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jh-test-all-'));
  const port = 19800 + Math.floor(Math.random() * 150);
  const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DB_PATH: path.join(dir, 'studio.db') },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let srvErr = '';
  srv.stderr.on('data', (d) => { srvErr += d; });
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try { up = (await fetch(`http://127.0.0.1:${port}/api/health`)).ok; } catch { /* wait */ }
    if (!up) await sleep(50);
  }
  if (!up) {
    console.error('测试服务启动失败：\n', srvErr);
    process.exit(2);
  }

  console.log('━━━━━━━━ 验收自测 selftest ━━━━━━━━');
  const st = spawnSync(process.execPath, ['scripts/selftest.js'], {
    cwd: ROOT, env: { ...process.env, BASE: `http://127.0.0.1:${port}` }, encoding: 'utf8'
  });
  srv.kill('SIGTERM');
  await new Promise((r) => srv.once('exit', r));
  fs.rmSync(dir, { recursive: true, force: true });
  const stOut = `${st.stdout || ''}${st.stderr || ''}`;
  stOut.split('\n').filter((l) => !l.includes('✅') && /❌|结果|自测脚本异常/.test(l)).forEach((l) => console.log(l));
  if (srvErr.trim()) console.log(`[server stderr]\n${srvErr.slice(0, 1500)}`);

  console.log('━━━━━━━━ 鲁棒性压测 robustness ━━━━━━━━');
  const rb = spawnSync(process.execPath, ['scripts/robustness.js'], { cwd: ROOT, encoding: 'utf8' });
  const rbOut = `${rb.stdout || ''}${rb.stderr || ''}`;
  rbOut.split('\n').filter((l) => !l.includes('✅') && /❌|汇总|测试脚本异常|server stderr/.test(l)).forEach((l) => console.log(l));

  const ok = st.status === 0 && rb.status === 0;
  console.log(ok ? '\n✅ 全部测试通过' : '\n❌ 存在失败用例，请先修复再发布');
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
