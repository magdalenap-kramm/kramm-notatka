// Doradczyni finansowa KRAMM: proste, ostrożne zasady zarządzania gotówką.
// Liczy na danych z Finansów (wyciąg mBank, koszty stałe, płatności, wpływy). Nie robi przelewów.
const czas = require('./czas');
const claude = require('./claude');

const DOMYSLNE = { minimumMiesiecy: 1, poduszkaMiesiecy: 3, odkladajProcent: 10, podatkiProcent: 0, poduszkaOdlozone: 0 };
const ref = db => db.collection('ustawienia').doc('finanse_zasady');
const r2 = x => Math.round((+x || 0) * 100) / 100;
const mMinus = (m, n) => { const d = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7) - 1 - n, 1)); return d.toISOString().slice(0, 7); };

async function zasady(db) { return { ...DOMYSLNE, ...(((await ref(db).get()).data()) || {}) }; }
async function zapiszZasady(db, z) {
  const czyste = {};
  for (const k of Object.keys(DOMYSLNE)) if (z[k] !== undefined && z[k] !== '') { const v = parseFloat(String(z[k]).replace(/\s/g, '').replace(',', '.')); if (!isNaN(v) && v >= 0) czyste[k] = v; }
  if (czyste.minimumMiesiecy > 12) czyste.minimumMiesiecy = 12;
  if (czyste.poduszkaMiesiecy > 24) czyste.poduszkaMiesiecy = 24;
  if (czyste.odkladajProcent > 100) czyste.odkladajProcent = 100;
  if (czyste.podatkiProcent > 100) czyste.podatkiProcent = 100;
  await ref(db).set({ ...czyste, zmiana: Date.now() }, { merge: true });
  return zasady(db);
}

async function oblicz(db, finanse) {
  const z = await zasady(db);
  const dzis = czas.dzien(), m = dzis.slice(0, 7), za30 = czas.dodajDni(dzis, 30);
  const wyc = (await db.collection('ustawienia').doc('wyciag').get()).data() || {};
  // koszty miesięczne: większa z dwóch - suma kosztów stałych albo średnie wydatki z 3 pełnych miesięcy
  const stale = (await db.collection('finanse_stale').get()).docs.map(x => x.data()).filter(s => s.aktywny !== false);
  const sumaStalych = r2(stale.reduce((a, s) => a + (finanse.kwota(s.kwota) || 0), 0));
  const hist = [];
  for (let i = 1; i <= 3; i++) { const mm = mMinus(m, i); const l = (await finanse.col(db).where('miesiac', '==', mm).get()).docs.map(x => x.data()); if (l.length) hist.push({ m: mm, ...finanse.podsumuj(l) }); }
  const srWydatki = hist.length ? r2(hist.reduce((a, h) => a + h.wydatki, 0) / hist.length) : 0;
  const srPrzychod = hist.length ? r2(hist.reduce((a, h) => a + h.wplywy, 0) / hist.length) : 0;
  const kosztyMies = Math.max(sumaStalych, srWydatki);
  // zobowiązania i wpływy na 30 dni (bieżący i następny miesiąc)
  const poz = [];
  for (const mm of [m, mMinus(m, -1)]) (await finanse.pozycje(db, mm)).forEach(p => poz.push(p));
  const doZaplaty30 = r2(poz.filter(p => p.typ === 'wydatek' && p.status === 'do_zaplaty' && (p.termin || '') <= za30).reduce((a, p) => a + (finanse.kwota(p.kwota) || 0), 0));
  const wyslaneNiepotw = r2(poz.filter(p => p.typ === 'wydatek' && p.status === 'wyslany' && (!wyc.saldo || ((p.zmiana_wyslany && czas.dzien(new Date(p.zmiana_wyslany.kiedy))) || '') > wyc.saldo.data)).reduce((a, p) => a + (finanse.kwota(p.kwota) || 0), 0));
  const oczekiwane30 = r2(poz.filter(p => p.typ === 'wplyw' && p.status === 'oczekiwane' && (p.termin || '') <= za30).reduce((a, p) => a + (finanse.kwota(p.kwota) || 0), 0));
  const przychodMies = finanse.podsumuj(poz.filter(p => p.miesiac === m)).wplywy;
  // słabe miesiące z historii działu najmu (np. zimą krótki najem)
  const slabe = (await db.collection('finanse_dzial').get()).docs.filter(x => (x.data().dzialNajmu || {}).zysk < 0).map(x => x.id).sort();

  const minimum = r2(z.minimumMiesiecy * kosztyMies);
  const celPoduszki = r2(z.poduszkaMiesiecy * kosztyMies);
  const poduszka = r2(z.poduszkaOdlozone);
  const brakPoduszki = Math.max(0, r2(celPoduszki - poduszka));
  const rezerwaPodatki = r2(przychodMies * z.podatkiProcent / 100);
  const naPoduszkeMies = brakPoduszki > 0 ? Math.min(brakPoduszki, r2(Math.max(srPrzychod, przychodMies) * z.odkladajProcent / 100)) : 0;
  const saldo = wyc.saldo ? r2(wyc.saldo.kwota) : null;
  const poZobowiazaniach = saldo === null ? null : r2(saldo - wyslaneNiepotw - doZaplaty30 - rezerwaPodatki);
  const wolne = poZobowiazaniach === null ? null : r2(poZobowiazaniach - minimum);
  const bezpiecznaWyplata = wolne === null ? null : Math.max(0, r2(wolne - naPoduszkeMies));

  let status = 'brak_danych'; const rady = [];
  if (saldo === null) rady.push('Wgraj wyciąg z mBanku - bez stanu konta nie policzę, ile można bezpiecznie wypłacić.');
  else {
    if (poZobowiazaniach < 0) { status = 'czerwony'; rady.push(`Na koncie brakuje ${Math.abs(poZobowiazaniach).toLocaleString('pl-PL')} zł do pokrycia płatności z najbliższych 30 dni. Wstrzymaj wypłaty i wydatki, które mogą poczekać; sprawdź, które wpływy da się przyspieszyć.`); }
    else if (wolne < 0) { status = 'czerwony'; rady.push(`Po opłaceniu zobowiązań zostaje mniej niż minimum bezpieczeństwa (${minimum.toLocaleString('pl-PL')} zł = ${z.minimumMiesiecy} mies. kosztów). Dziś bez wypłat.`); }
    else if (brakPoduszki > 0) { status = 'zolty'; rady.push(`Możesz bezpiecznie wypłacić do ${bezpiecznaWyplata.toLocaleString('pl-PL')} zł. Najpierw przelej ${naPoduszkeMies.toLocaleString('pl-PL')} zł na konto oszczędnościowe (poduszka: ${poduszka.toLocaleString('pl-PL')} z ${celPoduszki.toLocaleString('pl-PL')} zł).`); }
    else { status = 'zielony'; rady.push(`Poduszka pełna. Możesz bezpiecznie wypłacić do ${bezpiecznaWyplata.toLocaleString('pl-PL')} zł.`); }
    if (wyc.saldo && czas.dodajDni(wyc.saldo.data, 7) < dzis) rady.push(`Stan konta jest z ${wyc.saldo.data} - wgraj świeży wyciąg, żeby liczby były aktualne.`);
  }
  const nast = [mMinus(m, -1), mMinus(m, -2)].map(x => x.slice(5));
  const slabeNadchodzace = [...new Set(slabe.map(x => x.slice(5)))].filter(x => nast.includes(x));
  if (slabeNadchodzace.length) rady.push('W poprzednich latach te miesiące dział najmu miał na minusie - zostaw większy zapas przed nimi.');
  if (!z.podatkiProcent) rady.push('Ustal z księgową, jaki procent przychodu odkładać na VAT i podatek dochodowy, i wpisz go w zasadach.');
  if (oczekiwane30 > 0) rady.push(`Oczekiwane wpływy w 30 dni: ${oczekiwane30.toLocaleString('pl-PL')} zł - nie liczę ich do wypłat, dopóki nie wpłyną.`);

  return { status, zasady: z, saldo, saldoData: wyc.saldo ? wyc.saldo.data : null, kosztyMies, sumaStalych, srWydatki, srPrzychod, doZaplaty30, wyslaneNiepotw, oczekiwane30, rezerwaPodatki, minimum, celPoduszki, poduszka, brakPoduszki, naPoduszkeMies, poZobowiazaniach, wolne, bezpiecznaWyplata, slabeMiesiace: slabe, rady };
}

const SYSTEM = `Jesteś ostrożną doradczynią finansową małej firmy KRAMM Nieruchomości (biuro nieruchomości, Poznań, zespół kobiet). Rozmawiasz z właścicielką Dominiką albo z Adą z administracji.
Zasady, których się trzymasz:
1. Płynność przede wszystkim: na koncie zawsze zostaje minimum bezpieczeństwa (podane w danych), a płatności z najbliższych 30 dni muszą być pokryte.
2. Poduszka finansowa na gorsze miesiące (cel w danych) budowana stopniowo z każdego przychodu, trzymana na osobnym koncie.
3. Wypłata dla właścicielki tylko z kwoty "bezpieczna wypłata". Oczekiwanych wpływów nie liczysz, dopóki nie wpłyną.
4. Duży wydatek jednorazowy: tylko jeśli po nim nadal jest minimum i płatności 30 dni; inaczej proponujesz rozłożenie, przesunięcie albo raty.
5. Podatki i ZUS: nie zgadujesz stawek - odsyłasz do księgowej.
Odpowiadasz po polsku, krótko (3-6 zdań), konkretnie, z liczbami z danych, w formie żeńskiej i zwracając się per "Ty". Bez wykrzykników i superlatywów. Jeśli danych brakuje, mówisz czego brakuje. Przy decyzjach prawnych, podatkowych albo kredytowych dodajesz jedno zdanie, żeby potwierdzić z księgową. Nie wymyślasz liczb.`;

async function pytanie(db, finanse, klucz, tresc) {
  const d = await oblicz(db, finanse);
  const odp = await claude.zapytaj({ klucz, model: claude.MODEL_TEKSTY, maxTokenow: 700, system: SYSTEM,
    wiadomosci: [{ role: 'user', content: `Dane firmy (zł, dziś ${czas.dzien()}):\n${JSON.stringify(d)}\n\nPytanie: ${String(tresc).slice(0, 1500)}` }] });
  return { odpowiedz: claude.tekst(odp) || 'Nie udało się przygotować odpowiedzi.', dane: d };
}

module.exports = { DOMYSLNE, zasady, zapiszZasady, oblicz, pytanie };
