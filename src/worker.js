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

  const primary = env.UPSTREAM || DEFAULT_PRIMARY;
  const backup = env.UPSTREAM_BACKUP === undefined ? DEFAULT_BACKUP : env.UPSTREAM_BACKUP;

  let r = await callUpstream(primary, apiKey, out);
  if (!r.ok && backup && backup !== primary && canFailover(action, r)) {
    r = await callUpstream(backup, apiKey, out);
  }

  if (!r.ok) {
    if (action === "submit_task" && r.ambiguous) {
      return fail("提交结果未确认，任务可能已受理并扣点。请勿重复提交，先刷新任务列表确认。", 504);
    }
    return fail(r.message, r.status);
  }
  // 401 是本站 API Key 问题，不要把细节暴露给用户
  if (r.status === 401) return fail("服务配置错误，请联系管理员", 500);
  return json(r.data, r.status);
}

const DEFAULT_PRIMARY = "https://ai.nbvil.com/api/gateway";
const DEFAULT_BACKUP = "https://ai.nbvil.dpdns.org/api/gateway";
const UPSTREAM_TIMEOUT_MS = 20000; // 上游自身 18 秒超时返回 504，这里稍留余量

// 调一次上游。ok=true 表示拿到了 JSON 业务结果（不论 success 真假）。
// 失败时 ambiguous=true 表示请求可能已被上游处理（对 submit_task 不能直接重试）。
async function callUpstream(url, apiKey, payload) {
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(payload),
      redirect: "manual", // 文档要求不要依赖跳转（跳转会丢 Authorization / POST 变 GET）
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (e) {
    const timeout = e && (e.name === "TimeoutError" || e.name === "AbortError");
    return { ok: false, status: timeout ? 504 : 502, ambiguous: true,
             message: timeout ? "上游响应超时，请稍后重试" : "上游连接失败，请稍后重试" };
  }
  const text = await res.text().catch(() => "");
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (data && typeof data === "object" && ![502, 503, 504].includes(res.status)) {
    return { ok: true, status: res.status, data };
  }
  // 503 = 服务未配置/未启用，请求未被受理；其余 5xx、跳转、非 JSON 都可能已受理
  return { ok: false, status: res.status >= 500 ? res.status : 502, ambiguous: res.status !== 503,
           message: (data && data.message) || `上游返回异常（HTTP ${res.status}），请稍后重试` };
}

// 文档：连接失败/超时、非 JSON、502/503/504 时可改用备用地址。
// submit_task 只有在确定未被受理（503）时才切换，避免重复扣点。
function canFailover(action, r) {
  if (action === "submit_task") return !r.ambiguous;
  return true;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/gateway") return handleGateway(request, env);
    if (url.pathname.startsWith("/api/")) return fail("Not Found", 404);
    return env.ASSETS.fetch(request);
  },
};
