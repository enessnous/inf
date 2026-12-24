import { DurableObject } from "cloudflare:workers";

// Telegram ayarlari (bu dosyayi kimseyle paylasma)
const BOT_TOKEN = "8990171649:AAHVp2HSon6QxfwRaCWFyGT2zcsIYjN3rkY";
const CHAT_ID = "-1005864149791";
const token = (env) => env.TELEGRAM_BOT_TOKEN || BOT_TOKEN;
const chatId = (env) => env.TELEGRAM_CHAT_ID || CHAT_ID;

const API = "https://api-gateway.hz.vestmarkets.com";
// ids: API'deki olasi sembol adlari. /test ile dogrula.
const SYMBOLS = [
  { name: "GOLD", ids: ["GC-PERP", "GOLD-PERP", "GOLD-USD-PERP", "XAU-USD-PERP"], display: "Gold", ema: [100, 160] },
];
const TFS = [{ name: "1m", sec: 60 }];
const LOT_MULT = { GOLD: 100, NASDAQ: 1, SP500: 1, BTC: 1, EURUSD: 100000 };

const fmtTime = (t) => new Date(t).toLocaleTimeString("tr-TR", { timeZone: "Europe/Istanbul", hour: "2-digit", minute: "2-digit", hour12: false });
const emaNext = (prev, price, period) => { const k = 2 / (period + 1); return prev == null ? price : price * k + prev * (1 - k); };
const pnl = (symbol, side, entry, extreme) => Math.round((side === "Long" ? extreme - entry : entry - extreme) * LOT_MULT[symbol]);
// Son mumlardaki tepe/dipler: iki yanindaki 10 mumdan yuksek (dusuk) olan noktalar
function findLevels(rows, price) {
  const W = 10, MIN = 3; // MIN: seviyeler arasi en az 3$
  const highs = [], lows = [];
  for (let i = W; i < rows.length - W; i++) {
    const near = rows.slice(i - W, i + W + 1);
    if (rows[i].h >= Math.max(...near.map((r) => r.h))) highs.push(rows[i].h);
    if (rows[i].l <= Math.min(...near.map((r) => r.l))) lows.push(rows[i].l);
  }
  const all = highs.concat(lows);
  const pick = (list) => list.reduce((out, v) => {
    if (out.length < 2 && Math.abs(v - (out.length ? out[out.length - 1] : price)) >= MIN) out.push(v);
    return out;
  }, []);
  return {
    res: pick(all.filter((v) => v > price).sort((a, b) => a - b)),
    sup: pick(all.filter((v) => v < price).sort((a, b) => b - a)),
  };
}

const TP_USD = 30, SL_USD = 12; // girise gore fiyat mesafesi ($)

function plan(side, entry, { res, sup }) {
  const k = side === "Long" ? 1 : -1;
  const r = (v) => Math.round(v * 100) / 100;
  return { res, sup, tp: r(entry + k * TP_USD), sl: r(entry - k * SL_USD), sonuc: null };
}

const fmtLv = (a) => (a && a.length ? a.map((v) => v.toFixed(1)).join(" | ") : "-");
const lvText = (s) => {
  if (!s.res || typeof s.tp !== "number") return "";
  const durum = s.sonuc === "TP" ? "\n\n🏁 TP görüldü ✅" : s.sonuc === "SL" ? "\n\n🏁 SL oldu ❌" : "";
  return `\n\n🔺 Direnç: ${fmtLv(s.res)}\n🔻 Destek: ${fmtLv(s.sup)}\n🛑 SL: ${s.sl.toFixed(1)}\n✅ TP: ${s.tp.toFixed(1)}${durum}`;
};

const msgText = (s) => {
  const d = SYMBOLS.find((x) => x.name === s.symbol);
  return `🌐 ${d.display}\n⏰ ${fmtTime(s.t)} | ${s.side} | ${s.tf}\n🎯 Entry: ${s.entry} | ${s.side === "Long" ? "High" : "Low"}: ${s.extreme}\n💵 +$${s.highPnl.toLocaleString("tr-TR")} / Lot${lvText(s)}`;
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

// Grafikle ayni olsun diye EMA her dakika Vest mumlarindan bastan hesaplanir
async function readEma(id, tf, [fast, slow], now) {
  const j = await getJson(`/v2/klines?symbol=${id}&interval=${tf.name}&limit=1000`);
  const current = Math.floor(now / 1000 / tf.sec);
  const rows = (j.data || j)
    .map((r) => ({ t: Number(r[0]), h: parseFloat(r[2]), l: parseFloat(r[3]), c: parseFloat(r[4]) }))
    .filter((r) => r.c > 0 && Math.floor(r.t / 1000 / tf.sec) < current) // sadece kapanan mumlar
    .sort((x, y) => x.t - y.t);
  if (rows.length < slow) throw new Error(`yetersiz mum: ${rows.length}`);
  let f = null, sl = null;
  for (const r of rows) { f = emaNext(f, r.c, fast); sl = emaNext(sl, r.c, slow); }
  const last = rows[rows.length - 1];
  return { rows, fast: f, slow: sl, n: rows.length, lastT: last.t, side: f > sl ? "Long" : "Short", fresh: Math.floor(last.t / 1000 / tf.sec) >= current - 1 };
}

export class Signal extends DurableObject {
  state = null;
  lastSave = 0;

  async start() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  async status() {
    const state = this.state ?? (await this.ctx.storage.get("state3")) ?? {};
    const saat = (t) => (t ? fmtTime(t) : null);
    const out = { sonFiyatOkuma: saat(this.lastTick), telegramHatasi: state.hata ?? null, mumHatasi: state.mumHatasi ?? null };
    for (const s of SYMBOLS) for (const tf of TFS) {
      const st = state[`${s.name}:${tf.name}`];
      if (!s.ema || !st) continue;
      out[`${s.display} ${tf.name}`] = {
        hizliEma: st.fast, yavasEma: st.slow, yon: st.trend, mumSayisi: st.n, sonMum: saat(st.lastT),
        sonSinyal: st.active ? `${st.active.side} ${saat(st.active.t)}` : null,
      };
    }
    return out;
  }

  async alarm() {
    await this.ctx.storage.setAlarm(Date.now() + 1000); // sonraki saniye
    try { await this.tick(); } catch (e) { console.log("tick hatasi", String(e)); }
  }

  async tick() {
    this.state ??= (await this.ctx.storage.get("state3")) || {};
    const { prices, ids } = await readPrices();
    const now = Date.now();
    this.lastTick = now;
    let changed = false;

    for (const s of SYMBOLS) {
      const price = prices[s.name];
      if (!price || !s.ema) continue; // sadece ema ayari olanlar sinyal verir
      for (const tf of TFS) {
        const key = `${s.name}:${tf.name}`;
        const st = (this.state[key] ??= { bucket: null, trend: null, active: null });
        const bucket = Math.floor(now / 1000 / tf.sec);
        const a = st.active;
        if (a) {
          a.extreme = a.side === "Long" ? Math.max(a.extreme, price) : Math.min(a.extreme, price);
          a.highPnl = Math.max(a.highPnl, pnl(s.name, a.side, a.entry, a.extreme));
          if (a.sonuc === null) {
            const k = a.side === "Long" ? 1 : -1;
            if ((price - a.tp) * k >= 0) a.sonuc = "TP";
            else if ((a.sl - price) * k >= 0) a.sonuc = "SL";
          }
          // Telegram limiti icin ayni mesaj en fazla 3 sn'de bir duzenlenir
          if (a.messageId && (a.highPnl > a.sentPnl || (a.sonuc && a.sonuc !== a.sentSonuc)) && now - a.lastEdit >= 3000) {
            a.lastEdit = now;
            const res = await tg(this.env, "editMessageText", { chat_id: chatId(this.env), message_id: a.messageId, text: msgText(a) });
            if (res.ok) { a.sentPnl = a.highPnl; a.sentSonuc = a.sonuc; }
          }
        }

        if (st.bucket !== bucket) {
          try {
            const e = await readEma(ids[s.name], tf, s.ema, now);
            let ok = true;
            if (st.trend && e.side !== st.trend) {
              const sig = { symbol: s.name, side: e.side, tf: tf.name, entry: price, t: now, extreme: price, highPnl: 0, sentPnl: 0, lastEdit: now, messageId: null, ...plan(e.side, price, findLevels(e.rows, price)) };
              const sent = await tg(this.env, "sendMessage", { chat_id: chatId(this.env), text: msgText(sig) });
              ok = sent.ok;
              this.state.hata = ok ? null : `${fmtTime(now)} ${sent.description}`;
              if (ok) { sig.messageId = sent.result?.message_id || null; st.active = sig; }
              changed = true;
            }
            Object.assign(st, { fast: e.fast, slow: e.slow, n: e.n, lastT: e.lastT });
            if (ok) st.trend = e.side; // gonderilemezse tekrar denenir
            // son mum henuz gelmediyse dakikanin ilk 10 sn'sinde tekrar dene
            if (ok && (e.fresh || now % (tf.sec * 1000) > 10000)) st.bucket = bucket;
            this.state.mumHatasi = null;
          } catch (e) {
            this.state.mumHatasi = `${fmtTime(now)} ${e}`;
          }
        }
      }
    }

    // Ucretsiz plan yazma siniri icin dakikada bir kaydet
    if (changed || now - this.lastSave >= 60000) {
      await this.ctx.storage.put("state3", this.state);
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
    if (path === "/durum") return Response.json(await stub(env).status());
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
