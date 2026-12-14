// Trello - dwie listy między Dominiką i Adą. Klucz i token leżą tylko w Firestore (ustawienia/trello).
const czas = require('./czas');

const API = 'https://api.trello.com/1';
const LISTY = { dlaAdy: 'Od Dominiki dla Ady', dlaDominiki: 'Od Ady dla Dominiki' };
const ODBIORCA = { dlaAdy: 'info@kramm.pl', dlaDominiki: 'dominika@kramm.pl' };
const ref = db => db.collection('ustawienia').doc('trello');

async function t(kon, metoda, sciezka, params = {}) {
  const q = new URLSearchParams({ ...params, key: kon.klucz, token: kon.token });
  const r = await fetch(`${API}${sciezka}?${q}`, { method: metoda });
  const txt = await r.text();
  if (!r.ok) throw new Error(`Trello: ${r.status === 401 ? 'zły klucz lub token' : txt.slice(0, 120)}`);
  return txt ? JSON.parse(txt) : {};
}

async function polacz(db, { klucz, token, tablica }) {
  const kon = { klucz: String(klucz || '').trim(), token: String(token || '').trim() };
  if (!kon.klucz || !kon.token) throw new Error('Wpisz klucz i token Trello');
  const tablice = (await t(kon, 'GET', '/members/me/boards', { fields: 'name,closed', filter: 'open' })).map(b => ({ id: b.id, nazwa: b.name }));
  if (!tablice.length) throw new Error('Na tym koncie Trello nie ma żadnej tablicy');
  const wyb = tablice.find(b => b.id === tablica) || tablice.find(b => /kramm|biuro|ada|dominik/i.test(b.nazwa)) || tablice[0];
  await ref(db).set({ ...kon, tablice, tablica: wyb.id, polaczono: Date.now() });
  await przygotujListy(db);
  return stan(db);
}

// znajdź albo utwórz dwie listy na wybranej tablicy
async function przygotujListy(db) {
  const kon = (await ref(db).get()).data();
  const listy = await t(kon, 'GET', `/boards/${kon.tablica}/lists`, { fields: 'name', filter: 'open' });
  const id = {};
  for (const [k, nazwa] of Object.entries(LISTY)) {
    const l = listy.find(x => x.name.trim().toLowerCase() === nazwa.toLowerCase());
    id[k] = l ? l.id : (await t(kon, 'POST', '/lists', { name: nazwa, idBoard: kon.tablica, pos: 'bottom' })).id;
  }
  await ref(db).update({ listy: id });
  return id;
}

async function stan(db) {
  const d = (await ref(db).get()).data();
  if (!d) return { polaczone: false };
  return { polaczone: true, tablice: d.tablice || [], tablica: d.tablica, ostatnia: d.ostatnia || null, blad: d.blad || null };
}

async function karty(db) {
  const kon = (await ref(db).get()).data();
  if (!kon || !kon.listy) return null;
  const wynik = {};
  for (const [k, idL] of Object.entries(kon.listy)) {
    wynik[k] = (await t(kon, 'GET', `/lists/${idL}/cards`, { fields: 'name,desc,due,dueComplete,labels,url,dateLastActivity' }))
      .map(c => ({ id: c.id, nazwa: c.name, opis: (c.desc || '').slice(0, 300), termin: c.due ? czas.dzien(new Date(c.due)) : null, zrobione: !!c.dueComplete, pilne: (c.labels || []).some(l => /pilne|pilny|urgent/i.test(l.name || '') || l.color === 'red'), url: c.url }));
  }
  return wynik;
}

async function dodaj(db, { dla, nazwa, termin, pilne }) {
  const kon = (await ref(db).get()).data();
  if (!kon || !kon.listy) throw new Error('Trello nie jest połączone');
  const p = { idList: kon.listy[dla], name: String(nazwa).slice(0, 300), pos: 'top' };
  if (/^\d{4}-\d{2}-\d{2}$/.test(termin || '')) p.due = `${termin}T15:00:00.000Z`;
  const c = await t(kon, 'POST', '/cards', p);
  if (pilne) { try { await t(kon, 'POST', `/cards/${c.id}/labels`, { color: 'red', name: 'Pilne' }); } catch (e) {} }
  return c.id;
}

async function zrobione(db, id) {
  const kon = (await ref(db).get()).data();
  await t(kon, 'PUT', `/cards/${encodeURIComponent(id)}`, { dueComplete: 'true', closed: 'true' });
}

// co 15 min: nowe karty -> powiadomienie odbiorczyni; karta zniknęła/odhaczona -> powiadomienie nadawczyni
async function synchronizuj(db, wyslij) {
  const kon = (await ref(db).get()).data();
  if (!kon || !kon.listy) return;
  try {
    const k = await karty(db);
    const st = ((await db.collection('ustawienia').doc('trello_stan').get()).data() || {});
    const pierwszy = !st.znane;
    const znane = st.znane || {};
    const nowe = {};
    for (const [lista, cards] of Object.entries(k)) {
      const odbiorca = ODBIORCA[lista], nadawca = lista === 'dlaAdy' ? ODBIORCA.dlaDominiki : ODBIORCA.dlaAdy;
      for (const c of cards.filter(c => !c.zrobione)) {
        nowe[c.id] = { lista, nazwa: c.nazwa };
        if (!pierwszy && !znane[c.id]) await wyslij(odbiorca, { tytul: `${c.pilne ? 'PILNE - ' : ''}Nowe w Trello: ${LISTY[lista]}`, tresc: c.nazwa + (c.termin ? ` (termin ${c.termin})` : ''), url: './?finanse=1', tag: 'trello-' + c.id });
      }
      for (const [id, z] of Object.entries(znane)) if (z.lista === lista && !nowe[id] && !pierwszy)
        await wyslij(nadawca, { tytul: 'Trello: zrobione ✓', tresc: z.nazwa, url: './?finanse=1', tag: 'trello-ok-' + id });
    }
    await db.collection('ustawienia').doc('trello_stan').set({ znane: nowe, czas: Date.now() });
    await ref(db).update({ ostatnia: Date.now(), blad: null });
  } catch (e) { await ref(db).update({ ostatnia: Date.now(), blad: e.message.slice(0, 200) }).catch(() => {}); throw e; }
}

// do briefu: co zaległe i pilne dla danej osoby
async function doBriefu(db, email) {
  const k = await karty(db).catch(() => null); if (!k) return null;
  const dzis = czas.dzien();
  const opis = c => `${c.nazwa}${c.termin ? ` (termin ${c.termin})` : ''}`;
  const moja = email === ODBIORCA.dlaAdy ? 'dlaAdy' : 'dlaDominiki', zlecone = moja === 'dlaAdy' ? 'dlaDominiki' : 'dlaAdy';
  const otwarte = l => (k[l] || []).filter(c => !c.zrobione);
  return {
    do_zrobienia_dla_mnie_zalegle: otwarte(moja).filter(c => c.termin && c.termin < dzis).map(opis),
    do_zrobienia_dla_mnie_pilne_lub_dzis: otwarte(moja).filter(c => c.pilne || c.termin === dzis).map(opis),
    do_zrobienia_dla_mnie_wszystkie: otwarte(moja).length,
    zlecone_przeze_mnie_zalegle: otwarte(zlecone).filter(c => c.termin && c.termin < dzis).map(opis),
  };
}

module.exports = { LISTY, polacz, przygotujListy, stan, karty, dodaj, zrobione, synchronizuj, doBriefu };
