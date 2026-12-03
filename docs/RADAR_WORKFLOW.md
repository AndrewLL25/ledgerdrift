# LedgerDrift 本地开发与云端监控雷达闭环说明

## 共享资源 ID
- **Google Drive 文件夹**：`AI SaaS 商业需求雷达 (Reddit)`（ID：`1Lgzj4AhI6u6xywenFhsUSQxzmY-ewUfV`）
- **共享监控雷达日志**：`LedgerDrift_每日监控雷达日志.md`（固定 File ID：`1WXVsfK6ByPIOoi_z6ejjXBXkWem1fGe8`）
- **线上生产站点**：https://ledgerdrift.llandrew0925.workers.dev/
- **GitHub 自动部署仓库**：https://github.com/AndrewLL25/ledgerdrift（推送 `main` 分支后约 30 秒 Cloudflare Workers 自动上线）

## 日常 3 步迭代闭环
1. **拉取最新雷达日志**：
   ```bash
   bash scripts/sync-radar-log.sh
   ```
   （或在 Antigravity 对话里直接说：“同步监控雷达日志并更新 engine.js”，会自动调用已保存的 `ledgerdrift-radar-sync` 技能。）
2. **合入新费项并跑全量校验**：
   ```bash
   node test-engine.js
   ```
3. **推送上线（触发 Cloudflare 自动部署）**：
   ```bash
   git add engine.js test-engine.js
   git commit -m "Sync new 3PL fee aliases from radar log"
   git push origin main
   ```

> 注意：`docs/`、`scripts/` 和 `test-engine.js` 均已写入 `.assetsignore`，不会发布到公网静态站点。
