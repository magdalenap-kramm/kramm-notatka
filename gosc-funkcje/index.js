// Aplikacja gościa KRAMM Apartments - zaplecze (Firebase Cloud Functions, region Warszawa).
// Strona gościa i panel Sylwii leżą w folderze gosc/ (Firebase Hosting), a zapytania /api/** trafiają tutaj.
// Sekrety (Secret Manager): HOTRES_AUTH, HOTRES_APIKEY, SMSAPI_TOKEN, GOSC_PANEL_HASLO, GOSC_SESJA, ANTHROPIC_API_KEY.
// Wpisanie "demo" jako HOTRES_AUTH / SMSAPI_TOKEN uruchamia tryb testowy bez Hotres i bez SMS-ów.

const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const crypto = require("crypto");
const express = require("express");
const hotres = require("./hotres");
const { sendSms } = require("./sms");
const bot = require("./bot");
const Z = require("./zasady");

admin.initializeApp();
const db = admin.firestore();
hotres.init(db);
const FV = admin.firestore.FieldValue;

const REGION = "europe-central2";
const SEKRETY = ["HOTRES_AUTH", "HOTRES_APIKEY", "SMSAPI_TOKEN", "GOSC_PANEL_HASLO", "GOSC_SESJA", "ANTHROPIC_API_KEY"].map(n => defineSecret(n));

// ---------- pomocnicze ----------
const COOKIE = "__session"; // Firebase Hosting przepuszcza do funkcji tylko ciasteczko o tej nazwie
const warsawNow = () => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Warsaw", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
};
function codesOpen(r) {
  const { date, time } = warsawNow();
  if (date < r.arrival || date > r.departure) return false;
  if (date === r.departure && time >= Z.wymeldowaniePozne) return false;
  return true;
}
const maskPhone = p => p ? `+${p.slice(0, 2)} *** *** ${p.slice(-3)}` : "";
const sha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const safeEq = (a, b) => crypto.timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));

async function settings() {
  const s = await db.collection("gosc_system").doc("ustawienia").get();
  return { sylwiaTelefon: "", sylwiaWhatsapp: "", smsNadawca: "", ...(s.exists ? s.data() : {}) };
}

const DEMO_CARD = {
  nazwa: "Apartament Scandi", adres: "ul. Przykładowa 12/4, 60-000 Poznań", domofon: "Wybierz 04 i naciśnij dzwonek",
  wejscie: ["Wejdź do budynku i wjedź windą na 2. piętro.", "Skrzynka na klucze wisi przy drzwiach apartamentu. Otwórz ją kodem.", "Po wyjściu zawsze zamykaj skrzynkę."],
  parking: { opis: "Parking podziemny, miejsce nr 14. Pilot leży na komodzie w przedpokoju. Przy pierwszym przyjeździe najpierw odbierz klucze ze skrzynki, weź pilot z mieszkania i dopiero wtedy wjedź do hali." },
  wifi: { siec: "KRAMM-Scandi", haslo: "przyklad123" }, zwierzeta: false,
  wymeldowanie: "Zostaw klucze w skrzynce i zamknij ją.",
};
async function cardFor(r) {
  const room = r.rooms[0] || {};
  for (const key of [room.roomId, room.code].filter(Boolean)) {
    const s = await db.collection("gosc_apartamenty").doc(String(key).replace(/\//g, "_")).get();
    if (s.exists) return s.data();
  }
  if (room.roomId === "demo-scandi") return DEMO_CARD;
  return { nazwa: room.title || "Apartament KRAMM" };
}

// Sesja gościa: podpisany token w ciasteczku (bez zapisu w bazie).
const sign = body => crypto.createHmac("sha256", process.env.GOSC_SESJA).update(body).digest("base64url");
function issueToken(p) { const b = Buffer.from(JSON.stringify(p)).toString("base64url"); return `${b}.${sign(b)}`; }
function readToken(t) {
  if (!t || !t.includes(".")) return null;
  const [b, s] = t.split(".");
  if (!safeEq(s, sign(b))) return null;
  try { const p = JSON.parse(Buffer.from(b, "base64url").toString()); return p.exp > Date.now() ? p : null; } catch { return null; }
}
const getCookie = req => { const m = (req.headers.cookie || "").match(new RegExp(`(?:^|; )${COOKIE}=([^;]+)`)); return m ? decodeURIComponent(m[1]) : null; };

// Limit prób z jednego adresu (w pamięci instancji - wystarczy przy tym ruchu).
function limiter(max, windowMs) {
  const hits = new Map();
  let reset = Date.now() + windowMs;
  return (req, res, next) => {
    if (Date.now() > reset) { hits.clear(); reset = Date.now() + windowMs; }
    const ip = String(req.headers["x-forwarded-for"] || req.ip || "x").split(",")[0].trim();
    const n = (hits.get(ip) || 0) + 1; hits.set(ip, n);
    if (n > max) return res.status(429).json({ error: "Za dużo prób. Spróbuj ponownie za kilka minut." });
    next();
  };
}
const wrap = fn => (req, res, next) => fn(req, res, next).catch(next);

async function guest(req, res, next) {
  const s = readToken(getCookie(req));
  if (!s) return res.status(401).json({ error: "Sesja wygasła. Zaloguj się ponownie." });
  try {
    const r = await hotres.getById(s.resId);
    if (!r || r.status === "canceled" || r.status === "cancelled") return res.status(401).json({ error: "Rezerwacja jest nieaktywna." });
    req.reservation = r; next();
  } catch (e) { next(e); }
}
function staff(req, res, next) {
  const want = process.env.GOSC_PANEL_HASLO || "";
  if (!want || !safeEq(String(req.get("x-panel-password") || ""), want)) return res.status(401).json({ error: "Nieprawidłowe hasło" });
  next();
}

// ---------- rozmowy (Firestore: gosc_watki/{id rezerwacji}) ----------
const threads = db.collection("gosc_watki");
async function thread(r) {
  const ref = threads.doc(r.id);
  const s = await ref.get();
  const info = { guest: `${r.firstName} ${r.lastName}`.trim(), apartment: (r.rooms[0] && (r.rooms[0].title || r.rooms[0].code)) || "", arrival: r.arrival, departure: r.departure, number: r.number };
  if (!s.exists) { const t = { ...info, messages: [], open: false, reason: "", unreadStaff: 0, lastAt: "" }; await ref.set(t); return { ref, ...t }; }
  return { ref, ...s.data(), ...info };
}
async function addMsg(ref, who, text, extra = {}) {
  const m = { id: crypto.randomBytes(6).toString("hex"), who, text: String(text).slice(0, 2000), at: new Date().toISOString() };
  await ref.update({ messages: FV.arrayUnion(m), lastAt: m.at, last: m.text.slice(0, 140), ...(who === "guest" ? { unreadStaff: FV.increment(1) } : {}), ...extra });
  return m;
}
const publicMsg = m => ({ id: m.id, who: m.who, text: m.text, at: m.at });

// ---------- aplikacja ----------
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "50kb" }));
app.use((req, res, next) => { res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }); next(); });

app.post("/api/login", limiter(10, 15 * 60e3), wrap(async (req, res) => {
  const { number, lastName } = req.body || {};
  if (!number || !lastName) return res.status(400).json({ error: "Podaj numer rezerwacji i nazwisko." });
  const r = await hotres.findReservation(String(number).slice(0, 40), String(lastName).slice(0, 80));
  const cfg = await settings();
  if (!r) return res.status(404).json({ error: "Nie znalazłyśmy takiej rezerwacji. Sprawdź numer i nazwisko z potwierdzenia." });
  if (r.departure < warsawNow().date) return res.status(410).json({ error: "Ten pobyt już się zakończył." });
  if (!r.phone) return res.status(409).json({ error: "W rezerwacji brakuje numeru telefonu. Napisz do nas na WhatsApp.", whatsapp: cfg.sylwiaWhatsapp });
  const id = crypto.randomBytes(16).toString("hex");
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, "0");
  await db.collection("gosc_logowania").doc(id).set({ resId: r.id, kod: sha(id + code), exp: Date.now() + 10 * 60e3, proby: 0 });
  await sendSms(r.phone, `KRAMM Apartments: kod logowania ${code}. Wazny 10 minut. Nie przekazuj go nikomu.`, cfg.smsNadawca);
  const demo = hotres.mode() === "demo" && (process.env.SMSAPI_TOKEN || "demo") === "demo";
  res.json({ pendingId: id, phone: maskPhone(r.phone), ...(demo ? { demoCode: code } : {}) });
}));

app.post("/api/verify", limiter(20, 15 * 60e3), wrap(async (req, res) => {
  const { pendingId, code } = req.body || {};
  if (!/^[a-f0-9]{32}$/.test(String(pendingId || ""))) return res.status(410).json({ error: "Zaloguj się ponownie.", restart: true });
  const ref = db.collection("gosc_logowania").doc(pendingId);
  const out = await db.runTransaction(async t => {
    const s = await t.get(ref);
    if (!s.exists || s.get("exp") < Date.now()) { if (s.exists) t.delete(ref); return { error: "Kod wygasł. Zaloguj się ponownie.", restart: true }; }
    if (s.get("proby") >= 5) { t.delete(ref); return { error: "Za dużo błędnych prób. Zaloguj się ponownie.", restart: true }; }
    if (!safeEq(sha(pendingId + String(code || "").trim()), s.get("kod"))) { t.update(ref, { proby: FV.increment(1) }); return { error: "Kod jest nieprawidłowy." }; }
    t.delete(ref); return { resId: s.get("resId") };
  });
  if (out.error) return res.status(out.restart ? 410 : 400).json(out);
  const r = await hotres.getById(out.resId);
  const exp = new Date(`${r.departure}T23:59:59+01:00`).getTime() + 2 * 864e5;
  res.set("Set-Cookie", `${COOKIE}=${encodeURIComponent(issueToken({ resId: r.id, exp }))}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor((exp - Date.now()) / 1000)}`);
  res.json({ ok: true });
}));

app.post("/api/logout", (req, res) => {
  res.set("Set-Cookie", `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
});

app.get("/api/stay", guest, wrap(async (req, res) => {
  const r = req.reservation, card = await cardFor(r), open = codesOpen(r), cfg = await settings();
  const room = r.rooms[0] || {};
  res.json({
    guest: { firstName: r.firstName },
    reservation: { number: r.number, arrival: r.arrival, departure: r.departure, adults: r.rooms.reduce((s, x) => s + x.adults, 0), children: r.rooms.reduce((s, x) => s + x.children, 0) },
    apartment: {
      name: card.nazwa || room.title, address: card.adres || "", map: card.mapa || "", intercom: card.domofon || "",
      steps: card.wejscie || [], parking: card.parking && card.parking.opis ? card.parking : null,
      wifi: open ? card.wifi || null : null, checkout: card.wymeldowanie || "", notes: card.uwagi || "",
    },
    access: open ? { open: true, door: room.keyCode || "", box: card.kodSkrzynki || "" } : { open: false, from: r.arrival },
    rules: { checkin: Z.zameldowanie, checkout: Z.wymeldowanie, lateCheckout: Z.wymeldowaniePozne, prices: Z.cennik, luggage: Z.bagaz, support: Z.wsparcie, emergency: Z.awaria },
    contact: { name: Z.opiekunka, nameWith: Z.opiekunkaZ, whatsapp: cfg.sylwiaWhatsapp },
  });
}));

app.get("/api/messages", guest, wrap(async (req, res) => {
  const t = await thread(req.reservation);
  res.json({ open: t.open, messages: t.messages.map(publicMsg) });
}));

app.post("/api/messages", guest, limiter(40, 10 * 60e3), wrap(async (req, res) => {
  const text = String((req.body || {}).text || "").trim().slice(0, 1000);
  if (!text) return res.status(400).json({ error: "Pusta wiadomość" });
  const t = await thread(req.reservation);
  await addMsg(t.ref, "guest", text);
  if (!t.open) {
    const a = await bot.answer(text, await cardFor(req.reservation), [...t.messages, { who: "guest", text }]);
    await addMsg(t.ref, "bot", a.text);
    if (a.handover) {
      await addMsg(t.ref, "system", `Rozmowa przekazana do ${Z.opiekunkaDo}`, { open: true, reason: a.handover });
      const cfg = await settings();
      if (cfg.sylwiaTelefon) {
        const host = req.get("x-forwarded-host") || req.get("host");
        await sendSms(cfg.sylwiaTelefon, `KRAMM gosc: ${t.guest}, ${t.apartment} - ${a.handover}. https://${host}/panel.html`, cfg.smsNadawca).catch(e => console.error("SMS do Sylwii:", e.message));
      }
    }
  }
  const s = await t.ref.get();
  res.json({ open: s.get("open"), messages: s.get("messages").map(publicMsg) });
}));

// ---------- panel Sylwii ----------
app.get("/api/panel/threads", staff, wrap(async (req, res) => {
  const limit = new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
  const snap = await threads.orderBy("lastAt", "desc").limit(200).get();
  const out = [];
  for (const d of snap.docs) {
    const t = d.data();
    if (t.departure && t.departure < limit) { await d.ref.delete(); continue; } // RODO: 60 dni po wyjeździe
    out.push({ id: d.id, guest: t.guest, apartment: t.apartment, number: t.number, arrival: t.arrival, departure: t.departure, open: t.open, reason: t.reason || "", unread: t.unreadStaff || 0, lastAt: t.lastAt, last: t.last || "" });
  }
  res.json(out);
}));
app.get("/api/panel/threads/:id", staff, wrap(async (req, res) => {
  const ref = threads.doc(req.params.id); const s = await ref.get();
  if (!s.exists) return res.status(404).json({ error: "Brak rozmowy" });
  await ref.update({ unreadStaff: 0 });
  res.json({ id: s.id, ...s.data(), messages: (s.get("messages") || []).map(publicMsg) });
}));
app.post("/api/panel/threads/:id/reply", staff, wrap(async (req, res) => {
  const ref = threads.doc(req.params.id); const text = String((req.body || {}).text || "").trim();
  if (!text || !(await ref.get()).exists) return res.status(400).json({ error: "Brak rozmowy lub treści" });
  await addMsg(ref, "staff", text, { open: true });
  res.json({ ok: true });
}));
app.post("/api/panel/threads/:id/close", staff, wrap(async (req, res) => {
  const ref = threads.doc(req.params.id);
  if (!(await ref.get()).exists) return res.status(404).json({ error: "Brak rozmowy" });
  await addMsg(ref, "system", "Asystentka znowu odpowiada na pytania", { open: false, reason: "" });
  res.json({ ok: true });
}));

// Apartamenty i ustawienia
app.get("/api/panel/apartments", staff, wrap(async (req, res) => {
  const [snap, rooms] = await Promise.all([db.collection("gosc_apartamenty").get(), hotres.rooms().catch(() => [])]);
  res.json({ cards: snap.docs.map(d => ({ key: d.id, ...d.data() })), rooms, mode: hotres.mode() });
}));
app.post("/api/panel/apartments/:key", staff, wrap(async (req, res) => {
  const key = String(req.params.key).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60);
  const c = req.body || {};
  if (!key || !c.nazwa) return res.status(400).json({ error: "Podaj pokój z Hotres i nazwę apartamentu." });
  const txt = v => String(v || "").slice(0, 1500);
  await db.collection("gosc_apartamenty").doc(key).set({
    nazwa: txt(c.nazwa), adres: txt(c.adres), mapa: txt(c.mapa), domofon: txt(c.domofon), kodSkrzynki: txt(c.kodSkrzynki).slice(0, 20),
    wejscie: (Array.isArray(c.wejscie) ? c.wejscie : []).map(txt).filter(Boolean).slice(0, 12),
    parking: { opis: txt(c.parking && c.parking.opis) }, wifi: { siec: txt(c.wifi && c.wifi.siec), haslo: txt(c.wifi && c.wifi.haslo) },
    zwierzeta: !!c.zwierzeta, wymeldowanie: txt(c.wymeldowanie), uwagi: txt(c.uwagi),
  });
  res.json({ ok: true });
}));
app.post("/api/panel/apartments/:key/delete", staff, wrap(async (req, res) => {
  await db.collection("gosc_apartamenty").doc(String(req.params.key)).delete(); res.json({ ok: true });
}));
app.get("/api/panel/settings", staff, wrap(async (req, res) => res.json(await settings())));
app.post("/api/panel/settings", staff, wrap(async (req, res) => {
  const b = req.body || {}, num = v => String(v || "").replace(/\D/g, "").slice(0, 15);
  await db.collection("gosc_system").doc("ustawienia").set({ sylwiaTelefon: num(b.sylwiaTelefon), sylwiaWhatsapp: num(b.sylwiaWhatsapp), smsNadawca: String(b.smsNadawca || "").replace(/[^A-Za-z0-9 ]/g, "").slice(0, 11) });
  res.json({ ok: true });
}));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: err.code === "HOTRES_LIMIT" ? "System rezerwacji jest chwilowo przeciążony. Spróbuj za kilka minut." : "Coś poszło nie tak. Spróbuj ponownie." });
});

exports.gosc = onRequest({ region: REGION, invoker: "public", secrets: SEKRETY, memory: "256MiB", timeoutSeconds: 60, maxInstances: 5 }, app);
if (process.env.GOSC_TEST) exports._app = app; // tylko do testów lokalnych
