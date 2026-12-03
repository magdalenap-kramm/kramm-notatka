// Test aplikacji gościa na atrapie Firestore i danych demo Hotres (bez sieci, bez SMS-ów).
// Uruchomienie: cd gosc-funkcje && npm install && npm test
const assert = require("assert");
const Module = require("module");

// ---------- atrapa firebase-admin ----------
const T = { union: Symbol("union"), inc: Symbol("inc") };
const FieldValue = { arrayUnion: (...e) => ({ [T.union]: e }), increment: n => ({ [T.inc]: n }) };
const store = new Map(); // "kolekcja/dok" -> obiekt
function apply(cur, patch) {
  const out = { ...cur };
  for (const [k, v] of Object.entries(patch)) {
    if (v && v[T.union]) out[k] = [...(out[k] || []), ...v[T.union]];
    else if (v && v[T.inc] !== undefined) out[k] = (out[k] || 0) + v[T.inc];
    else out[k] = v;
  }
  return out;
}
const snap = (id, data, ref) => ({ id, ref, exists: data !== undefined, data: () => data && JSON.parse(JSON.stringify(data)), get: k => data && data[k] });
function doc(col, id) {
  const key = `${col}/${id}`;
  const ref = {
    id,
    get: async () => snap(id, store.get(key), ref),
    set: async d => { store.set(key, apply({}, d)); },
    update: async d => { if (!store.has(key)) throw new Error("brak dokumentu"); store.set(key, apply(store.get(key), d)); },
    delete: async () => { store.delete(key); },
  };
  return ref;
}
function collection(col) {
  const all = () => [...store.entries()].filter(([k]) => k.startsWith(col + "/")).map(([k, v]) => snap(k.slice(col.length + 1), v, doc(col, k.slice(col.length + 1))));
  return {
    doc: id => doc(col, id),
    get: async () => ({ docs: all() }),
    orderBy: f => ({ limit: n => ({ get: async () => ({ docs: all().filter(d => d.get(f) !== undefined).sort((a, b) => String(b.get(f)).localeCompare(String(a.get(f)))).slice(0, n) }) }) }),
  };
}
const db = {
  collection,
  runTransaction: async fn => fn({ get: r => r.get(), set: (r, d) => r.set(d), update: (r, d) => r.update(d), delete: r => r.delete() }),
};
const fakeAdmin = { initializeApp() {}, firestore: Object.assign(() => db, { FieldValue }) };
const origLoad = Module._load;
Module._load = function (req, ...rest) { return req === "firebase-admin" ? fakeAdmin : origLoad.call(this, req, ...rest); };

Object.assign(process.env, { GOSC_TEST: "1", HOTRES_AUTH: "demo", HOTRES_APIKEY: "demo", SMSAPI_TOKEN: "demo", GOSC_PANEL_HASLO: "haslo-testowe", GOSC_SESJA: "x".repeat(64), ANTHROPIC_API_KEY: "" });
const { _app } = require("./index");
const bot = require("./bot");

(async () => {
  // reguły czatu
  const card = { parking: { opis: "Hala, pilot w mieszkaniu." }, wifi: { siec: "S", haslo: "H" } };
  assert.match(bot.ruleAnswer("O której zameldowanie?", card).text, /16:00/);
  assert.equal(bot.ruleAnswer("Gdzie zaparkować?", card).text, "Hala, pilot w mieszkaniu.");
  assert.ok(bot.ruleAnswer("Czy mogę wymeldować się o 12?", card).handover);
  assert.ok(!bot.ruleAnswer("Do której wymeldowanie?", card).handover);
  assert.ok(bot.ruleAnswer("Nie działa ogrzewanie", card).handover);

  const srv = _app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  let cookie = "";
  const call = async (path, body, headers = {}) => {
    const r = await fetch(base + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", cookie, ...headers }, body: body && JSON.stringify(body) });
    const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0];
    return { status: r.status, data: await r.json() };
  };
  const P = { "x-panel-password": "haslo-testowe" };
  const origLog = console.log; console.log = () => {};

  assert.equal((await call("/api/login", { number: "1001", lastName: "Kowalski" })).status, 404);
  let l = await call("/api/login", { number: "4455667788", lastName: "nowak" }); // numer z Booking.com
  assert.equal(l.status, 200); assert.match(l.data.demoCode, /^\d{6}$/);
  assert.equal((await call("/api/verify", { pendingId: l.data.pendingId, code: "000000" })).status, 400);
  assert.equal((await call("/api/stay")).status, 401);
  assert.equal((await call("/api/verify", { pendingId: l.data.pendingId, code: l.data.demoCode })).status, 200);
  assert.ok(cookie.startsWith("__session="));
  const stay = (await call("/api/stay")).data;
  assert.equal(stay.access.open, true); assert.equal(stay.access.door, "7314");

  let m = await call("/api/messages", { text: "Gdzie zostawić bagaż?" });
  assert.equal(m.data.open, false); assert.match(m.data.messages.at(-1).text, /Dworcu/);
  m = await call("/api/messages", { text: "Czy mogę wymeldować się o 12?" });
  assert.equal(m.data.open, true); assert.equal(m.data.messages.at(-1).who, "system");

  assert.equal((await call("/api/panel/threads", null, { "x-panel-password": "zle" })).status, 401);
  const th = (await call("/api/panel/threads", null, P)).data;
  assert.equal(th.length, 1); assert.equal(th[0].open, true); assert.ok(th[0].unread >= 2);
  await call(`/api/panel/threads/${th[0].id}/reply`, { text: "Potwierdzam do 12:00." }, P);
  assert.equal((await call("/api/messages")).data.messages.at(-1).text, "Potwierdzam do 12:00.");
  await call(`/api/panel/threads/${th[0].id}/close`, {}, P);
  m = await call("/api/messages", { text: "Jakie jest hasło do wifi?" });
  assert.equal(m.data.messages.at(-1).who, "bot");

  // karty i ustawienia
  assert.equal((await call("/api/panel/apartments/demo-scandi", { nazwa: "Scandi z panelu", wejscie: ["Krok 1"] }, P)).status, 200);
  assert.equal((await call("/api/stay")).data.apartment.name, "Scandi z panelu");
  await call("/api/panel/settings", { sylwiaWhatsapp: "+48 500 100 200" }, P);
  assert.equal((await call("/api/stay")).data.contact.whatsapp, "48500100200");

  // gość z przyjazdem za 5 dni nie widzi kodu
  cookie = "";
  l = await call("/api/login", { number: "1002", lastName: "Smith" });
  await call("/api/verify", { pendingId: l.data.pendingId, code: l.data.demoCode });
  const s2 = (await call("/api/stay")).data;
  assert.equal(s2.access.open, false); assert.equal(s2.access.door, undefined);

  console.log = origLog;
  srv.close();
  console.log("Wszystkie testy aplikacji gościa przeszły.");
})().catch(e => { console.error(e); process.exit(1); });
