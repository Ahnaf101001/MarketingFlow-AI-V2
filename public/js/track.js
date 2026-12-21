// The public tracking page (/track/<order no.>?s=<shop key>): the order number from the address, the phone's last 4
// digits from the customer, then the status, steps, items and updates. Nothing personal is ever sent to this page.
(() => {
  const $ = (id) => document.getElementById(id);
  const orderNo = decodeURIComponent(location.pathname.split("/").filter(Boolean)[1] || "");
  const shop = new URLSearchParams(location.search).get("s") || "";
  $("no").textContent = "#" + orderNo;
  const when = (x) => { const d = new Date(x); return isNaN(d) ? "" : d.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); };
  const li = (text, cls) => { const el = document.createElement("li"); el.textContent = text; if (cls) el.className = cls; return el; };

  function show(v) {
    document.title = `${v.shop ? v.shop + " · " : ""}Order #${v.orderNo}`;
    if (v.logo) { $("logo").src = v.logo; $("logo").hidden = false; }
    $("shop").textContent = v.shop ? `${v.shop} · Order #${v.orderNo}` : `Order #${v.orderNo}`;
    $("label").textContent = v.label;
    $("stopped").hidden = !v.stopped; $("stopped").textContent = v.stopped || "";
    $("courier").textContent = v.courier ? `Courier: ${v.courier}${v.trackingNo ? " · " + v.trackingNo : ""}` : "";
    $("steps").replaceChildren(...v.steps.map((s) => li(s.label, s.done ? "done" : "")));
    $("items").replaceChildren(...v.items.map((i) => { const tr = document.createElement("tr"); const a = document.createElement("td"); a.textContent = i.option ? `${i.name} (${i.option})` : i.name; const b = document.createElement("td"); b.className = "q"; b.textContent = `× ${i.qty}`; tr.append(a, b); return tr; }));
    $("tl").replaceChildren(...v.timeline.slice().reverse().map((t) => li(`${when(t.at)} · ${t.text}`)));
    $("result").hidden = $("itemsCard").hidden = $("tlCard").hidden = false;
  }

  async function load(d) {
    $("err").textContent = "";
    const r = await fetch(`/track/${encodeURIComponent(orderNo)}/status?d=${encodeURIComponent(d)}${shop ? `&s=${encodeURIComponent(shop)}` : ""}`, { headers: { "ngrok-skip-browser-warning": "1" } });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) { $("err").textContent = body.error || "Not found"; $("result").hidden = $("itemsCard").hidden = $("tlCard").hidden = true; return; }
    sessionStorage.setItem(`track:${orderNo}`, d);
    show(body);
  }
  $("f").addEventListener("submit", (e) => { e.preventDefault(); const d = $("d").value.replace(/\D/g, ""); if (d.length === 4) load(d); else $("err").textContent = "Enter 4 digits"; });
  const kept = sessionStorage.getItem(`track:${orderNo}`);
  if (kept) { $("d").value = kept; load(kept); }
})();
