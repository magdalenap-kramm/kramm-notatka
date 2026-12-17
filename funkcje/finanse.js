// Finanse KRAMM - moduł tylko dla Dominiki i Ady (+ kwoty zysku od Magdy).
// Dane leżą wyłącznie w Firestore (bez dostępu z telefonów), widoczne tylko dla kont z listy.
const czas = require('./czas');

const FINANSE = ['dominika@kramm.pl', 'info@kramm.pl'];          // pełny dostęp do zakładki Finanse
const PODAJE_ZYSK = ['magdalena.p@kramm.pl'];                   // podaje zysk biura z najmu długiego i krótkiego
const czyFinanse = e => FINANSE.includes(String(e || '').toLowerCase());
const czyPodajeZysk = e => PODAJE_ZYSK.includes(String(e || '').toLowerCase());

const KATEGORIE_WYDATKOW = ['Koszty stałe', 'Pracownicy i zlecenia', 'Faktury', 'Właściciele - krótki najem', 'Podatki i ZUS', 'Inne'];
const KATEGORIE_WPLYWOW = ['Przychód - najem długi', 'Przychód - najem krótki', 'Sprzedaż / pośrednictwo', 'Od dziewczyn', 'Inne'];

const miesiacZ = d => String(d).slice(0, 7);
const kwota = v => Math.round(Number(String(v ?? '').replace(/\s/g, '').replace(',', '.')) * 100) / 100;
const col = db => db.collection('finanse_pozycje');

// koszty stałe -> pozycje w miesiącu (tworzone raz na miesiąc)
async function rozwinStale(db, m) {
  const flaga = db.collection('finanse_miesiace').doc(m);
  if ((await flaga.get()).exists) return;
  const stale = (await db.collection('finanse_stale').get()).docs.map(x => ({ id: x.id, ...x.data() })).filter(s => s.aktywny !== false);
  const batch = db.batch();
  for (const s of stale) {
    const dzien = String(Math.min(Math.max(+s.dzien || 10, 1), 28)).padStart(2, '0');
    batch.set(col(db).doc(`stale-${s.id}-${m}`), { miesiac: m, typ: 'wydatek', kategoria: 'Koszty stałe', nazwa: s.nazwa, kwota: kwota(s.kwota), termin: `${m}-${dzien}`, status: 'do_zaplaty', zrodlo: 'stale', staly: s.id, czas: Date.now() });
  }
  batch.set(flaga, { utworzono: Date.now() });
  await batch.commit();
}

async function pozycje(db, m) {
  if (m >= miesiacZ(czas.dzien())) await rozwinStale(db, m);
  const q = await col(db).where('miesiac', '==', m).get();
  return q.docs.map(x => ({ id: x.id, ...x.data() })).sort((a, b) => (a.termin || '').localeCompare(b.termin || '') || a.czas - b.czas);
}

function podsumuj(lista) {
  const s = { wplywy: 0, wplywyOczekiwane: 0, zysk: 0, wydatki: 0, zaplacone: 0, doZaplaty: 0, stale: 0, pracownicy: 0, kategorie: {} };
  for (const p of lista) {
    const k = kwota(p.kwota) || 0;
    if (p.typ === 'wplyw' && ['do_przejrzenia', 'pominiete'].includes(p.status)) { if (p.status === 'do_przejrzenia') s.doPrzejrzenia = (s.doPrzejrzenia || 0) + 1; continue; }
    if (p.typ === 'wplyw') {
      if (p.status === 'wplynelo') s.wplywy += k; else s.wplywyOczekiwane += k;
      if (/najem/.test(p.kategoria)) s.zysk += k;   // przychód z najmu (długi + krótki)
    } else {
      s.wydatki += k;
      if (p.status === 'potwierdzony' || p.status === 'wyslany') s.zaplacone += k; else s.doZaplaty += k;
      if (p.kategoria === 'Koszty stałe') s.stale += k;
      if (p.kategoria === 'Pracownicy i zlecenia') s.pracownicy += k;
    }
    const kl = `${p.typ}:${p.kategoria}`; s.kategorie[kl] = (s.kategorie[kl] || 0) + k;
  }
  s.doDyspozycji = Math.round((s.wplywy + s.wplywyOczekiwane - s.wydatki) * 100) / 100;
  s.naKoncieTeraz = Math.round((s.wplywy - s.zaplacone) * 100) / 100;
  for (const k of Object.keys(s)) if (typeof s[k] === 'number') s[k] = Math.round(s[k] * 100) / 100;
  return s;
}

async function rok(db, r) {
  const q = await col(db).where('miesiac', '>=', `${r}-01`).where('miesiac', '<=', `${r}-12`).get();
  const wg = {};
  for (const x of q.docs) { const p = x.data(); (wg[p.miesiac] = wg[p.miesiac] || []).push(p); }
  const dzial = {}; (await db.collection('finanse_dzial').get()).docs.filter(x => x.id.startsWith(r + '-')).forEach(x => { dzial[x.id] = x.data().dzialNajmu; });
  const miesiace = [...new Set([...Object.keys(wg), ...Object.keys(dzial)])].sort().map(m => ({ miesiac: m, ...podsumuj(wg[m] || []), dzialNajmu: dzial[m] || null }));
  return { miesiace, razem: podsumuj(q.docs.map(x => x.data())) };
}

// krótka informacja do briefu Dominiki / Ady
async function doBriefu(db) {
  const dzis = czas.dzien(), m = miesiacZ(dzis);
  const lista = await pozycje(db, m);
  const wydatki = lista.filter(p => p.typ === 'wydatek' && p.status === 'do_zaplaty');
  const s = podsumuj(lista);
  return {
    do_zaplaty_dzis: wydatki.filter(p => p.termin === dzis).map(p => `${p.nazwa} ${p.kwota} zł`),
    zalegle_platnosci: wydatki.filter(p => p.termin && p.termin < dzis).map(p => `${p.nazwa} ${p.kwota} zł (termin ${p.termin})`),
    w_ciagu_7_dni: wydatki.filter(p => p.termin > dzis && p.termin <= czas.dodajDni(dzis, 7)).map(p => `${p.nazwa} ${p.kwota} zł (${p.termin})`),
    przelewy_czekajace_na_potwierdzenie: lista.filter(p => p.status === 'wyslany').length,
    wplywy_z_wyciagu_do_przejrzenia: lista.filter(p => p.status === 'do_przejrzenia').length,
    przelewy_bez_potwierdzenia_na_wyciagu: lista.filter(p => p.status === 'wyslany' && (p.alarm_wyciag || p.alarm_saldeo)).map(p => `${p.nazwa} ${p.kwota} zł`),
    do_dyspozycji_w_miesiacu: s.doDyspozycji,
  };
}

module.exports = { PODAJE_ZYSK, FINANSE, czyFinanse, czyPodajeZysk, KATEGORIE_WYDATKOW, KATEGORIE_WPLYWOW, pozycje, podsumuj, rok, doBriefu, kwota, miesiacZ, col };
