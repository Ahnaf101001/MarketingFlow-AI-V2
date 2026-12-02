// Talking to the server. Every function throws an Error with the server's message if something fails.

async function send(url, { method = "GET", body } = {}) {
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "Content-Type": "application/json", ...(method === "POST" ? { "X-Later": "1" } : {}) } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).catch(() => { throw new Error("Can't reach the server. Check your internet and try again."); });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

// Sensitive actions (refunds, roles, paid AI): the server asks for a code, then the same request is sent again
let askCode = null;
export const onMfa = (fn) => { askCode = fn; };

// A slow answer (the AI is still writing): the server keeps it, we ask until it is there
async function whole(url, options) {
  let r = await send(url, options), lost = 0;
  while (r.res.status === 202 && r.data.later) {
    const id = r.data.later;
    await new Promise((done) => setTimeout(done, 2500));
    try { r = await send(`/api/later/${id}`); lost = 0; } catch (e) { if (++lost > 8) throw e; } // a short break in the internet
  }
  return r;
}

export async function api(url, options = {}) {
  let { res, data } = await whole(url, options);
  if (res.status === 403 && data.code === "MFA_REAUTH" && askCode) {
    const code = await askCode();
    if (!code) throw new Error("Cancelled");
    const proof = await send("/api/auth/mfa", { method: "POST", body: { code } });
    if (!proof.res.ok) throw new Error(proof.data.error || "Wrong code");
    ({ res, data } = await whole(url, options));
  }
  if (res.status === 403 && data.code === "MFA_SETUP" && location.hash !== "#security" && !url.startsWith("/api/admin")) location.hash = "security"; // the workspace asks for two-step login
  if (res.status === 401 && ["LOGIN_REQUIRED", "MFA_REQUIRED"].includes(data.code) && !url.startsWith("/api/auth/")) window.dispatchEvent(new Event("logged-out"));
  if (res.status === 403 && data.code === "ACCOUNT_BLOCKED") location.reload(); // suspended or plan ended: show that screen
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { code: data.code });
  return data;
}

export const get = (url) => api(url);
export const post = (url, body = {}) => api(url, { method: "POST", body });
export const put = (url, body = {}) => api(url, { method: "PUT", body });
export const del = (url, body) => api(url, { method: "DELETE", body });

// Upload photos/videos. Returns the saved media records.
export async function uploadFiles(files) {
  const form = new FormData();
  for (const f of files) form.append("files", f, f.name);
  const res = await fetch("/api/media", { method: "POST", credentials: "same-origin", body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Upload failed");
  return data;
}
