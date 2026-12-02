// Dyżury KRAMM: w ostatni dzień roboczy miesiąca dziewczyny zaznaczają dyżury na kolejny miesiąc,
// a każdego dnia Asystentka pokazuje, kto ma dyżur.
const czas = require('./czas');

const MIESIACE = ['styczeń', 'luty', 'marzec', 'kwiecień', 'maj', 'czerwiec', 'lipiec', 'sierpień', 'wrzesień', 'październik', 'listopad', 'grudzień'];
const MIESIACE_B = ['styczeń', 'luty', 'marzec', 'kwiecień', 'maj', 'czerwiec', 'lipiec', 'sierpień', 'wrzesień', 'październik', 'listopad', 'grudzień'];

const miesiacZ = d => d.slice(0, 7);
function kolejnyMiesiac(m) { const [r, mm] = m.split('-').map(Number); return mm === 12 ? `${r + 1}-01` : `${r}-${String(mm + 1).padStart(2, '0')}`; }
function nazwaMiesiaca(m) { return MIESIACE[+m.slice(5, 7) - 1]; }
function ostatniDzienRoboczy(m) {
  const [r, mm] = m.split('-').map(Number);
  const d = new Date(Date.UTC(r, mm, 0, 12));   // ostatni dzień miesiąca
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
const czyOstatniRoboczy = (dzien = czas.dzien()) => ostatniDzienRoboczy(miesiacZ(dzien)) === dzien;

// { 'YYYY-MM-DD': [{ email, imie }] }
async function miesiac(db, m) {
  const d = (await db.collection('dyzury').doc(m).get()).data() || {};
  const out = {};
  for (const [dzien, osoby] of Object.entries(d.dni || {})) {
    const lista = Object.values(osoby || {}).filter(o => o && o.email);
    if (lista.length) out[dzien] = lista.sort((a, b) => a.imie.localeCompare(b.imie, 'pl'));
  }
  return out;
}
async function dnia(db, dzien) { return (await miesiac(db, miesiacZ(dzien)))[dzien] || []; }

// przełącza dyżur agentki w danym dniu; zwraca true, gdy dyżur jest teraz zaznaczony
async function przelacz(db, { dzien, email, imie, api }) {
  const ref = db.collection('dyzury').doc(miesiacZ(dzien));
  const klucz = email.replace(/[^a-z0-9]/gi, '_');
  const wynik = await db.runTransaction(async t => {
    const d = (await t.get(ref)).data() || { dni: {} };
    const dni = d.dni || {}; const os = { ...(dni[dzien] || {}) };
    const jest = !!os[klucz];
    if (jest) delete os[klucz]; else os[klucz] = { email, imie };
    dni[dzien] = os;
    t.set(ref, { dni }, { merge: false });
    return !jest;
  });
  // wydarzenie całodniowe w kalendarzu agentki
  const wRef = db.collection('agentki').doc(email).collection('dyzury_kalendarz').doc(dzien);
  try {
    if (wynik) {
      const nast = czas.dodajDni(dzien, 1);
      const e = await api('https://www.googleapis.com/calendar/v3/calendars/primary/events', { method: 'POST', body: JSON.stringify({
        summary: 'Dyżur KRAMM', description: 'Dodane w Asystentce KRAMM', start: { date: dzien }, end: { date: nast },
        transparency: 'transparent', reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 15 * 60 }] } }) });
      if (e && e.id) await wRef.set({ id: e.id });
    } else {
      const w = (await wRef.get()).data();
      if (w && w.id) await api(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${w.id}`, { method: 'DELETE' }).catch(() => {});
      await wRef.delete().catch(() => {});
    }
  } catch (e) { /* kalendarz nie jest konieczny - dyżur i tak jest zapisany */ }
  return wynik;
}

module.exports = { miesiac, dnia, przelacz, kolejnyMiesiac, nazwaMiesiaca, ostatniDzienRoboczy, czyOstatniRoboczy, miesiacZ, MIESIACE_B };
