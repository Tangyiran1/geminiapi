# Gemini 自助充值页（Cloudflare Workers）

- `public/index.html`：充值页面（卡密查询余额 → 填写 Google 账号提交 → 自动轮询任务进度 / 取消排队）
- `src/worker.js`：服务端代理 `/api/gateway`，注入 API Key 后转发到 `https://ai.nbvil.com/api/gateway`
  （上游不支持浏览器跨域，且 API Key 不能暴露在前端，所以必须经过 Worker）

## 一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sindricn/geminiapi)

点按钮后登录 Cloudflare，按提示填写 `API_KEY`（运营方发放的 API Key），确认即可。Cloudflare 会在你的 GitHub 账号下复制一份仓库，并自动构建部署；之后往该仓库推送代码会自动重新部署。

## 手动部署

```bash
npm i -g wrangler        # 或用 npx wrangler
wrangler login
wrangler secret put API_KEY   # 粘贴运营方发放的 API Key
wrangler deploy
```

部署后可在 Cloudflare 后台 Workers → 设置 → 域和路由 绑定自定义域名。

## 本地调试

```bash
echo 'API_KEY=你的key' > .dev.vars
wrangler dev
```

## 说明

- 代理只允许 5 个 action，并只透传文档规定的字段；拒绝跨站请求。
- 提交遇到 5xx/超时不会自动重试，而是提示用户并刷新任务列表，避免重复扣点。
- 轮询间隔 30 秒（排队中 60 秒），最长 20 分钟。
- 主地址 `UPSTREAM` 连接失败、超时、返回非 JSON 或 502/503/504 时，自动改用备用地址 `UPSTREAM_BACKUP`；业务错误不切换。提交任务只在确定未受理（503）时才切换，其他情况提示用户先刷新任务列表，避免重复扣点。
- 卡密会保存在浏览器 localStorage，也支持 `?key=你的卡密` 直接带入。
- 建议在 Cloudflare 后台为 `/api/*` 加一条速率限制规则（WAF → Rate limiting）。
