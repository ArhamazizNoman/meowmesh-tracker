import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
type SfLookupEntry = { cod: number; shipping: number; cod_fee: number; status: string; wc_id?: number };

// Strip PHP junk prepended before valid JSON (WPCode cache bug).
// PHP snippet always ends with }); — find last }); then scan for [ or {.
function parseWpJson(text: string): any {
  try { return JSON.parse(text); } catch { /* has prefix */ }
  // Find where PHP code ends (last }); before the JSON)
  const phpEnd = text.search(/\}\);\s*[\[{]/);
  if (phpEnd >= 0) {
    const jsonStart = text.slice(phpEnd).search(/[\[{]/);
    return JSON.parse(text.slice(phpEnd + jsonStart));
  }
  // Fallback: find first [ or { that yields valid JSON
  for (const ch of ["\n[", "\n{"]) {
    const i = text.lastIndexOf(ch);
    if (i >= 0) { try { return JSON.parse(text.slice(i + 1)); } catch { /* try next */ } }
  }
  throw new Error("No JSON found in WP response");
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  try {
    const sb = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const url    = new URL(req.url);
    const bdtNow = nowBDT();
    const todayStr = fmtDate(bdtNow);
    const from   = url.searchParams.get("from") || todayStr;
    const to     = url.searchParams.get("to")   || todayStr;
    const isToday = from === todayStr && to === todayStr;

    const cfg = {
      wcUrl:         Deno.env.get("WC_URL")!,
      wcKey:         Deno.env.get("WC_KEY")!,
      wcSecret:      Deno.env.get("WC_SECRET")!,
      sfKey:         Deno.env.get("SF_KEY")!,
      sfSecret:      Deno.env.get("SF_SECRET")!,
      metaToken:     Deno.env.get("META_TOKEN")!,
      metaAccountId: Deno.env.get("META_ACCOUNT_ID")!,
    };

    const mode = url.searchParams.get("mode");
    if (mode === "orders") {
      const orders = await fetchOrdersDetail(cfg, from, to, sb);
      return new Response(JSON.stringify({ orders, from, to }), {
        headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    // Day-by-day sales breakdown for the range (one row per day), cached in
    // daily_stats so only recent/missing days hit WooCommerce + Meta.
    if (mode === "daily") {
      let days;
      try {
        days = await getDailyBreakdownCached(cfg, sb, from, to, todayStr);
      } catch (_) {
        // Fallback: fully live (no cache) so the page still works if the table
        // migration hasn't been run or anything above fails.
        const [wcRaw, metaDaily] = await Promise.allSettled([
          fetchWooCommerce(cfg, from, to),
          fetchMetaDaily(cfg, from, to),
        ]);
        const agg = aggregateWcByDay(wcRaw.status === "fulfilled" ? wcRaw.value.orders : []);
        const spend = metaDaily.status === "fulfilled" ? metaDaily.value : {};
        days = [...eachDate(from, to)].map(d => {
          const w = agg[d] || { orders:0, items:0, sales:0, cancelled:0 };
          return { date:d, orders:w.orders, items:w.items, sales:w.sales, cancelled:w.cancelled, spendUsd: spend[d] || 0 };
        });
      }
      return new Response(JSON.stringify({ days, from, to }), {
        headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    // Fetch WC + consignment IDs in parallel with Meta
    const [wcRaw, sfIds, meta] = await Promise.allSettled([
      fetchWooCommerce(cfg, from, to),
      fetchConsignmentIds(cfg.wcUrl, from),
      fetchMeta(cfg, from, to),
    ]);

    const rawWc = wcRaw.status === "fulfilled" ? wcRaw.value : { orders: [], delivered: [] };
    const cidRows: CidRow[] = sfIds.status === "fulfilled" ? sfIds.value : [];

    // Query Supabase for order IDs that Steadfast has delivered
    const allOrderIds = rawWc.orders.map((o: any) => o.id).filter(Boolean);
    let sfDeliveredIds = new Set<number>();
    if (allOrderIds.length) {
      const { data: sfRows } = await sb
        .from("steadfast_consignments")
        .select("wc_order_id")
        .in("wc_order_id", allOrderIds)
        .ilike("delivery_status", "delivered");
      sfDeliveredIds = new Set((sfRows || []).map((r: any) => Number(r.wc_order_id)));
    }

    const wc = {
      status: wcRaw.status as string,
      value: wcRaw.status === "fulfilled"
        ? processOrders(rawWc.orders, rawWc.delivered, sfDeliveredIds)
        : undefined,
    };

    const [sf] = await Promise.allSettled([
      fetchSteadfast(cfg, cidRows, sb, todayStr),
    ]);

    const now    = new Date();
    const data = {
      meta: {
        date: bdtNow.toLocaleDateString("en-GB", { weekday:"short", day:"numeric", month:"short", year:"numeric" }),
        generatedAt: bdtNow.toLocaleTimeString("en-GB", { hour:"2-digit", minute:"2-digit" }) + " BDT",
        dateRange: from === to ? from : `${from} → ${to}`,
        live: true,
        currency: "৳",
        errors: {
          woocommerce: wcRaw.status === "rejected" ? (wcRaw as PromiseRejectedResult).reason?.message : null,
          steadfast:   sf.status   === "rejected" ? (sf   as PromiseRejectedResult).reason?.message  : null,
          meta:        meta.status  === "rejected" ? (meta  as PromiseRejectedResult).reason?.message : null,
        },
      },
      orders:    wc.value ?? defaultOrders(),
      steadfast: sf.status   === "fulfilled" ? sf.value   : defaultSteadfast(),
      ads:       meta.status === "fulfilled" ? meta.value : defaultAds(),
    };

    // Only cache today's snapshot
    if (isToday) {
      await sb.from("dashboard_snapshots").upsert({ id: 1, data, updated_at: now.toISOString() });
    }

    return new Response(JSON.stringify(data), {
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e) }), {
      status: 500,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
});

// ── WooCommerce ───────────────────────────────────────────────────────────────

async function wcFetchAllPages(url: string, hdrs: Record<string,string>): Promise<any[]> {
  const all: any[] = [];
  let page = 1;
  while (true) {
    const res = await fetch(`${url}&page=${page}`, { headers: hdrs, signal: AbortSignal.timeout(20000) });
    if (!res.ok) { if (page === 1) throw new Error(`WooCommerce ${res.status}`); break; }
    const batch = parseWpJson(await res.text());
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < 100) break; // last page
    page++;
  }
  return all;
}

async function fetchWooCommerce({ wcUrl, wcKey, wcSecret }: Record<string,string>, from: string, to: string) {
  const base  = wcUrl.replace(/\/$/, "");
  const auth  = btoa(`${wcKey}:${wcSecret}`);
  const hdrs  = { Authorization: `Basic ${auth}` };
  const after  = encodeURIComponent(dateToISO(from, 0));
  const before = encodeURIComponent(dateToISO(to,   1));

  const [orders, delivered] = await Promise.all([
    wcFetchAllPages(`${base}/wp-json/wc/v3/orders?after=${after}&before=${before}&per_page=100&status=any`, hdrs),
    wcFetchAllPages(`${base}/wp-json/wc/v3/orders?modified_after=${after}&modified_before=${before}&per_page=100&status=completed,wc-delivered`, hdrs).catch(() => []),
  ]);

  return { orders, delivered };
}

function processOrders(todayOrders: any[], deliveredOrders: any[], sfDeliveredIds: Set<number> = new Set()) {
  let totalSales = 0, orderCount = 0, itemCount = 0;
  const productMap: Record<string,{qty:number,revenue:number}> = {};
  const sfProductMap: Record<string,{qty:number,revenue:number}> = {};
  const wcDeliveredProductMap: Record<string,{qty:number,revenue:number}> = {};
  const channelMap: Record<string,{orders:number,revenue:number}> = {};
  const stageMap:   Record<string,{orders:number,amount:number}>  = {};
  const sourceMap:  Record<string,number> = {};
  const cityMap:    Record<string,number> = {};
  const hours:      number[] = new Array(24).fill(0);
  const dailyMap:   Record<string,number> = {};
  let newOrders = 0, returningOrders = 0;

  for (const o of todayOrders) {
    const stage = mapStage(o.status);
    const isCancelled = stage === 'Cancelled';

    let orderRevenue = 0;
    for (const item of (o.line_items || [])) {
      const itemRevenue = parseFloat(item.total) || 0;
      orderRevenue += itemRevenue;
      if (!isCancelled) {
        itemCount += item.quantity || 0;
        if (!productMap[item.name]) productMap[item.name] = { qty:0, revenue:0 };
        productMap[item.name].qty     += item.quantity || 0;
        productMap[item.name].revenue += itemRevenue;
        if (sfDeliveredIds.has(o.id)) {
          if (!sfProductMap[item.name]) sfProductMap[item.name] = { qty:0, revenue:0 };
          sfProductMap[item.name].qty     += item.quantity || 0;
          sfProductMap[item.name].revenue += itemRevenue;
        }
        // Products from orders WooCommerce itself marks delivered (completed / wc-delivered)
        if (stage === 'Delivered') {
          if (!wcDeliveredProductMap[item.name]) wcDeliveredProductMap[item.name] = { qty:0, revenue:0 };
          wcDeliveredProductMap[item.name].qty     += item.quantity || 0;
          wcDeliveredProductMap[item.name].revenue += itemRevenue;
        }
      }
    }

    // Always track stage breakdown (so cancelled orders still show in Order Stage)
    if (!stageMap[stage]) stageMap[stage] = { orders:0, amount:0 };
    stageMap[stage].orders++;
    stageMap[stage].amount += orderRevenue;

    // Skip cancelled/failed orders from all sales metrics
    if (isCancelled) continue;

    totalSales += orderRevenue;
    orderCount++;

    const src = (o.meta_data||[]).find((m:any)=>m.key==="_order_source")?.value || o.created_via || "unknown";
    const ch  = normalizeChannel(src);
    if (!channelMap[ch]) channelMap[ch] = { orders:0, revenue:0 };
    channelMap[ch].orders++;
    channelMap[ch].revenue += orderRevenue;

    const getMeta = (key: string) => (o.meta_data||[]).find((m:any)=>m.key===key)?.value;
    const origin =
      getMeta("_wc_order_attribution_origin") ||
      getMeta("_wc_order_attribution_utm_source") ||
      getMeta("_wc_order_attribution_source_type") ||
      o.created_via || "unknown";
    sourceMap[String(origin).trim()] = (sourceMap[String(origin).trim()] || 0) + 1;

    const city = (o.billing?.city || "Unknown").trim();
    cityMap[city] = (cityMap[city] || 0) + 1;

    const gmt = o.date_created_gmt || o.date_created || "";
    if (gmt) {
      const utcMs = new Date(gmt.endsWith("Z") ? gmt : gmt + "Z").getTime();
      const bdtHour = new Date(utcMs + 6 * 3600000).getUTCHours();
      hours[bdtHour]++;
      const bdtDate = new Date(utcMs + 6 * 3600000);
      const dk = `${bdtDate.getUTCFullYear()}-${String(bdtDate.getUTCMonth()+1).padStart(2,"0")}-${String(bdtDate.getUTCDate()).padStart(2,"0")}`;
      dailyMap[dk] = (dailyMap[dk] || 0) + orderRevenue;
    }

    if (!o.customer_id || o.customer_id === 0) newOrders++;
    else returningOrders++;
  }

  const todayIds = new Set(todayOrders.map((o:any)=>o.id));
  const del = stageMap["Delivered"] || { orders:0, amount:0 };
  for (const o of deliveredOrders.filter((o:any)=>!todayIds.has(o.id))) {
    del.orders++; del.amount += (o.line_items||[]).reduce((s:number,i:any)=>s+(parseFloat(i.total)||0),0);
  }
  stageMap["Delivered"] = del;

  const cancelled = stageMap["Cancelled"] || { orders:0, amount:0 };

  return {
    totalSales: Math.round(totalSales), orderCount, itemCount,
    cancelCount: cancelled.orders,
    cancelAmount: Math.round(cancelled.amount),
    products: Object.entries(productMap).map(([name,v])=>({name,qty:v.qty,revenue:Math.round(v.revenue)})).sort((a,b)=>b.revenue-a.revenue),
    sfDeliveredProducts: Object.entries(sfProductMap).map(([name,v])=>({name,qty:v.qty,revenue:Math.round(v.revenue)})).sort((a,b)=>b.revenue-a.revenue),
    wcDeliveredProducts: Object.entries(wcDeliveredProductMap).map(([name,v])=>({name,qty:v.qty,revenue:Math.round(v.revenue)})).sort((a,b)=>b.revenue-a.revenue),
    channels: Object.entries(channelMap).map(([name,v])=>({name,orders:v.orders,revenue:Math.round(v.revenue)})).sort((a,b)=>b.orders-a.orders),
    stages: ["Pending","Processing","In Courier","Delivered","Cancelled"].filter(s=>stageMap[s]).map(s=>({name:s,...stageMap[s],amount:Math.round(stageMap[s].amount)})),
    sources: Object.entries(sourceMap).map(([name,count])=>({name,count})).sort((a,b)=>b.count-a.count),
    cities: Object.entries(cityMap).map(([name,count])=>({name,count})).sort((a,b)=>b.count-a.count).slice(0,10),
    hours,
    dailySales: Object.entries(dailyMap).map(([date,revenue])=>({date,revenue:Math.round(revenue)})).sort((a,b)=>a.date.localeCompare(b.date)),
    newOrders, returningOrders,
    // Consignment IDs from Steadfast WC plugin meta (_steadfast_consignment_id)
    consignmentIds: [...new Set(
      [...todayOrders, ...deliveredOrders]
        .flatMap((o:any) => (o.meta_data||[])
          .filter((m:any) => (m.key === "steadfast_consignment_id" || m.key === "_steadfast_consignment_id") && m.value)
          .map((m:any) => String(m.value).trim())
        )
        .filter(Boolean)
    )],
  };
}

function mapStage(s: string) {
  s = (s||"").toLowerCase();
  if (["completed","delivered","wc-delivered"].includes(s)) return "Delivered";
  if (["shipped","in-courier","wc-in-courier","out-for-delivery"].includes(s)) return "In Courier";
  if (["cancelled","failed","refunded"].includes(s)) return "Cancelled";
  if (s === "pending") return "Pending";
  return "Processing";
}
function normalizeChannel(r: string) {
  r = (r||"").toLowerCase();
  if (r.includes("facebook")||r.includes("fb")||r==="admin") return "Facebook";
  if (r.includes("reseller")||r.includes("wholesale")) return "Reseller";
  return "Website";
}

// ── Consignment IDs via custom WP endpoint ────────────────────────────────────

type CidRow = { consignment_id: string; cod_amount: number; order_id?: number };

async function fetchConsignmentIds(wcUrl: string, from: string): Promise<CidRow[]> {
  const base = wcUrl.replace(/\/$/, "");
  const days = Math.ceil((Date.now() - new Date(from).getTime()) / 86400000) + 1;
  const res  = await fetch(`${base}/wp-json/meowmesh/v1/steadfast-ids?days=${days}`);
  if (!res.ok) return [];
  const rows: any[] = parseWpJson(await res.text());
  return rows
    .filter((r: any) => r.consignment_id)
    .map((r: any) => ({
      consignment_id: String(r.consignment_id).trim(),
      cod_amount: parseFloat(r.cod_amount) || 0,
      order_id: r.order_id ? parseInt(r.order_id) : undefined,
    }));
}

// ── Steadfast ─────────────────────────────────────────────────────────────────

type ParcelStatus = { consignment_id: string; delivery_status: string };

// Collect each consignment's delivery status from Steadfast only ONCE per BDT
// day. On the first dashboard load of the day we run the live per-parcel loop
// and save the statuses to steadfast_status_cache (with a sync-date marker in
// app_settings); for the rest of that day we read the saved statuses and skip
// the Steadfast status calls. Returns the statuses plus whether they came from
// a fresh sync. Any cache error falls back to a live fetch so the dashboard
// keeps working even if the migration hasn't been run.
async function collectStatuses(
  hdrs: Record<string,string>, cidRows: CidRow[], sb: any, todayStr: string,
): Promise<{ statuses: ParcelStatus[]; synced: boolean }> {
  const cids = cidRows.map(r => r.consignment_id);

  // Is today already synced?
  let syncedToday = false;
  try {
    const { data } = await sb.from("app_settings").select("value").eq("key", "sf_status_sync_date").maybeSingle();
    syncedToday = data?.value === todayStr;
  } catch (_) { /* table/marker missing — treat as not synced */ }

  // Already synced today → serve saved statuses, no Steadfast status calls.
  if (syncedToday) {
    try {
      const { data: rows } = await sb
        .from("steadfast_status_cache")
        .select("consignment_id,delivery_status")
        .in("consignment_id", cids.length ? cids : ["__none__"]);
      const statuses: ParcelStatus[] = (rows || [])
        .filter((r: any) => r.delivery_status)
        .map((r: any) => ({ consignment_id: r.consignment_id, delivery_status: String(r.delivery_status).toLowerCase() }));
      return { statuses, synced: false };
    } catch (_) { /* cache read failed — fall through to a live fetch */ }
  }

  // First load of the day (or cache unavailable) → fetch live, then save.
  const statuses: ParcelStatus[] = [];
  await Promise.all(cidRows.map(async ({ consignment_id: cid }) => {
    try {
      const res = await fetch(`https://portal.packzy.com/api/v1/status_by_cid/${cid}`, { headers: hdrs });
      if (!res.ok) return;
      const d = await res.json();
      const ds = (d?.consignment?.delivery_status || d?.delivery_status || "").toLowerCase();
      if (ds) statuses.push({ consignment_id: cid, delivery_status: ds });
    } catch(_) { /* ignore per-ID errors */ }
  }));

  // Persist the fresh statuses + mark today as synced (best effort).
  if (statuses.length) {
    try {
      const nowIso = new Date().toISOString();
      await sb.from("steadfast_status_cache").upsert(
        statuses.map(s => ({ consignment_id: s.consignment_id, delivery_status: s.delivery_status, synced_date: todayStr, updated_at: nowIso })),
        { onConflict: "consignment_id" },
      );
      await sb.from("app_settings").upsert({ key: "sf_status_sync_date", value: todayStr, updated_at: nowIso });
    } catch (_) { /* cache write failed — statuses are still returned live */ }
  }
  return { statuses, synced: true };
}

async function fetchSteadfast({ sfKey, sfSecret }: Record<string,string>, cidRows: CidRow[], sb: any, todayStr: string) {
  const hdrs = { "Api-Key": sfKey, "Secret-Key": sfSecret };

  // Always fetch balance (a single cheap call, kept live)
  const balHdrs = { "Api-Key": sfKey, "Secret-Key": sfSecret };
  const balRes = await fetch("https://portal.packzy.com/api/v1/get_balance", { headers: balHdrs });
  const balRaw = await balRes.text();
  console.log("SF balance status:", balRes.status, "body:", balRaw.slice(0, 200));
  if (!balRes.ok) throw new Error(`Steadfast balance ${balRes.status}: ${balRaw.slice(0,100)}`);
  let balData: any;
  try { balData = JSON.parse(balRaw); } catch(e) { throw new Error(`SF balance 200 but HTML: ${balRaw.slice(0,200)}`); }
  const balanceAvailable = Math.round(balData.current_balance ?? balData.data?.current_balance ?? 0);

  // If no consignment IDs (plugin not installed), return with zeros
  if (!cidRows.length) {
    return {
      deliveredToday: { parcels: 0, cod: 0 },
      payout: { shipping: 0, codFee: 0, returns: 0, netInHand: 0 },
      balanceAvailable,
      pluginInstalled: false,
    };
  }

  // Build a map cid → cod_amount from WooCommerce order data (always current)
  const codMap = new Map<string, number>(cidRows.map(r => [r.consignment_id, r.cod_amount]));

  // Delivery statuses: fresh once per day, cached the rest of the day.
  const { statuses, synced: statusSynced } = await collectStatuses(hdrs, cidRows, sb, todayStr);

  const DELIVERY_CHARGE = 120; // ৳ flat rate per parcel

  const delivered = statuses.filter(p => ["delivered","partial_delivered"].includes(p.delivery_status));
  const grossCOD  = delivered.reduce((s, p) => s + (codMap.get(p.consignment_id) || 0), 0);
  const shipping  = delivered.length * DELIVERY_CHARGE;
  const codFee    = grossCOD * 0.01;
  const netInHand = grossCOD - shipping - codFee;

  const returned    = statuses.filter(p => ["cancelled","hold","unknown"].includes(p.delivery_status));
  const returnedCOD = returned.reduce((s, p) => s + (codMap.get(p.consignment_id) || 0), 0);

  return {
    deliveredToday: { parcels: delivered.length, cod: Math.round(grossCOD) },
    payout: {
      shipping:   Math.round(shipping),
      codFee:     Math.round(codFee),
      returns:    Math.round(returnedCOD),
      netInHand:  Math.round(netInHand),
    },
    balanceAvailable,
    pluginInstalled: true,
    totalParcels: statuses.length,
    statusFromCache: !statusSynced, // true = served from today's saved cache (no live Steadfast status calls)
    statusSyncDate: todayStr,
  };
}

// ── Orders Detail (mode=orders) ───────────────────────────────────────────────

async function fetchOrdersDetail(cfg: Record<string,string>, from: string, to: string, sb: any) {
  const { wcUrl, wcKey, wcSecret, sfKey, sfSecret } = cfg;
  const base   = wcUrl.replace(/\/$/, "");
  const auth   = btoa(`${wcKey}:${wcSecret}`);
  const hdrs   = { Authorization: `Basic ${auth}` };
  const sfHdrs = { "Api-Key": sfKey, "Secret-Key": sfSecret };
  const after  = encodeURIComponent(dateToISO(from, 0));
  const before = encodeURIComponent(dateToISO(to,   1));

  // Fetch WC orders and CID mapping in parallel
  const [orders, cidRows] = await Promise.all([
    wcFetchAllPages(`${base}/wp-json/wc/v3/orders?after=${after}&before=${before}&per_page=100&status=any`, hdrs),
    fetchConsignmentIds(wcUrl, from).catch(() => [] as CidRow[]),
  ]);

  const DELIVERY_CHARGE = 120;
  const getMeta = (o: any, key: string) => (o.meta_data || []).find((m: any) => m.key === key)?.value;

  // Build order_id → CidRow map from the WP custom endpoint (primary source)
  const orderIdToCid = new Map<number, CidRow>();
  for (const row of cidRows) {
    if (row.order_id) orderIdToCid.set(row.order_id, row);
  }

  // For each order: resolve CID via WP endpoint first, then fall back to order meta
  const ordersWithCid = orders.map(o => {
    let row = orderIdToCid.get(o.id);
    if (!row) {
      const cid = getMeta(o, "_steadfast_consignment_id") || getMeta(o, "steadfast_consignment_id") || null;
      if (cid) row = { consignment_id: cid, cod_amount: parseFloat(o.total) || 0 };
    }
    return { order: o, cidRow: row || null };
  });

  // Query Supabase for real COD + shipping data stored from Steadfast exports
  const orderIds = orders.map((o: any) => o.id);
  const bookedCids = ordersWithCid.filter(x => x.cidRow).map(x => x.cidRow!.consignment_id);

  const sfDbByOrderId = new Map<number, SfLookupEntry>();
  const sfDbByCid     = new Map<string, SfLookupEntry>();

  try {
    const { data: sfRows } = await sb
      .from("steadfast_consignments")
      .select("tracking_code,wc_order_id,cod_amount,shipping_charge,cod_fee,delivery_status")
      .or(`wc_order_id.in.(${orderIds.join(",")}),tracking_code.in.(${bookedCids.join(",")})`);

    for (const r of (sfRows || [])) {
      const entry: SfLookupEntry = {
        cod:     r.cod_amount,
        shipping: r.shipping_charge,
        cod_fee:  r.cod_fee,
        status:   (r.delivery_status || "").toLowerCase(),
      };
      if (r.wc_order_id) sfDbByOrderId.set(r.wc_order_id, entry);
      if (r.tracking_code) sfDbByCid.set(r.tracking_code, entry);
    }
  } catch (_) { /* table may not exist yet — silently fall back */ }

  // Fetch live Steadfast delivery status per booked order
  type SfParcel = { status: string; charge: number };
  const sfDataMap = new Map<string, SfParcel>();
  await Promise.all(
    ordersWithCid
      .filter(({ cidRow }) => cidRow)
      .map(async ({ cidRow }) => {
        try {
          const res = await fetch(`https://portal.packzy.com/api/v1/status_by_cid/${cidRow!.consignment_id}`, { headers: sfHdrs });
          if (!res.ok) return;
          const d = await res.json();
          const c  = d?.consignment || d;
          const ds = (c?.delivery_status || "").toLowerCase();
          if (ds) sfDataMap.set(cidRow!.consignment_id, { status: ds, charge: 0 });
        } catch (_) { /* ignore per-ID errors */ }
      })
  );

  return ordersWithCid
    .map(({ order: o, cidRow }) => {
      const cid      = cidRow?.consignment_id || null;
      const sfParcel = cid ? sfDataMap.get(cid) : null;

      // Look up real charges from Supabase (from Steadfast export)
      const dbEntry: SfLookupEntry | undefined =
        sfDbByOrderId.get(o.id) ?? (cid ? sfDbByCid.get(cid) : undefined);

      const sfCod = cidRow ? Math.round(cidRow.cod_amount || 0) : 0;
      const wcCod = Math.round(parseFloat(o.total) || 0);
      const wcShipping = Math.round(parseFloat(o.shipping_total) || 0);

      // Priority: Supabase DB → WP endpoint → WC total
      const cod = dbEntry != null ? dbEntry.cod : (sfCod > 0 ? sfCod : wcCod);

      // Charges: prefer the Supabase row (from the Steadfast CSV export) even
      // when no consignment id resolved; fall back to estimates only when the
      // order actually has a consignment id.
      const shippingCharge = dbEntry != null ? dbEntry.shipping : (cid ? DELIVERY_CHARGE : 0);
      const codFee         = dbEntry != null ? dbEntry.cod_fee  : (cid ? Math.round(cod * 0.01) : 0);

      // Status: live Steadfast API → Supabase DB snapshot
      const sfStatus   = sfParcel?.status || dbEntry?.status || null;
      const receivable = (dbEntry != null || cid) ? cod - shippingCharge - codFee : 0;
      return {
        id:              o.id,
        customer:        (`${o.billing?.first_name || ""} ${o.billing?.last_name || ""}`).trim() || "Guest",
        phone:           o.billing?.phone || "",
        wc_status:       o.status,
        sf_status:       sfStatus,
        cod,
        wc_total:        wcCod,
        wc_shipping:     wcShipping,
        consignment_id:  cid,
        shipping_charge: shippingCharge,
        cod_fee:         codFee,
        receivable,
        date:            (o.date_created || "").slice(0, 10),
      };
    })
    .sort((a: any, b: any) => b.id - a.id);
}

// ── Meta Ads ──────────────────────────────────────────────────────────────────

async function fetchMeta({ metaToken, metaAccountId }: Record<string,string>, from: string, to: string) {
  const timeRange = encodeURIComponent(JSON.stringify({ since: from, until: to }));
  const base      = `https://graph.facebook.com/v19.0/act_${metaAccountId}/insights`;
  const token     = `access_token=${encodeURIComponent(metaToken)}`;

  const fields = "spend,impressions,clicks,cpm,ctr,frequency,actions";
  const [r1, r2] = await Promise.all([
    fetch(`${base}?fields=${fields}&time_range=${timeRange}&${token}`),
    fetch(`${base}?fields=campaign_name,spend&level=campaign&time_range=${timeRange}&${token}`),
  ]);

  if (!r1.ok) {
    const errBody = await r1.text();
    throw new Error(`Meta ${r1.status}: ${errBody.slice(0, 300)}`);
  }
  const d1 = await r1.json();
  if (d1.error) throw new Error(`Meta: ${d1.error.message}`);

  const ins = d1.data?.[0] || {};
  const actions = ins.actions || [];
  const getAction = (type: string) => parseFloat(actions.find((a:any)=>a.action_type===type)?.value || "0");
  const spend = parseFloat(ins.spend || "0");
  const purchases = getAction("purchase") || getAction("omni_purchase");
  const linkClicks = getAction("link_click");

  const d2 = r2.ok ? await r2.json() : { data: [] };
  return {
    spendToday:      spend,
    impressions:     parseInt(ins.impressions || "0"),
    clicks:          parseInt(ins.clicks || "0"),
    cpm:             parseFloat(ins.cpm || "0"),
    ctr:             parseFloat(ins.ctr || "0"),
    frequency:       parseFloat(ins.frequency || "0"),
    linkClicks,
    purchases,
    costPerPurchase: purchases > 0 ? spend / purchases : 0,
    campaigns: (d2.data||[])
      .map((c:any)=>({ name: c.campaign_name, spend: parseFloat(c.spend)||0 }))
      .filter((c:any)=>c.spend>0)
      .sort((a:any,b:any)=>b.spend-a.spend),
  };
}

// ── Daily sales breakdown (mode=daily) ────────────────────────────────────────

// Meta ad spend per day (USD), keyed by YYYY-MM-DD.
async function fetchMetaDaily({ metaToken, metaAccountId }: Record<string,string>, from: string, to: string) {
  const timeRange = encodeURIComponent(JSON.stringify({ since: from, until: to }));
  const url = `https://graph.facebook.com/v19.0/act_${metaAccountId}/insights`
    + `?fields=spend&level=account&time_increment=1&time_range=${timeRange}`
    + `&access_token=${encodeURIComponent(metaToken)}`;
  // Hard timeout so a slow/hanging Meta response can never stall the whole request.
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) return {} as Record<string, number>;
  const d = await res.json();
  const map: Record<string, number> = {};
  for (const row of (d.data || [])) {
    if (row.date_start) map[row.date_start] = parseFloat(row.spend || "0") || 0;
  }
  return map;
}

// Aggregate WooCommerce orders into per-day {orders, items, sales, cancelled}.
function aggregateWcByDay(orders: any[]) {
  const map: Record<string, { orders:number, items:number, sales:number, cancelled:number }> = {};
  for (const o of orders) {
    const gmt = o.date_created_gmt || o.date_created || "";
    if (!gmt) continue;
    const utcMs = new Date(gmt.endsWith("Z") ? gmt : gmt + "Z").getTime();
    const bdt = new Date(utcMs + 6 * 3600000);
    const dk = `${bdt.getUTCFullYear()}-${String(bdt.getUTCMonth()+1).padStart(2,"0")}-${String(bdt.getUTCDate()).padStart(2,"0")}`;
    const r = map[dk] = map[dk] || { orders:0, items:0, sales:0, cancelled:0 };
    if (mapStage(o.status) === "Cancelled") { r.cancelled++; continue; }
    r.orders++;
    for (const it of (o.line_items || [])) { r.sales += parseFloat(it.total) || 0; r.items += it.quantity || 0; }
  }
  for (const k in map) map[k].sales = Math.round(map[k].sales);
  return map;
}

function* eachDate(from: string, to: string) {
  let c = from;
  while (c <= to) {
    yield c;
    const d = new Date(c + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 1); c = d.toISOString().slice(0, 10);
  }
}
function addDaysStr(s: string, n: number) {
  const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}

// Cached daily breakdown: serve historical days from daily_stats, and only
// refetch WooCommerce + Meta for missing days, days with no spend yet, and the
// last 3 days (which can still change). Fresh results are upserted to the cache.
async function getDailyBreakdownCached(cfg: Record<string,string>, sb: any, from: string, to: string, todayStr: string) {
  const cachedByDate: Record<string, any> = {};
  const { data } = await sb.from("daily_stats").select("*").gte("date", from).lte("date", to);
  for (const r of (data || [])) cachedByDate[r.date] = r;

  const recentCut = addDaysStr(todayStr, -2); // today and the 2 days before it
  const allDates = [...eachDate(from, to)];
  const needed = allDates.filter(d =>
    !cachedByDate[d] || cachedByDate[d].spend_usd == null || d >= recentCut
  );

  const freshByDate: Record<string, any> = {};
  if (needed.length) {
    const refreshFrom = needed[0];
    const [wcRes, metaRes] = await Promise.allSettled([
      fetchWooCommerce(cfg, refreshFrom, to),
      fetchMetaDaily(cfg, refreshFrom, to),
    ]);
    const agg   = aggregateWcByDay(wcRes.status === "fulfilled" ? wcRes.value.orders : []);
    const metaOk = metaRes.status === "fulfilled";
    const spend  = metaOk ? metaRes.value : {};
    for (const d of eachDate(refreshFrom, to)) {
      const w = agg[d] || { orders:0, items:0, sales:0, cancelled:0 };
      let sp: number | null;
      if (metaOk) sp = spend[d] != null ? spend[d] : 0;                 // queried → omitted means 0
      else sp = cachedByDate[d]?.spend_usd != null ? Number(cachedByDate[d].spend_usd) : null; // keep cache
      freshByDate[d] = { date:d, orders:w.orders, items:w.items, sales:w.sales, cancelled:w.cancelled, spend_usd: sp };
    }
    const ups = Object.values(freshByDate).map((r: any) => ({ ...r, updated_at: new Date().toISOString() }));
    if (ups.length) { try { await sb.from("daily_stats").upsert(ups, { onConflict: "date" }); } catch (_) {} }
  }

  return allDates.map(d => {
    const r = freshByDate[d] || cachedByDate[d];
    if (!r) return { date:d, orders:0, items:0, sales:0, cancelled:0, spendUsd:0 };
    return { date:d, orders:r.orders||0, items:r.items||0, sales:r.sales||0, cancelled:r.cancelled||0, spendUsd: r.spend_usd == null ? 0 : Number(r.spend_usd) };
  });
}

// ── helpers ───────────────────────────────────────────────────────────────────

const TZ = "Asia/Dhaka"; // BDT = UTC+6

function nowBDT() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: TZ }));
}

function fmtDate(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
}

// Convert YYYY-MM-DD (BDT) + dayOffset to UTC ISO for WooCommerce
function dateToISO(dateStr: string, dayOffset: number) {
  const [y, m, d] = dateStr.split("-").map(Number);
  // Build BDT midnight then subtract 6h for UTC
  const bdt = new Date(y, m - 1, d + dayOffset, 0, 0, 0, 0);
  const utc = new Date(bdt.getTime() - 6 * 60 * 60 * 1000);
  return utc.toISOString();
}
function defaultOrders() {
  return { totalSales:0, orderCount:0, itemCount:0, products:[], channels:[], stages:[] };
}
function defaultSteadfast() {
  return { deliveredToday:{parcels:0,cod:0}, payout:{shipping:0,codFee:0,returns:0,netInHand:0}, balanceAvailable:0 };
}
function defaultAds() {
  return { spendToday:0, campaigns:[] };
}
