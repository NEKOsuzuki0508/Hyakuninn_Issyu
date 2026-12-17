const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400"
};

const TTL_SECONDS = 7 * 24 * 60 * 60;
// precompiled
const LOAD_RE = /^\/api\/load\/([a-f0-9]{32})$/i;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });
}

function validList(list, min, max, length) {
  if (!Array.isArray(list) || list.length !== length) return false;
  const seen = new Set();
  for (const n of list) {
    if (!Number.isInteger(n) || n < min || n > max || seen.has(n)) return false;
    seen.add(n);
  }
  return true;
}

const LIST_SPECS = [["r",1,100,100],["b",1,20,20],["p",21,40,20],["y",41,60,20],["g",61,80,20],["o",81,100,20]];
function validData(d) {
  if (!d || !Number.isInteger(d.w) || d.w < 0 || d.w > 5) return false;
  for (const [k, min, max, len] of LIST_SPECS) if (!validList(d[k], min, max, len)) return false;
  return Number.isInteger(d.position) && d.position >= 0 && d.position <= (d.w === 0 ? 100 : 20);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
    if (!env?.SAVES) return json({ error: "KV binding SAVES is not configured." }, 500);

    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/api/save") {
      let data;
      try { data = await request.json(); }
      catch { return json({ error: "JSONの形式が正しくありません。" }, 400); }

      if (!validData(data)) return json({ error: "保存データの形式が正しくありません。" }, 400);

      const id = crypto.randomUUID().replaceAll("-", "");
      const createdAt = Date.now();
      const expiresAt = createdAt + TTL_SECONDS * 1000;
      await env.SAVES.put(id, JSON.stringify({ data, createdAt, expiresAt }), {
        expirationTtl: TTL_SECONDS
      });
      return json({ id, createdAt, expiresAt, ttlSeconds: TTL_SECONDS }, 201);
    }

    const match = request.method === "GET" ? url.pathname.match(LOAD_RE) : null;
    if (match) {
      const id = match[1].toLowerCase();
      const raw = await env.SAVES.get(id);
      if (!raw) return json({
        error: "保存データが見つかりません。IDが違うか、有効期限の7日間が過ぎています。"
      }, 404);
      // KV破損レコード (不正JSON/null/data欠落) 時は未処理例外にせず500で返す (バグ修正 B1-B3)
      let record;
      try { record = JSON.parse(raw); } catch { record = null; }
      if (!record || typeof record !== "object" || record.data === undefined) {
        return json({ error: "保存データが破損しています。" }, 500);
      }
      return json({ id, data: record.data, createdAt: record.createdAt, expiresAt: record.expiresAt });
    }

    return json({ error: "Not found" }, 404);
  }
};
