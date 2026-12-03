// Klient API Hotres (panel.hotres.pl/api_manual), wersja dla Firebase.
// Autoryzacja: parametry auth (Kod Auth) i apikey (Klucz API) w adresie zapytania.
// Limit Hotres: 120 zapytań na godzinę na obiekt - z tego samego klucza korzystają też inne usługi,
// dlatego aplikacja gościa bierze najwyżej HOURLY_BUDGET zapytań i trzyma wyniki w Firestore.

const BASE = "https://panel.hotres.pl/";
const HOURLY_BUDGET = 60;
const mode = () => (process.env.HOTRES_AUTH || "demo") === "demo" ? "demo" : "api";

let db;
const init = firestore => { db = firestore; };

const mem = new Map();
async function cached(key, ttlMs, fn) {
  const hit = mem.get(key);
  if (hit && hit.exp > Date.now()) return hit.value;
  const ref = db.collection("gosc_cache").doc(key);
  const snap = await ref.get();
  if (snap.exists && snap.get("exp") > Date.now()) {
    const value = JSON.parse(snap.get("json"));
    mem.set(key, { exp: snap.get("exp"), value });
    return value;
  }
  const value = await fn();
  const exp = Date.now() + ttlMs;
  mem.set(key, { exp, value });
  await ref.set({ exp, json: JSON.stringify(value ?? null) });
  return value;
}

async function takeBudget() {
  const hour = new Date().toISOString().slice(0, 13);
  const ref = db.collection("gosc_system").doc("hotres_limit");
  await db.runTransaction(async t => {
    const s = await t.get(ref);
    const n = s.exists && s.get("godzina") === hour ? s.get("licznik") : 0;
    if (n >= HOURLY_BUDGET) {
      const e = new Error("Limit zapytań do Hotres na tę godzinę został wykorzystany");
      e.code = "HOTRES_LIMIT";
      throw e;
    }
    t.set(ref, { godzina: hour, licznik: n + 1 });
  });
}

async function get(fn, params = {}) {
  await takeBudget();
  const qs = new URLSearchParams({ auth: process.env.HOTRES_AUTH.trim(), apikey: process.env.HOTRES_APIKEY.trim(), ...params });
  const res = await fetch(`${BASE}api_${fn}?${qs}`, { headers: { Accept: "application/json" } });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`Hotres ${fn}: odpowiedź nie jest JSON (HTTP ${res.status})`); }
  if (data && data.result === "error") throw new Error(`Hotres ${fn}: ${data.message || "błąd"}`);
  return data;
}

function normalize(r) {
  if (!r || !r.id) return null;
  const prefix = String(r.phone_prefix || "48").replace(/\D/g, "");
  const phone = String(r.phone || "").replace(/\D/g, "");
  return {
    id: String(r.id),
    number: String(r.number || ""),
    source: r.source || "",
    sourceNumber: r.source_number ? String(r.source_number) : "",
    status: r.status || "",
    firstName: r.first_name || "",
    lastName: r.last_name || "",
    phone: phone ? (phone.startsWith(prefix) && phone.length > 9 ? phone : prefix + phone) : "",
    lang: r.lang || "pl",
    arrival: r.arrival_date,
    departure: r.departure_date,
    rooms: (r.rooms || []).map(x => ({
      roomId: String(x.room_id || ""),
      code: x.code || "",
      title: x.title || "",
      keyCode: x.key_code || "",
      adults: Number(x.adults || 0),
      children: Number(x.child1 || 0) + Number(x.child2 || 0) + Number(x.child3 || 0),
    })),
  };
}

// ---------- tryb demo (sekret HOTRES_AUTH = demo) ----------
function demoData() {
  const d = n => { const t = new Date(); t.setDate(t.getDate() + n); return t.toLocaleDateString("sv-SE", { timeZone: "Europe/Warsaw" }); };
  return [
    { id: "900001", number: "1001", source: "booking", source_number: "4455667788", status: "confirmed",
      first_name: "Anna", last_name: "Nowak", phone: "600100200", phone_prefix: "48", lang: "pl",
      arrival_date: d(0), departure_date: d(3),
      rooms: [{ room_id: "demo-scandi", code: "SCANDI", title: "Apartament Scandi", key_code: "7314", adults: 2 }] },
    { id: "900002", number: "1002", source: "airbnb", source_number: "HMXYZ123", status: "confirmed",
      first_name: "John", last_name: "Smith", phone: "7700900123", phone_prefix: "44", lang: "en",
      arrival_date: d(5), departure_date: d(8),
      rooms: [{ room_id: "demo-scandi", code: "SCANDI", title: "Apartament Scandi", key_code: "5521", adults: 1 }] },
  ];
}

const active = r => r && r.status !== "canceled" && r.status !== "cancelled";

async function getByNumber(number) {
  number = String(number).trim();
  if (!/^[A-Za-z0-9-]{1,40}$/.test(number)) return null;
  if (mode() === "demo") return normalize(demoData().find(r => r.number === number));
  return cached(`nr_${number}`, 10 * 60e3, async () =>
    normalize(await get("reservationdetails", { reservations_number: number })
      .catch(e => { if (e.code === "HOTRES_LIMIT") throw e; return null; })));
}

// Lista nadchodzących i trwających pobytów, wspólna dla wszystkich gości (odświeżana co 15 min).
async function listUpcoming() {
  if (mode() === "demo") return demoData().map(normalize);
  return cached("upcoming", 15 * 60e3, async () => {
    const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Warsaw" });
    const since = new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 19).replace("T", " ");
    const list = await get("reservations", { mode: "changes", mod_date: since, departure_date: today });
    return (Array.isArray(list) ? list : []).map(normalize).filter(Boolean);
  });
}

async function getById(id) {
  id = String(id);
  if (mode() === "demo") return normalize(demoData().find(r => r.id === id));
  const fromList = (await listUpcoming().catch(() => [])).find(r => r.id === id);
  if (fromList && fromList.rooms.length && fromList.rooms.every(x => x.keyCode)) return fromList;
  return cached(`id_${id}`, 60 * 60e3, async () =>
    normalize(await get("reservationdetails", { reservations_id: id })));
}

const clean = s => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/ł/g, "l").replace(/[^a-z]/g, "");

async function findReservation(number, lastName) {
  const want = clean(lastName);
  if (!want) return null;
  const ok = r => active(r) && clean(r.lastName) === want;
  const direct = await getByNumber(number).catch(() => null);
  if (ok(direct)) return direct;
  const n = String(number).trim().toUpperCase();
  const hit = (await listUpcoming()).find(r => (r.sourceNumber.toUpperCase() === n || r.number === n) && ok(r));
  if (!hit) return null;
  return (await getById(hit.id).catch(() => null)) || hit;
}

// Pokoje z Hotres do panelu (odświeżane raz na dobę).
async function rooms() {
  if (mode() === "demo") return [{ roomId: "demo-scandi", code: "SCANDI" }];
  return cached("rooms", 24 * 3600e3, async () => {
    const list = await get("rooms");
    return (Array.isArray(list) ? list : []).map(r => ({ roomId: String(r.room_id), code: r.code || "", typeId: String(r.type_id || "") }));
  });
}

module.exports = { init, findReservation, getById, rooms, mode };
