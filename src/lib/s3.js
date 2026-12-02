// The five S3 calls we need (MinIO in Docker, AWS S3, Cloudflare R2…), signed with AWS Signature Version 4.
const crypto = require("crypto");
const { S3 } = require("../config");
const { fail } = require("./errors");

const REGION = process.env.S3_REGION || "us-east-1";
const sha = (x) => crypto.createHash("sha256").update(x).digest("hex");
const hmac = (k, x) => crypto.createHmac("sha256", k).update(x).digest();
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

// The headers of a signed request. Exported for the unit test (AWS's own example).
function sign({ method, url, headers = {}, bodyHash, now = new Date(), region = REGION, accessKey = S3.ACCESS_KEY, secretKey = S3.SECRET_KEY }) {
  const at = now.toISOString().replace(/[-:]|\.\d{3}/g, ""), day = at.slice(0, 8), u = new URL(url);
  const all = { host: u.host, "x-amz-content-sha256": bodyHash, "x-amz-date": at, ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])) };
  const names = Object.keys(all).sort(), signed = names.join(";"), scope = `${day}/${region}/s3/aws4_request`;
  const query = [...u.searchParams].map(([k, v]) => `${enc(k)}=${enc(v)}`).sort().join("&");
  const request = [method, u.pathname, query, ...names.map((n) => `${n}:${all[n]}`), "", signed, bodyHash].join("\n");
  const key = [day, region, "s3", "aws4_request"].reduce((k, x) => hmac(k, x), `AWS4${secretKey}`);
  const signature = hmac(key, ["AWS4-HMAC-SHA256", at, scope, sha(request)].join("\n")).toString("hex");
  const { host, ...send } = all;
  return { ...send, Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signed}, Signature=${signature}`, host };
}

async function call(method, key, { body, type, query = {} } = {}) {
  const url = new URL(`${S3.ENDPOINT.replace(/\/$/, "")}/${S3.BUCKET}${key ? "/" + key.split("/").map(enc).join("/") : ""}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const { host: _host, ...headers } = sign({ method, url: url.href, headers: type ? { "Content-Type": type } : {}, bodyHash: sha(body || "") });
  return fetch(url, { method, headers, body, signal: AbortSignal.timeout(120000) }).catch(() => { throw fail(502, "The file storage can't be reached"); });
}
const ok = async (res, what) => { if (!res.ok) throw fail(res.status === 404 ? 404 : 502, res.status === 404 ? "File not found" : `File storage: ${what} failed (${res.status})`); return res; };

const put = async (key, buffer, type) => { await ok(await call("PUT", key, { body: buffer, type }), "save"); };
const get = async (key) => Buffer.from(await (await ok(await call("GET", key), "read")).arrayBuffer());
const remove = async (key) => { await ok(await call("DELETE", key), "delete"); };
const exists = async () => (await call("HEAD", "")).ok;
async function list(prefix) {
  const keys = [];
  let token = "";
  do {
    const xml = await (await ok(await call("GET", "", { query: { "list-type": "2", prefix, ...(token ? { "continuation-token": token } : {}) } }), "list")).text();
    keys.push(...[...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1].replace(/&amp;/g, "&")));
    token = /<NextContinuationToken>([^<]+)</.exec(xml)?.[1] || "";
  } while (token);
  return keys;
}

module.exports = { put, get, remove, exists, list, sign };
