// Operacje z wyciągu (mBank CSV / MT940, albo Saldeo) -> Finanse.
// Wydatek z wyciągu potwierdza przelew o tej samej kwocie. Wpływ potwierdza oczekiwany wpływ,
// a nieznany wpływ trafia do „Do przejrzenia” - nie liczy się do przychodu, dopóki Ada go nie zatwierdzi
// (na konto wpływają też pieniądze, które nie są przychodem KRAMM, np. czynsze dla właścicieli).
const crypto = require('crypto');
const czas = require('./czas');

const ref = db => db.collection('ustawienia').doc('wyciag');
const kluczOp = o => crypto.createHash('md5').update([o.data, o.kwota, o.kier, o.opis, o.konto || ''].join('|')).digest('hex').slice(0, 16);

const kwotaZ = s => { const t = String(s || '').replace(/[\s\u00a0]|PLN|zł/gi, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.'); const n = parseFloat(t); return isNaN(n) ? null : n; };
function dataZ(s) {
  s = String(s || '').trim(); let m;
  if ((m = /^(\d{4})[-.\/](\d{2})[-.\/](\d{2})/.exec(s))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = /^(\d{2})[-.\/](\d{2})[-.\/](\d{4})/.exec(s))) return `${m[3]}-${m[2]}-${m[1]}`;
  return null;
}

// CSV z mBanku (i większości banków): szukamy wiersza nagłówka z „Data” i „Kwota”
function parsujCSV(tekst) {
  const linie = tekst.split(/\r?\n/);
  const sep = (linie.find(l => /;/.test(l)) ? ';' : ',');
  const dziel = l => { const out = []; let cur = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === sep && !q) { out.push(cur); cur = ''; } else cur += ch; } out.push(cur); return out.map(x => x.trim().replace(/^#/, '')); };
  const iNag = linie.findIndex(l => /data/i.test(l) && /kwota/i.test(l));
  if (iNag < 0) return [];
  let saldo = null;
  const stopka = linie.find(l => /saldo ko[nń]cowe/i.test(l));
  if (stopka) { const k = dziel(stopka).map(kwotaZ).filter(x => x !== null); if (k.length) saldo = { kwota: k[k.length - 1] }; }
  const nag = dziel(linie[iNag]).map(x => x.toLowerCase());
  const kol = (...re) => nag.findIndex(n => re.some(r => r.test(n)));
  const cSal = kol(/saldo/);
  const cData = kol(/data operacji/, /data ksi/, /^data/), cKw = kol(/^kwota/), cOpis = kol(/opis/, /tytu/), cTyt = kol(/tytu/), cKon = kol(/nadawca|odbiorca|kontrahent/), cNr = kol(/numer konta|rachunek/);
  const ops = [];
  for (const l of linie.slice(iNag + 1)) {
    const w = dziel(l); if (w.length < 2) continue;
    const data = dataZ(w[cData]), k = kwotaZ(w[cKw]);
    if (!data || k === null || k === 0) continue;
    const opis = [w[cOpis], cTyt >= 0 && cTyt !== cOpis ? w[cTyt] : ''].filter(Boolean).join(' - ').replace(/\s+/g, ' ').trim();
    ops.push({ data, kwota: Math.abs(k), kier: k < 0 ? 'wydatek' : 'wplyw', opis: opis.slice(0, 300), kontrahent: (cKon >= 0 ? w[cKon] : '').replace(/\s+/g, ' ').trim().slice(0, 120), konto: cNr >= 0 ? w[cNr] : '' });
    const sal = cSal >= 0 ? kwotaZ(w[cSal]) : null;
    if (sal !== null && (!saldo || !saldo.data || data > saldo.data) && !stopka) saldo = { kwota: sal, data };
  }
  const daty = ops.map(o => o.data).sort();
  if (saldo && !saldo.data) saldo.data = daty[daty.length - 1];
  ops.saldo = saldo;
  return ops;
}

// MT940 (eksport z mBank CompanyNet / mBiznes)
function parsujMT940(tekst) {
  const ops = []; const bloki = tekst.split(/\r?\n(?=:61:)/);
  for (const b of bloki.slice(1)) {
    const m = /^:61:(\d{2})(\d{2})(\d{2})(?:\d{4})?(R?[CD])[A-Z]?([\d,]+)/.exec(b); if (!m) continue;
    const opisM = /:86:([\s\S]*?)(?=\r?\n:\d{2}[A-Z]?:|$)/.exec(b);
    const opis = (opisM ? opisM[1] : '').replace(/\r?\n/g, '').replace(/~\d{2}|\?\d{2}/g, ' ').replace(/\s+/g, ' ').trim();
    ops.push({ data: `20${m[1]}-${m[2]}-${m[3]}`, kwota: kwotaZ(m[5]), kier: /D/.test(m[4]) && !/^R/.test(m[4]) ? 'wydatek' : 'wplyw', opis: opis.slice(0, 300), kontrahent: '' });
  }
  const z = [...tekst.matchAll(/:62F:([CD])(\d{2})(\d{2})(\d{2})[A-Z]{3}([\d,]+)/g)].pop();
  if (z) ops.saldo = { kwota: (z[1] === 'D' ? -1 : 1) * kwotaZ(z[5]), data: `20${z[2]}-${z[3]}-${z[4]}` };
  return ops;
}

function parsuj(tekst) {
  const surowe = /:61:\d{6}/.test(tekst) ? parsujMT940(tekst) : parsujCSV(tekst);
  const ops = surowe.map(o => ({ ...o, klucz: kluczOp(o) }));
  ops.saldo = surowe.saldo || null;
  return ops;
}

async function dopasuj(db, col, ops, { zrodlo, wczytaj }) {
  const uRef = db.collection('ustawienia').doc('wyciag_uzyte');
  const uzyte = new Set(((await uRef.get()).data() || {}).klucze || []);
  const odDaty = czas.dodajDni(czas.dzien(), -120);
  const nowe = ops.filter(o => !uzyte.has(o.klucz) && o.data >= odDaty).sort((a, b) => a.data.localeCompare(b.data));
  const miesiace = [...new Set(nowe.flatMap(o => [o.data.slice(0, 7), czas.dodajDni(o.data.slice(0, 7) + '-01', -1).slice(0, 7)]))];
  if (wczytaj) for (const m of miesiace) await wczytaj(m);
  const pozycje = [];
  for (const m of miesiace) (await col(db).where('miesiac', '==', m).get()).docs.forEach(x => pozycje.push({ ref: x.ref, ...x.data() }));
  let potwierdzone = 0, wplywy = 0, doPrzejrzenia = 0; const info = [];
  const kto = { kto: `Wyciąg (${zrodlo})`, kiedy: Date.now() };
  for (const o of nowe) {
    if (o.kier === 'wydatek') {
      const p = pozycje.find(p => p.typ === 'wydatek' && ['wyslany', 'do_zaplaty'].includes(p.status) && Math.abs((+p.kwota || 0) - o.kwota) < 0.01 && (!p.termin || o.data >= czas.dodajDni(p.termin, -15)));
      if (p) { await p.ref.update({ status: 'potwierdzony', zmiana_potwierdzony: kto, wyciag: o }); p.status = 'potwierdzony'; potwierdzone++; info.push(`✓ ${p.nazwa} ${o.kwota} zł`); }
      uzyte.add(o.klucz);
    } else {
      const p = pozycje.find(p => p.typ === 'wplyw' && p.status === 'oczekiwane' && Math.abs((+p.kwota || 0) - o.kwota) < 0.01);
      if (p) { await p.ref.update({ status: 'wplynelo', zmiana_wplynelo: kto, wyciag: o }); p.status = 'wplynelo'; wplywy++; }
      else { await col(db).doc(`wyciag-${o.klucz}`).set({ miesiac: o.data.slice(0, 7), typ: 'wplyw', kategoria: 'Inne', nazwa: [o.kontrahent, o.opis].filter(Boolean).join(' - ').slice(0, 200) || 'Wpływ z wyciągu', kwota: o.kwota, termin: o.data, status: 'do_przejrzenia', zrodlo, czas: Date.now(), wyciag: o }); doPrzejrzenia++; }
      uzyte.add(o.klucz);
    }
  }
  await uRef.set({ klucze: [...uzyte].slice(-5000) });
  const najnowsza = ops.reduce((m, o) => (o.data > m ? o.data : m), '');
  const st = (await ref(db).get()).data() || {};
  const wynik = { operacji: ops.length, nowych: nowe.length, potwierdzone, wplywy, doPrzejrzenia, od: ops.reduce((m, o) => (!m || o.data < m ? o.data : m), ''), do: najnowsza };
  const zapis = { ostatnia: Date.now(), wynik, zrodlo, najnowszaData: najnowsza > (st.najnowszaData || '') ? najnowsza : (st.najnowszaData || najnowsza) };
  if (ops.saldo && ops.saldo.data && (!st.saldo || ops.saldo.data >= (st.saldo.data || ''))) zapis.saldo = ops.saldo;
  await ref(db).set(zapis, { merge: true });
  return { ...wynik, info };
}

// dni robocze między dwiema datami (bez weekendów)
function dniRobocze(od, doD) { let n = 0, d = od; while (d < doD) { d = czas.dodajDni(d, 1); const w = new Date(d + 'T12:00:00Z').getUTCDay(); if (w && w !== 6) n++; } return n; }

// przelew „wysłany”, a wyciąg sięga już 2 dni robocze dalej i go nie ma -> jedno powiadomienie
async function alarm(db, col, powiadom) {
  const st = (await ref(db).get()).data(); if (!st || !st.najnowszaData) return 0;
  let n = 0;
  for (const x of (await col(db).where('status', '==', 'wyslany').get()).docs) {
    const p = x.data(); const kiedy = p.zmiana_wyslany && p.zmiana_wyslany.kiedy;
    if (!kiedy || p.alarm_wyciag) continue;
    if (dniRobocze(czas.dzien(new Date(kiedy)), st.najnowszaData) >= 2) {
      await x.ref.update({ alarm_wyciag: Date.now() }); n++;
      if (powiadom) await powiadom('Przelewu nie ma na wyciągu', `${p.nazwa}: ${p.kwota} zł - oznaczony jako wysłany, ale nie ma go na wyciągu z mBanku. Sprawdź w banku.`);
    }
  }
  return n;
}

module.exports = { parsuj, parsujCSV, parsujMT940, dopasuj, alarm, dniRobocze, stan: async db => (await ref(db).get()).data() || null };
