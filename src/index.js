import { DurableObject } from "cloudflare:workers";

// Telegram ayarlari (bu dosyayi kimseyle paylasma)
const BOT_TOKEN = "8990171649:AAHVp2HSon6QxfwRaCWFyGT2zcsIYjN3rkY";
const CHAT_ID = "-1005864149791";
const token = (env) => env.TELEGRAM_BOT_TOKEN || BOT_TOKEN;
const chatId = (env) => env.TELEGRAM_CHAT_ID || CHAT_ID;

const API = "https://api-gateway.hz.vestmarkets.com";
// ids: API'deki olasi sembol adlari. /test ile dogrula.
const SYMBOLS = [
  { name: "GOLD", ids: ["GC-PERP", "GOLD-PERP", "GOLD-USD-PERP", "XAU-USD-PERP"], display: "Gold", ema: [110, 160] },
];
const TFS = [{ name: "1m", sec: 60 }, { name: "1h", sec: 3600, ema: [50, 150] }]; // ema yoksa sembolunki (110/160)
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
  return `⏰ ${fmtTime(s.t)} | ${s.side} | ${s.tf}\n🎯 Entry: ${s.entry} | ${s.side === "Long" ? "High" : "Low"}: ${s.extreme}\n💵 +$${s.highPnl.toLocaleString("tr-TR")} / Lot${lvText(s)}`;
};

// Ozet ayarlari (Turkiye saati)
const OZET_SAATI = 2; // gece 02:00, biten gunu ozetler (14:00 icin 14 yaz ve asagidaki "dun" hesabini degistir)
const GUN_MS = 86400000;
const trTarih = (t) => new Date(t + 3 * 3600000).toISOString().slice(0, 10); // Turkiye sabit UTC+3
const trSaat = (t) => new Date(t + 3 * 3600000).getUTCHours();
const gunBaslik = (t) => {
  const f = (o) => new Date(t).toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul", ...o });
  return `${f({ weekday: "long" })} - ${f({ day: "numeric", month: "long" })}`;
};
const para = (v) => v.toLocaleString("tr-TR");

const tumIslemler = (state) => {
  const acik = Object.values(state).map((v) => v?.active).filter(Boolean).map((a) => ({ ...a, acik: true }));
  return [...(state.gecmis || []), ...acik].sort((a, b) => a.t - b.t);
};

// Telegram mesaj siniri 4096 karakter: uzun ozet parcalara bolunur
function ozetMesajlari(islemler) {
  if (!islemler.length) return [];
  const bloklar = [];
  let gun = null;
  for (const i of islemler) {
    const satir = `⏰ ${fmtTime(i.t)} | ${i.side} | ${i.tf || "1m"}\n🎯 Entry: ${i.entry} | ${i.side === "Long" ? "High" : "Low"}: ${i.extreme}${i.acik ? " (Açık)" : ""}\n💵 +$${para(i.highPnl)} / Lot`;
    const g = trTarih(i.t);
    bloklar.push(g !== gun ? `${gunBaslik(i.t)}\n\n${satir}` : satir);
    gun = g;
  }
  const toplam = islemler.reduce((n, i) => n + i.highPnl, 0);
  // winrate: TP = kazanc, SL = kayip, ikisi de yoksa ters sinyaldeki fiyata bakilir
  const biten = islemler.map((i) => i.kazandi ?? (i.sonuc ? i.sonuc === "TP" : null)).filter((v) => v !== null);
  const kazanan = biten.filter(Boolean).length;
  const wr = biten.length ? `%${Math.round((100 * kazanan) / biten.length)} (${kazanan}/${biten.length})` : "-";
  bloklar.push(`🔢 Günün İşlemleri: ${islemler.length}\n🏆 Winrate: ${wr}\n💵 Genel Toplam: +$${para(toplam)}`);
  return bloklar.reduce((out, b) => {
    if (out.length && out[out.length - 1].length + b.length + 2 <= 4000) out[out.length - 1] += `\n\n${b}`;
    else out.push(b);
    return out;
  }, []);
}

// /ozet-test icin ornek gun
const ORNEK = "18 05:35 S 3716 3644 7200 1".split(",").map((r) => {
  const [g, saat, y, entry, extreme, highPnl, k] = r.split(" ");
  return { t: Date.parse(`2026-12-${g}T${saat}:00+03:00`), side: y === "L" ? "Long" : "Short", entry: +entry, extreme: +extreme, highPnl: +highPnl, kazandi: k === "1" };
});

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

// Kesisimden sonra fiyat X$ sinyal yonunde giderse giris; cikis TP, SL veya ters kesisim
function backtest(rows, [fast, slow], x) {
  let f = null, y = null, yon = null, bekle = null, poz = null, n = 0, kazanan = 0, net = 0;
  const kapat = (puan) => { n++; net += puan; if (puan > 0) kazanan++; poz = null; };
  rows.forEach((r, i) => {
    f = emaNext(f, r.c, fast); y = emaNext(y, r.c, slow);
    if (poz) { // ayni mumda ikisi de varsa once SL sayilir
      if ((poz.k > 0 ? poz.giris - r.l : r.h - poz.giris) >= SL_USD) kapat(-SL_USD);
      else if ((poz.k > 0 ? r.h - poz.giris : poz.giris - r.l) >= TP_USD) kapat(TP_USD);
    }
    const yeni = f > y ? 1 : -1;
    if (i >= slow * 2 && yon !== null && yeni !== yon) { // ilk mumlar EMA isinmasi
      if (poz) kapat((r.c - poz.giris) * poz.k);
      bekle = { k: yeni, hedef: r.c + yeni * x };
    }
    yon = yeni;
    if (bekle && ((bekle.k > 0 ? r.h : r.l) - bekle.hedef) * bekle.k >= 0) { poz = { k: bekle.k, giris: bekle.hedef }; bekle = null; }
  });
  return `${x}$ bekle: ${n} islem | winrate ${n ? "%" + Math.round((100 * kazanan) / n) : "-"} | net ${net.toFixed(1)} puan`;
}

// /grafik: fiyat, iki EMA, BUY (yesil) ve SELL (kirmizi) ucgenleri
function grafik(rows, [fast, slow]) {
  let f = null, y = null;
  const tum = rows.map((r) => ({ t: r.t, c: r.c, f: (f = emaNext(f, r.c, fast)), y: (y = emaNext(y, r.c, slow)) }));
  const bas = Math.min(slow, tum.length - 2), d = tum.slice(bas); // EMA isinma mumlari cizilmez
  const G = 1400, Y = 520, vals = d.flatMap((p) => [p.c, p.f, p.y]);
  const min = Math.min(...vals) - 2, max = Math.max(...vals) + 2;
  const X = (i) => 10 + (i * (G - 80)) / (d.length - 1), Yk = (v) => 20 + ((max - v) * (Y - 60)) / (max - min);
  const cizgi = (k, renk, w) => `<polyline fill="none" stroke="${renk}" stroke-width="${w}" points="${d.map((p, i) => `${X(i).toFixed(1)},${Yk(p[k]).toFixed(1)}`).join(" ")}"/>`;
  const isaret = d.map((p, i) => {
    const once = tum[bas + i - 1];
    if (!once || p.f > p.y === once.f > once.y) return "";
    const al = p.f > p.y, x = X(i), yy = Yk(p.c) + (al ? 22 : -22), k = al ? -1 : 1;
    return `<path fill="${al ? "#16a34a" : "#dc2626"}" d="M${x},${yy + k * 11}L${x - 10},${yy - k * 7}L${x + 10},${yy - k * 7}Z"/><text x="${x}" y="${yy + (al ? 22 : -14)}" text-anchor="middle" fill="${al ? "#16a34a" : "#dc2626"}">${al ? "BUY" : "SELL"} ${p.c}</text>`;
  }).join("");
  const eksen = [0, 1, 2, 3, 4].map((n) => {
    const v = min + ((max - min) * n) / 4, i = Math.round(((d.length - 1) * n) / 4);
    return `<line x1="10" x2="${G - 70}" y1="${Yk(v)}" y2="${Yk(v)}" stroke="#ddd"/><text x="${G - 62}" y="${Yk(v) + 4}">${v.toFixed(1)}</text><text x="${X(i)}" y="${Y - 8}" text-anchor="${n === 0 ? "start" : n === 4 ? "end" : "middle"}">${fmtTime(d[i].t)}</text>`;
  }).join("");
  return `<!doctype html><meta charset="utf-8"><title>Gold</title><body style="margin:0;background:#fff"><svg viewBox="0 0 ${G} ${Y}" width="100%" font-family="sans-serif" font-size="13">${eksen}${cizgi("c", "#999", 1)}${cizgi("f", "#f97316", 2)}${cizgi("y", "#2563eb", 2)}${isaret}<text x="12" y="16">Gold 1m | EMA ${fast} (turuncu) / ${slow} (mavi)</text></svg>`;
}

export class Signal extends DurableObject {
  state = null;
  lastSave = 0;

  async start() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  async status() {
    const state = this.state ?? (await this.ctx.storage.get("state4")) ?? {};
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

  // Gondermeden onizleme: bugunun ozeti
  async onizle() {
    const state = this.state ?? (await this.ctx.storage.get("state4")) ?? {};
    const bugun = trTarih(Date.now());
    return ozetMesajlari(tumIslemler(state).filter((i) => trTarih(i.t) === bugun)).join("\n\n") || "Henuz islem yok.";
  }

  async ozet(now) {
    const st = this.state;
    const bugun = trTarih(now);
    if (trSaat(now) >= OZET_SAATI && st.ozetGun !== bugun) {
      const dun = trTarih(now - GUN_MS);
      const kuyruk = ozetMesajlari(tumIslemler(st).filter((i) => trTarih(i.t) === dun));
      st.kuyruk = [...(st.kuyruk || []), ...kuyruk];
      st.ozetGun = bugun;
      await this.ctx.storage.put("state4", st);
    }
    // sirayla gonder; hata olursa 10 sn sonra tekrar dene
    if (st.kuyruk?.length && now - (this.sonDeneme || 0) >= 10000) {
      this.sonDeneme = now;
      const r = await tg(this.env, "sendMessage", { chat_id: chatId(this.env), text: st.kuyruk[0], parse_mode: "HTML" });
      if (r.ok) { st.kuyruk.shift(); await this.ctx.storage.put("state4", st); }
      else st.hata = `${fmtTime(now)} ${r.description}`;
    }
  }

  async alarm() {
    await this.ctx.storage.setAlarm(Date.now() + 1000); // sonraki saniye
    try { await this.tick(); } catch (e) { console.log("tick hatasi", String(e)); }
  }

  async tick() {
    this.state ??= (await this.ctx.storage.get("state4")) || {};
    await this.ozet(Date.now());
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
        const ema = tf.ema || s.ema;
        const ayar = ema.join("/");
        if (st.ayar !== ayar) Object.assign(st, { ayar, trend: null, bucket: null }); // EMA degisince yanlis sinyal gelmesin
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
            const e = await readEma(ids[s.name], tf, ema, now);
            let ok = true;
            if (st.trend && e.side !== st.trend) {
              const sig = { symbol: s.name, side: e.side, tf: tf.name, entry: price, t: now, extreme: price, highPnl: 0, sentPnl: 0, lastEdit: now, messageId: null, ...plan(e.side, price, findLevels(e.rows, price)) };
              const sent = await tg(this.env, "sendMessage", { chat_id: chatId(this.env), text: msgText(sig) });
              ok = sent.ok;
              this.state.hata = ok ? null : `${fmtTime(now)} ${sent.description}`;
              if (ok) {
                sig.messageId = sent.result?.message_id || null;
                const e0 = st.active; // kapanan islemi gecmise ekle (14 gun saklanir)
                if (e0) this.state.gecmis = [...(this.state.gecmis || []), { t: e0.t, tf: e0.tf, side: e0.side, entry: e0.entry, extreme: e0.extreme, highPnl: e0.highPnl, kazandi: e0.sonuc ? e0.sonuc === "TP" : (price - e0.entry) * (e0.side === "Long" ? 1 : -1) > 0 }].filter((i) => now - i.t < 14 * GUN_MS);
                st.active = sig;
              }
              changed = true;
            }
            Object.assign(st, { fast: e.fast, slow: e.slow, n: e.n, lastT: e.lastT });
            if (ok) st.trend = e.side; // gonderilemezse tekrar denenir
            // son mum henuz gelmediyse dakikanin ilk 10 sn'sinde tekrar dene
            if (ok && (e.fresh || now % (tf.sec * 1000) > 10000)) st.bucket = bucket;
            this.state.mumHatasi = null;
          } catch (e) {
            this.state.mumHatasi = `${fmtTime(now)} ${tf.name} ${e}`;
          }
        }
      }
    }

    // Ucretsiz plan yazma siniri icin dakikada bir kaydet
    if (changed || now - this.lastSave >= 60000) {
      await this.ctx.storage.put("state4", this.state);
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
    if (path === "/ozet") return new Response(await stub(env).onizle(), { headers: { "content-type": "text/plain; charset=utf-8" } });
    if (path === "/backtest") {
      try {
        const { ids } = await readPrices();
        const s = SYMBOLS[0];
        const { rows } = await readEma(ids[s.name], TFS[0], s.ema, Date.now());
        const out = [`Son ${rows.length} mum (spread/komisyon yok)`, ...[[50, 160], [110, 160], [110, 260]].flatMap((ema) => [`\nEMA ${ema.join("/")}`, ...[0, 2, 3, 5, 8, 10].map((x) => backtest(rows, ema, x))])];
        return new Response(out.join("\n"), { headers: { "content-type": "text/plain; charset=utf-8" } });
      } catch (e) { return new Response(String(e), { status: 502 }); }
    }
    if (path === "/ozet-test") {
      const sonuc = [];
      for (const m of ozetMesajlari(ORNEK)) sonuc.push(await tg(env, "sendMessage", { chat_id: chatId(env), text: "ÖRNEK\n\n" + m, parse_mode: "HTML" }));
      return Response.json(sonuc);
    }
    if (path === "/grafik") {
      try {
        const { ids } = await readPrices();
        const s = SYMBOLS[0];
        const q = new URL(req.url).searchParams.get("ema")?.split(",").map(Number);
        const ema = q?.length === 2 && q.every((n) => n > 1 && n <= 500) ? q : s.ema;
        const { rows } = await readEma(ids[s.name], TFS[0], ema, Date.now());
        return new Response(grafik(rows, ema), { headers: { "content-type": "text/html; charset=utf-8" } });
      } catch (e) { return new Response(String(e), { status: 502 }); }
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
