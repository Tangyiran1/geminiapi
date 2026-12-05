// Cloudflare Worker：静态页面 + 上游网关代理
// 浏览器 -> POST /api/gateway -> 本 Worker（注入 API Key）-> ai.nbvil.com/api/gateway

const ALLOWED = {
  get_balance: [],
  get_my_tasks: [],
  submit_task: ["email", "password", "twofa", "task_type"],
  get_status: ["task_id"],
  cancel_task: ["task_id"],
};

// 卡密：6–128 位、不含空白字符；是否有效由上游判断
const CDKEY_RE = /^\S{6,128}$/;
const TASK_RE = /^TK-[A-Za-z0-9-]{1,64}$/;
const MAX_BODY = 8 * 1024;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

const fail = (message, status = 400) => json({ success: false, message }, status);

async function handleGateway(request, env) {
  if (request.method !== "POST") return fail("Method Not Allowed", 405);
  const apiKey = typeof env.API_KEY === "string" ? env.API_KEY.trim() : "";
  if (!apiKey) {
    // 只列出变量名（不含值），方便排查变量是否加在了正确的位置
    const names = Object.keys(env).filter((k) => k !== "ASSETS").join(", ") || "无";
    return fail(`服务未配置 API_KEY，请联系管理员（当前可见变量：${names}）`, 500);
  }

  // 只接受同源请求，防止别的网站借用本代理
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) return fail("Forbidden", 403);

  const ct = request.headers.get("content-type") || "";
  if (!ct.includes("application/json")) return fail("Content-Type 必须为 application/json", 415);

  const raw = await request.text();
  if (raw.length > MAX_BODY) return fail("请求体过大", 413);

  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return fail("JSON 格式错误");
  }

  const action = body?.action;
  if (!Object.hasOwn(ALLOWED, action)) return fail("不支持的操作");

  const cdkey = typeof body.cdkey === "string" ? body.cdkey.trim() : "";
  if (!CDKEY_RE.test(cdkey)) return fail("卡密格式不正确（6–128 位，不能包含空格）");

  // 只透传白名单字段
  const out = { action, cdkey };
  for (const f of ALLOWED[action]) {
    if (body[f] !== undefined && body[f] !== null && body[f] !== "") out[f] = String(body[f]);
  }

  if (action === "get_status" || action === "cancel_task") {
    if (!TASK_RE.test(out.task_id || "")) return fail("任务 ID 格式不正确");
  }
  if (action === "submit_task") {
    if (!out.email || out.email.length > 254) return fail("请填写正确的邮箱");
    if (!out.password || out.password.length > 256) return fail("请填写密码");
    if (!out.twofa) return fail("请填写 2FA 密钥或备用码");
    out.task_type = "sub3";
  }

  let upstream;
  try {
    upstream = await fetch(env.UPSTREAM || "https://ai.nbvil.com/api/gateway", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(out),
    });
  } catch {
    return fail("上游连接失败，请稍后重试", 502);
  }

  const text = await upstream.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return fail(`上游返回异常（HTTP ${upstream.status}）`, upstream.status >= 500 ? upstream.status : 502);
  }
  // 401 是本站 API Key 问题，不要把细节暴露给用户
  if (upstream.status === 401) return fail("服务配置错误，请联系管理员", 500);
  return json(data, upstream.status);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/gateway") return handleGateway(request, env);
    if (url.pathname.startsWith("/api/")) return fail("Not Found", 404);
    return env.ASSETS.fetch(request);
  },
};
