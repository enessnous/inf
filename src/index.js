import { DurableObject } from "cloudflare:workers";

// Telegram ayarlari (bu dosyayi kimseyle paylasma)
const BOT_TOKEN = "8990171649:AAHVp2HSon6QxfwRaCWFyGT2zcsIYjN3rkY";
const CHAT_ID = "-1005864149791";
const token = (env) => env.TELEGRAM_BOT_TOKEN || BOT_TOKEN;
const chatId = (env) => env.TELEGRAM_CHAT_ID || CHAT_ID;

const API = "https://api-gateway.hz.vestmarkets.com";
// ids: API'deki olasi sembol adlari. /test ile dogrula.
const SYMBOLS = [
  { name: "GOLD", ids: ["GC-PERP", "GOLD-PERP", "GOLD-USD-PERP", "XAU-USD-PERP"], display: "Gold", ema: [90, 265] },
  { name: "NASDAQ", ids: ["NAS100-PERP", "NAS100-USD-PERP", "NDX-USD-PERP"], display: "Nasdaq", ema: [240, 400] },
  { name: "SP500", ids: ["SP500-PERP", "SP500-USD-PERP", "SPX-USD-PERP"], display: "S&P 500" },
  { name: "BTC", ids: ["BTC-PERP", "BTC-USD-PERP"], display: "Bitcoin" },
  { name: "EURUSD", ids: ["EUR-USD-PERP"], display: "Euro" },
];
const TFS = [{ name: "1m", sec: 60 }, { name: "2h", sec: 7200 }];
const LOT_MULT = { GOLD: 100, NASDAQ: 1, SP500: 1, BTC: 1, EURUSD: 100000 };

const fmtTime = (t) => new Date(t).toLocaleTimeString("tr-TR", { timeZone: "Europe/Istanbul", hour: "2-digit", minute: "2-digit", hour12: false });
const emaNext = (prev, price, period) => { const k = 2 / (period + 1); return prev == null ? price : price * k + prev * (1 - k); };
const pnl = (symbol, side, entry, extreme) => Math.round((side === "Long" ? extreme - entry : entry - extreme) * LOT_MULT[symbol]);
const msgText = (s) => {
  const d = SYMBOLS.find((x) => x.name === s.symbol);
  return `🌐 ${d.display}\n⏰ ${fmtTime(s.t)} | ${s.side} | ${s.tf}\n🎯 Entry: ${s.entry} | ${s.side === "Long" ? "High" : "Low"}: ${s.extreme}\n💵 +$${s.highPnl.toLocaleString("tr-TR")} / Lot`;
};

async function tg(env, method, body) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${token(env)}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    return await r.json();
  } catch (e) {
    return { ok: false, description: String(e) };
  }
}

async function getJson(path) {
  const r = await fetch(API + path, { headers: { xrestservermm: "restserver0" }, signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`${path} HTTP ${r.status}`);
  return r.json();
}

async function readPrices() {
  const j = await getJson("/v3/ticker/latest");
  const list = j.tickers || j.data || j;
  const prices = {}, ids = {};
  for (const s of SYMBOLS) {
    for (const id of s.ids) {
      const x = list.find((t) => t.symbol === id);
      const p = parseFloat(x?.price ?? x?.lastPrice ?? x?.markPrice);
      if (p > 0) { prices[s.name] = p; ids[s.name] = id; break; }
    }
  }
  return { prices, ids, sample: list.slice(0, 2), all: list.map((t) => t.symbol) };
}

const MIN_GAP = 0.0002; // EMA'lar arasi en az %0,02 acilinca sinyal ver

function closeBar(st, [fast, slow]) {
  st.trend ??= st.prevDiff > 0 ? "Long" : "Short";
  st.fast = emaNext(st.fast, st.close, fast);
  st.slow = emaNext(st.slow, st.close, slow);
  st.n++;
  const diff = st.fast - st.slow;
  st.prevDiff = diff;
  if (Math.abs(diff) < st.close * MIN_GAP) return null;
  const side = diff > 0 ? "Long" : "Short";
  if (side === st.trend) return null;
  st.trend = side;
  return st.n > slow ? side : null;
}

// Gecmis mumlarla EMA'lari hazirla
async function seed(id, tf, ema) {
  const st = { bucket: null, close: null, fast: null, slow: null, prevDiff: null, n: 0, active: null };
  try {
    const j = await getJson(`/v2/klines?symbol=${id}&interval=${tf.name}&limit=1000`);
    const rows = (j.data || j).slice().sort((a, b) => a[0] - b[0]);
    for (const row of rows) {
      const bucket = Math.floor(Number(row[0]) / 1000 / tf.sec);
      if (st.bucket !== null && bucket !== st.bucket) closeBar(st, ema);
      st.bucket = bucket;
      st.close = parseFloat(row[4]);
    }
  } catch (e) {
    console.log("gecmis mum alinamadi", id, tf.name, String(e));
  }
  return st;
}

export class Signal extends DurableObject {
  state = null;
  lastSave = 0;

  async start() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  async alarm() {
    await this.ctx.storage.setAlarm(Date.now() + 1000); // sonraki saniye
    try { await this.tick(); } catch (e) { console.log("tick hatasi", String(e)); }
  }

  async tick() {
    this.state ??= (await this.ctx.storage.get("state2")) || {};
    const { prices, ids } = await readPrices();
    const now = Date.now();
    let changed = false;

    for (const s of SYMBOLS) {
      const price = prices[s.name];
      if (!price || !s.ema) continue; // sadece ema ayari olanlar sinyal verir
      for (const tf of TFS) {
        const key = `${s.name}:${tf.name}`;
        const st = (this.state[key] ??= await seed(ids[s.name], tf, s.ema));
        const bucket = Math.floor(now / 1000 / tf.sec);

        const a = st.active;
        if (a) {
          a.extreme = a.side === "Long" ? Math.max(a.extreme, price) : Math.min(a.extreme, price);
          a.highPnl = Math.max(a.highPnl, pnl(s.name, a.side, a.entry, a.extreme));
          // Telegram limiti icin ayni mesaj en fazla 3 sn'de bir duzenlenir
          if (a.messageId && a.highPnl > a.sentPnl && now - a.lastEdit >= 3000) {
            a.lastEdit = now;
            const res = await tg(this.env, "editMessageText", { chat_id: chatId(this.env), message_id: a.messageId, text: msgText(a) });
            if (res.ok) a.sentPnl = a.highPnl;
          }
        }

        if (st.bucket !== null && bucket > st.bucket) {
          const side = closeBar(st, s.ema);
          if (side) {
            const sig = { symbol: s.name, side, tf: tf.name, entry: price, t: now, extreme: price, highPnl: 0, sentPnl: 0, lastEdit: now, messageId: null };
            const sent = await tg(this.env, "sendMessage", { chat_id: chatId(this.env), text: msgText(sig) });
            sig.messageId = sent.result?.message_id || null;
            st.active = sig;
            changed = true;
          }
        }
        st.bucket = bucket;
        st.close = price;
      }
    }

    // Ucretsiz plan yazma siniri icin dakikada bir kaydet
    if (changed || now - this.lastSave >= 60000) {
      await this.ctx.storage.put("state2", this.state);
      this.lastSave = now;
    }
  }
}

const stub = (env) => env.SIGNAL.get(env.SIGNAL.idFromName("main"));

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (path === "/test") {
      try { return Response.json(await readPrices()); }
      catch (e) { return new Response(String(e), { status: 502 }); }
    }
    if (path === "/chatid") {
      const u = await tg(env, "getUpdates", {});
      if (!u.ok) return Response.json(u);
      const chats = u.result.map((x) => (x.message || x.channel_post || x.my_chat_member)?.chat).filter(Boolean);
      return Response.json([...new Map(chats.map((c) => [c.id, { id: c.id, title: c.title || c.first_name }])).values()]);
    }
    if (path === "/telegram-test") {
      return Response.json(await tg(env, "sendMessage", { chat_id: chatId(env), text: "SIGNAL test " + fmtTime(Date.now()) }));
    }
    if (!chatId(env)) return new Response("Once CHAT_ID ekle: /chatid");
    if (!env.SIGNAL) return new Response("SIGNAL baglantisi yok: wrangler.toml ile deploy et.", { status: 500 });
    try { await stub(env).start(); }
    catch (e) { return new Response("Baslatma hatasi: " + e, { status: 500 }); }
    return new Response("SIGNAL worker calisiyor. /test ve /telegram-test var.");
  },
  async scheduled(event, env) { if (chatId(env)) await stub(env).start(); }, // durursa yeniden baslatir
};
