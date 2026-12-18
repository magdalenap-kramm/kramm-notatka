// Przelewy dla właścicieli (najem krótko- i długoterminowy) na podstawie umów - bez faktur, więc nie ma ich w KSeF.
// Zapisujemy tylko nazwisko albo nazwę firmy, rodzaj najmu i kwotę. Numery kont zostają w mBanku (odbiorcy zdefiniowani).
// To pieniądze właścicieli, a nie koszt KRAMM - nie wchodzą do wyniku firmy.
const czas = require('./czas');

const col = db => db.collection('wyplaty_wlasciciele');
const RODZAJE = { krotki: 'Najem krótkoterminowy', dlugi: 'Najem długoterminowy' };
const kw = t => { const n = parseFloat(String(t || '').replace(/[\s\u00a0]|zł|pln/gi, '').replace(',', '.')); return isNaN(n) ? null : Math.round(n * 100) / 100; };

async function lista(db, m) {
  const l = (await col(db).where('miesiac', '==', m).get()).docs.map(x => ({ id: x.id, ...x.data() }));
  return l.sort((a, b) => (a.status === b.status ? a.nazwa.localeCompare(b.nazwa, 'pl') : a.status === 'do_wyslania' ? -1 : 1));
}

// „Kowalski 2500”, „Nowak Sp. z o.o.; 1 200,50” - jedna osoba na linię
function parsujLinie(tekst) {
  const out = [];
  for (const l of String(tekst || '').split(/\r?\n/)) {
    const m = /^(.*?)[\s;,:\t-]+(-?[\d\s\u00a0]+(?:[.,]\d{1,2})?)\s*(?:zł|pln)?\s*$/i.exec(l.trim());
    if (!m) continue;
    const nazwa = m[1].trim().replace(/[;,:-]+$/, '').trim(), k = kw(m[2]);
    if (nazwa && k > 0) out.push({ nazwa: nazwa.slice(0, 120), kwota: k });
  }
  return out;
}

async function dodaj(db, { miesiac, rodzaj, wpisy, termin, kto }) {
  if (!RODZAJE[rodzaj]) throw new Error('Wybierz rodzaj najmu');
  if (!wpisy.length) throw new Error('Wpisz nazwisko i kwotę, np. „Kowalski 2500”');
  const batch = db.batch();
  for (const w of wpisy.slice(0, 200)) batch.set(col(db).doc(), { miesiac, rodzaj, nazwa: w.nazwa, kwota: w.kwota, termin: /^\d{4}-\d{2}-\d{2}$/.test(termin || '') ? termin : null, status: 'do_wyslania', dodala: kto, czas: Date.now() });
  await batch.commit();
  return { dodane: wpisy.length, suma: Math.round(wpisy.reduce((a, w) => a + w.kwota, 0) * 100) / 100 };
}

async function doBriefu(db) {
  const m = czas.dzien().slice(0, 7);
  const l = (await lista(db, m)).filter(p => p.status === 'do_wyslania');
  if (!l.length) return null;
  return { do_wyslania: l.length, suma: Math.round(l.reduce((a, p) => a + p.kwota, 0)), po_terminie: l.filter(p => p.termin && p.termin < czas.dzien()).length };
}

module.exports = { col, RODZAJE, lista, parsujLinie, dodaj, doBriefu, kw };
