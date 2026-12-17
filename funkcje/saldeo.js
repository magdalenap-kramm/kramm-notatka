// Połączenie z SaldeoSMART (tylko odczyt): wyciągi bankowe -> potwierdzanie przelewów i wpływy w Finansach.
// Login i token Saldeo leżą wyłącznie w Firestore (ustawienia/saldeo), bez dostępu z telefonów.
const crypto = require('crypto');
const czas = require('./czas');

const SERWER = 'https://saldeo.brainshare.pl';
const ref = db => db.collection('ustawienia').doc('saldeo');

// kodowanie jak java.net.URLEncoder (spacja -> +), tego wymaga podpis Saldeo
const urlJava = s => encodeURIComponent(s).replace(/[!'()~]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()).replace(/%20/g, '+');
function podpis(params, token) {
  const ciag = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('');
  return crypto.createHash('md5').update(urlJava(ciag) + token, 'utf8').digest('hex');
}

const bloki = (xml, tag) => { const out = []; const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'); let m; while ((m = re.exec(xml))) out.push(m[1]); return out; };
const pole = (xml, tag) => { const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml || ''); return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : ''; };

async function zapytanie(kon, sciezka, extra = {}) {
  const params = { username: kon.username, req_id: String(Date.now()), ...extra };
  params.req_sig = podpis(params, kon.token);
  const url = `${SERWER}/${sciezka}?${Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;
  const r = await fetch(url, { headers: { Accept: 'application/xml' } });
  const xml = await r.text();
  const status = pole(xml, 'STATUS');
  if (!r.ok || (status && status !== 'OK')) {
    const blad = pole(xml, 'ERROR_MESSAGE') || pole(xml, 'MESSAGE') || status || `HTTP ${r.status}`;
    const e = new Error(`Saldeo: ${blad}`); e.xml = xml.slice(0, 500); throw e;
  }
  return xml;
}

async function firmy(kon) {
  const xml = await zapytanie(kon, 'api/xml/1.0/company/list');
  return bloki(xml, 'COMPANY').map(c => ({ id: pole(c, 'COMPANY_PROGRAM_ID') || pole(c, 'PROGRAM_ID') || pole(c, 'COMPANY_ID'), nazwa: pole(c, 'SHORT_NAME') || pole(c, 'FULL_NAME') || pole(c, 'NAME'), nip: pole(c, 'VAT_NUMBER') })).filter(f => f.id);
}

async function polacz(db, { username, token }) {
  const kon = { username: String(username || '').trim(), token: String(token || '').trim() };
  if (!kon.username || !kon.token) throw new Error('Wpisz login i token Saldeo');
  const lista = await firmy(kon);
  if (!lista.length) throw new Error('Saldeo nie zwróciło żadnej firmy dla tego konta');
  const firma = (lista.find(f => /kramm/i.test(f.nazwa)) || lista[0]).id;
  await ref(db).set({ ...kon, firmy: lista, firma, polaczono: Date.now() });
  return { firmy: lista, firma };
}

async function stan(db) {
  const d = (await ref(db).get()).data();
  if (!d) return { polaczone: false };
  return { polaczone: true, login: d.username, firmy: d.firmy || [], firma: d.firma, ostatnia: d.ostatnia || null, wynik: d.wynik || null, blad: d.blad || null };
}

async function operacje(kon, firma) {
  const xml = await zapytanie(kon, 'api/xml/1.13/bank_statement/list', { company_program_id: firma });
  const kontr = {}; for (const c of bloki(xml, 'CONTRACTOR')) { const id = pole(c, 'CONTRACTOR_ID'); if (id && !kontr[id]) kontr[id] = pole(c, 'SHORT_NAME') || pole(c, 'FULL_NAME'); }
  const ops = [];
  for (const st of bloki(xml, 'BANK_STATEMENT')) for (const o of bloki(st, 'BANK_OPERATION')) {
    const kwota = Math.abs(Number(String(pole(o, 'VALUE')).replace(',', '.')) || 0);
    const data = pole(o, 'OPERATION_DATE') || pole(o, 'ACCOUNTING_DATE');
    const opis = pole(o, 'OPERATION_DESCRIPTION');
    const kId = pole(pole(o, 'SALDEOSMART_MATCHING'), 'CONTRACTOR_ID');
    const kier = pole(o, 'DEBIT_CREDIT') === 'CREDIT' ? 'wplyw' : 'wydatek';
    const klucz = crypto.createHash('md5').update([data, kwota, kier, opis, pole(o, 'BANK_OPERATION_ACCOUNT_NUMBER')].join('|')).digest('hex').slice(0, 16);
    if (kwota > 0 && data) ops.push({ klucz, data, kwota, kier, opis, kontrahent: kontr[kId] || '', waluta: pole(o, 'CURRENCY_ISO4217') || 'PLN' });
  }
  return ops;
}

// dopasowanie: wydatek „wysłany”/„do zapłaty” z tą samą kwotą, w oknie od 10 dni przed terminem -> potwierdzony; wpływy z wyciągu -> „wpłynęło”
async function synchronizuj(db, col, powiadom, wczytaj) {
  const kon = (await ref(db).get()).data();
  if (!kon || !kon.token) return { pominieto: 'brak połączenia' };
  try {
    const ops = await operacje(kon, kon.firma);
    const w = await require('./bank').dopasuj(db, col, ops, { zrodlo: 'Saldeo', wczytaj });
    const wynik = { operacji: w.operacji, potwierdzone: w.potwierdzone, wplywy: w.wplywy + w.doPrzejrzenia };
    await ref(db).update({ ostatnia: Date.now(), wynik, blad: null });
    if (powiadom && (w.potwierdzone || w.doPrzejrzenia)) await powiadom('Wyciąg z Saldeo', `Potwierdzone przelewy: ${w.potwierdzone}, wpływy do przejrzenia: ${w.doPrzejrzenia}`);
    return wynik;
  } catch (e) {
    await ref(db).update({ ostatnia: Date.now(), blad: e.message.slice(0, 300) }).catch(() => {});
    throw e;
  }
}

// dni robocze między dwiema datami (bez weekendów)
function dniRobocze(od, doD) { let n = 0, d = od; while (d < doD) { d = czas.dodajDni(d, 1); const w = new Date(d + 'T12:00:00Z').getUTCDay(); if (w && w !== 6) n++; } return n; }

// przelew oznaczony jako wysłany, a po 2 dniach roboczych nie ma go na wyciągu -> jedno powiadomienie
async function alarmNiepotwierdzone(db, col, powiadom) {
  if (!(await ref(db).get()).exists) return;
  const dzis = czas.dzien();
  const q = await col(db).where('status', '==', 'wyslany').get();
  for (const x of q.docs) {
    const p = x.data(); const kiedy = p.zmiana_wyslany && p.zmiana_wyslany.kiedy;
    if (!kiedy || p.alarm_saldeo) continue;
    if (dniRobocze(czas.dzien(new Date(kiedy)), dzis) >= 2) {
      await x.ref.update({ alarm_saldeo: Date.now() });
      if (powiadom) await powiadom('Przelew nie widać na wyciągu', `${p.nazwa}: ${p.kwota} zł - oznaczony jako wysłany, ale po 2 dniach roboczych nie ma go w Saldeo. Sprawdź w banku.`);
    }
  }
}

module.exports = { alarmNiepotwierdzonych: alarmNiepotwierdzone, dniRobocze, polacz, stan, synchronizuj, podpis, urlJava };
