// Asystentka KRAMM - zaplecze (Firebase Cloud Functions, region Warszawa).
const { onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret } = require('firebase-functions/params');
const logger = require('firebase-functions/logger');
const admin = require('firebase-admin');
const crypto = require('crypto');
const webpush = require('web-push');

const czas = require('./czas');
const g = require('./google');
const brief = require('./brief');
const komendy = require('./komendy');
const tabela = require('./tabela');
const pytania = require('./pytania');
const dyzury = require('./dyzury');
const finanse = require('./finanse');
const saldeo = require('./saldeo');
const trello = require('./trello');
const najmy = require('./najmy');
const bank = require('./bank');
const doradca = require('./doradca');
const dziewczyny = require('./dziewczyny');
const wlasciciele = require('./wlasciciele');
const czujka = require('./czujka');

admin.initializeApp();
const db = admin.firestore();

const GOOGLE_CLIENT_SECRET = defineSecret('GOOGLE_CLIENT_SECRET');
const ANTHROPIC_API_KEY = defineSecret('ANTHROPIC_API_KEY');
const VAPID_PUBLIC = defineSecret('VAPID_PUBLIC');
const VAPID_PRIVATE = defineSecret('VAPID_PRIVATE');
const SEKRETY = [GOOGLE_CLIENT_SECRET, ANTHROPIC_API_KEY, VAPID_PUBLIC, VAPID_PRIVATE];
const REGION = 'europe-central2';
const DOMENA = 'kramm.pl';
const DOMYSLNA_GODZINA = '07:30';

const hash = t => crypto.createHash('sha256').update(t).digest('hex');
const agentkaRef = email => db.collection('agentki').doc(email);

// ---------- powiadomienia ----------
let vapidGotowe = false;
function vapid() {
  if (!vapidGotowe) { webpush.setVapidDetails('mailto:magdalena.p@kramm.pl', VAPID_PUBLIC.value().trim(), VAPID_PRIVATE.value().trim()); vapidGotowe = true; }
}
// powiadomienia tylko na ikonkę Asystentki (stare zapisy z adresu github.io trafiały na ikonkę Notatki)
const ZRODLO_ASYSTENTKI = 'https://asystentka-kramm.web.app';
const dobraSub = x => x && x.zrodlo === ZRODLO_ASYSTENTKI;
async function wyslijPush(email, tresc) {
  vapid();
  const ref = agentkaRef(email); const a = (await ref.get()).data() || {};
  const subs = (a.push || []).filter(dobraSub); const zostaja = [];
  // licznik na ikonie aplikacji: rośnie z każdym powiadomieniem, zeruje się po otwarciu Asystentki
  const licznik = (a.licznik || 0) + 1;
  if (subs.length) await ref.update({ licznik: admin.firestore.FieldValue.increment(1) }).catch(() => {});
  for (const s of subs) {
    try { await webpush.sendNotification(s, JSON.stringify({ ...tresc, licznik }), { TTL: 6 * 3600, urgency: 'high' }); zostaja.push(s); }
    catch (e) { if (![404, 410].includes(e.statusCode)) { zostaja.push(s); logger.warn('push', email, e.statusCode, e.body); } }
  }
  if (zostaja.length !== (a.push || []).length) await ref.update({ push: zostaja });
  return zostaja.length;
}

// ---------- brief ----------
function podsumowanie(b) {
  const l = (n, a, b2, c) => n === 1 ? a : (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20)) ? b2 : c;
  const cz = [];
  const s = (b.dzis || []).length, m = (b.maile || []).length, k = (b.kontakty || []).length;
  if (s) cz.push(`${s} ${l(s, 'pozycja', 'pozycje', 'pozycji')} w kalendarzu`);
  if (m) cz.push(`${m} ${l(m, 'mail', 'maile', 'maili')} do odpowiedzi`);
  if (k) cz.push(`${k} ${l(k, 'osoba', 'osoby', 'osób')} do kontaktu`);
  return (cz.join(', ') || 'Spokojny dzień') + '. Dotknij, żeby odsłuchać.';
}
async function zadaniaDnia(email, dzien) {
  const q = await agentkaRef(email).collection('zadania').where('dzien', '==', dzien).get();
  return q.docs.map(x => ({ id: x.id, ...x.data() })).sort((x, y) => (x.utworzono || 0) - (y.utworzono || 0));
}
// niewykonane zadania z minionych dni przechodzą automatycznie na dziś (zDnia = dzień, na który były pierwotnie)
async function przeniesZalegle(email) {
  const dzis = czas.dzien();
  const col = agentkaRef(email).collection('zadania');
  const q = await col.where('zrobione', '==', false).get();
  const stare = q.docs.filter(x => (x.data().dzien || dzis) < dzis);
  if (!stare.length) return 0;
  // przypomnienia o umowie powtarzają się co tydzień - z jednej umowy zostaje tylko najnowsze
  const umowy = {};
  for (const x of q.docs) { const m = x.id.match(/^umowa-(.+)-(\d{4}-\d{2}-\d{2})$/); if (m) (umowy[m[1]] = umowy[m[1]] || []).push(x); }
  const doUsuniecia = new Set();
  for (const lista of Object.values(umowy)) { lista.sort((a, b) => a.id < b.id ? 1 : -1); lista.slice(1).forEach(x => doUsuniecia.add(x.id)); }
  const batch = db.batch();
  for (const x of stare) {
    if (doUsuniecia.has(x.id)) batch.delete(x.ref);
    else batch.update(x.ref, { dzien: dzis, zDnia: x.data().zDnia || x.data().dzien });
  }
  await batch.commit();
  return stare.length;
}
async function zalegle(email) { await przeniesZalegle(email).catch(e => logger.warn('przenies', e.message)); return []; }
// cały zespół KRAMM: zalogowane w Asystentce + pozostałe z katalogu (wiadomości do nich czekają do pierwszego logowania)
async function zespol() {
  const q = await db.collection('agentki').get();
  const zal = q.docs.filter(x => x.data().refresh || x.data().imie).map(x => ({ email: x.id, imie: x.data().imie || '', nazwa: x.data().nazwa || '', zalogowana: true }));
  const reszta = komendy.KATALOG_KRAMM.filter(([, e]) => !zal.some(x => x.email === e)).map(([n, e]) => ({ email: e, imie: n.split(' ')[0], nazwa: n, zalogowana: false }));
  return [...zal, ...reszta];
}
async function noweWiadomosci(email) {
  const q = await agentkaRef(email).collection('wiadomosci').where('przeczytana', '==', false).get();
  return q.docs.map(x => ({ id: x.id, ...x.data() })).sort((a, b) => a.czas - b.czas);
}
async function wyslijDoAgentki(nadawca, w) {
  const adresatka = agentkaRef(w.do);
  const odImie = nadawca.nazwa || nadawca.imie;
  const teraz = Date.now();
  const doc = adresatka.collection('wiadomosci').doc();
  if (w.zadanie) await adresatka.collection('zadania').add({ dzien: w.dzien, tekst: w.tekst, zrobione: false, utworzono: teraz, od: odImie, odEmail: nadawca.email, wiadomosc: doc.id });
  const tekst = w.zadanie ? `Nowe zadanie na ${czas.mowionaData(w.dzien, false)}: ${w.tekst}` : w.tekst;
  const odbiorca = (await adresatka.get()).data() || {};
  await Promise.all([
    doc.set({ od: nadawca.email, odImie, tekst, czas: teraz, przeczytana: false, ...(w.zadanie ? { zadanie: true } : {}), ...(w.pytanie ? { pytanie: true } : {}) }),
    agentkaRef(nadawca.email).collection('wyslane').doc(doc.id).set({ do: w.do, doImie: odbiorca.nazwa || odbiorca.imie || w.do, tekst, czas: teraz, stan: 'nowa', odpowiedz: null, zadanie: !!w.zadanie, pytanie: !!w.pytanie })
  ]);
  await wyslijPush(w.do, { tytul: w.zadanie ? `Zadanie od ${odImie}` : w.pytanie ? `Pytanie od ${odImie}` : `Wiadomość od ${odImie}`, tresc: w.tekst.slice(0, 140), url: './?wiadomosci=1', tag: 'wiad-' + doc.id }).catch(() => {});
}
// odbiorczyni przeczytała / odpowiedziała OK albo Nie - zmiana widoczna u nadawczyni
async function oznaczWiadomosc(odbiorczyni, id, odpowiedz, uzasadnienie) {
  const uz = String(uzasadnienie || '').trim().slice(0, 500);
  const ref = agentkaRef(odbiorczyni.email).collection('wiadomosci').doc(String(id));
  const w = (await ref.get()).data();
  if (!w) return;
  await ref.update({ przeczytana: true, ...(odpowiedz ? { odpowiedz } : {}), ...(uz ? { uzasadnienie: uz } : {}) });
  if (w.od) {
    await agentkaRef(w.od).collection('wyslane').doc(String(id)).update({ stan: 'przeczytana', czytano: Date.now(), ...(odpowiedz ? { odpowiedz } : {}), ...(uz ? { uzasadnienie: uz } : {}) }).catch(() => {});
    if (odpowiedz) await wyslijPush(w.od, { tytul: `${odbiorczyni.nazwa || odbiorczyni.imie}: ${odpowiedz === 'ok' ? 'OK' : 'Nie'}`,
      tresc: uz ? `Powód: ${uz.slice(0, 120)}` : w.tekst.slice(0, 140), url: './?wiadomosci=1', tag: 'odp-' + id }).catch(() => {});
    if (odpowiedz) {   // OK albo odmowa z powodem - widoczne u nadawczyni w karcie "Od dziewczyn"
      const imie = odbiorczyni.nazwa || odbiorczyni.imie;
      const tekst = odpowiedz === 'ok' ? `OK ✓ do: „${w.tekst.slice(0, 120)}”` : `Odrzuciła: „${w.tekst.slice(0, 120)}”. Powód: ${uz || 'nie podano'}`;
      await agentkaRef(w.od).collection('wiadomosci').add({ od: odbiorczyni.email, odImie: imie, tekst, czas: Date.now(), przeczytana: false, potwierdzenie: odpowiedz }).catch(() => {});
    }
  }
}
async function zrobBrief(email) {
  const ref = agentkaRef(email);
  const a = (await ref.get()).data();
  const dzis = czas.dzien();
  // tabela KRAMM: piątkowe przypomnienie i umowy do przedłużenia -> zadania na dziś
  const tab = await tabela.sprawdz({ api: g.klient(await g.tokenDostepu(a, GOOGLE_CLIENT_SECRET.value().trim())), ref, agentka: a }).catch(e => { if (e.kod) throw e; return { zadania: [] }; });
  // ostatni dzień roboczy miesiąca: zadanie zaznaczenia dyżurów na kolejny miesiąc
  if (a.dyzury !== false && dyzury.czyOstatniRoboczy(dzis)) {
    const nast = dyzury.kolejnyMiesiac(dyzury.miesiacZ(dzis));
    const zRef = ref.collection('zadania').doc(`dyzury-${nast}`);
    if (!(await zRef.get()).exists) await zRef.set({ dzien: dzis, tekst: `Zaznacz swoje dyżury na ${dyzury.nazwaMiesiaca(nast)} - karta „Dyżury” w Asystentce`, zrobione: false, utworzono: Date.now(), od: 'Asystentka' });
  }
  a.dyzurDzis = (await dyzury.dnia(db, dzis).catch(() => [])).map(o => o.imie);
  // finanse: Dominika i Ada dostają w briefie płatności i stan miesiąca
  if (finanse.czyFinanse(email)) a.finanse = await finanse.doBriefu(db).catch(e => { logger.warn('finanse brief', e.message); return null; });
  if (finanse.czyFinanse(email) && a.finanse) { const w = await wlasciciele.doBriefu(db).catch(() => null); if (w) a.finanse.przelewy_dla_wlascicieli = w; }
  if (finanse.czyFinanse(email) && a.finanse) { const d = await doradca.oblicz(db, finanse).catch(() => null); if (d) a.finanse.doradczyni = { status: d.status, bezpieczna_wyplata: d.bezpiecznaWyplata, stan_konta: d.saldo, rady: d.rady.slice(0, 2) }; }
  if (finanse.czyFinanse(email)) { const tr = await trello.doBriefu(db, email).catch(() => null); if (tr && a.finanse) a.finanse.trello = tr; else if (tr) a.finanse = { trello: tr }; }
  // Magda: 15. i ostatniego dnia miesiąca podaje Dominice zysk biura
  const ostatni = czas.dodajDni(dzis, 1).slice(8, 10) === '01';
  if (finanse.czyPodajeZysk(email) && (dzis.slice(8, 10) === '15' || ostatni)) {
    const zRef = ref.collection('zadania').doc(`zysk-${dzis}`);
    if (!(await zRef.get()).exists) await zRef.set({ dzien: dzis, tekst: 'Podaj Dominice przychód biura z najmu: długi i krótki (karta „Przychód z najmu dla Dominiki”)', zrobione: false, utworzono: Date.now(), od: 'Asystentka' });
  }
  await zalegle(email);
  const [zd, zj, zz] = await Promise.all([zadaniaDnia(email, dzis), zadaniaDnia(email, czas.dodajDni(dzis, 1)), []]).catch(() => [[], [], []]);
  a.wiadomosciOdDziewczyn = (await noweWiadomosci(email).catch(() => [])).map(w => `${w.odImie}: ${w.tekst}`);
  a.zadania = { dzis: zd.filter(z => !z.zrobione).map(z => z.tekst), jutro: zj.filter(z => !z.zrobione).map(z => z.tekst), zalegle: zz.map(z => `${z.tekst} (z ${z.dzien})`) };
  const b = await brief.przygotuj(a, { sekret: GOOGLE_CLIENT_SECRET.value().trim(), klucz: ANTHROPIC_API_KEY.value().trim() });
  b.tabela = { zadania: tab.zadania || [], zakladka: tab.zakladka || null, url: tabela.TABELA_URL };
  await ref.collection('briefy').doc(b.data).set(b);
  const arkusze = (a.arkusze || []).map(x => b.stanArkuszy && b.stanArkuszy[x.id] !== undefined ? { ...x, wiersze: b.stanArkuszy[x.id] } : x);
  await ref.update({ ostatniBrief: b.data, arkusze, ...(b.arkusz && !a.arkuszNotatki ? { arkuszNotatki: b.arkusz } : {}), polaczenie: 'ok' });
  return b;
}
async function dzisiejszyBrief(email) {
  const d = await agentkaRef(email).collection('briefy').doc(czas.dzien()).get();
  return d.exists ? d.data() : null;
}

// ---------- logowanie ----------
async function polacz({ kod, powrot }) {
  if (!kod || !powrot) throw Object.assign(new Error('Brak kodu logowania'), { status: 400 });
  const t = await g.wymienKod(kod, powrot, GOOGLE_CLIENT_SECRET.value().trim());
  if (!t.weryfikacja || (t.domena !== DOMENA && !t.email.endsWith('@' + DOMENA))) throw Object.assign(new Error('Zaloguj się kontem @kramm.pl'), { status: 403 });
  const ref = agentkaRef(t.email); const byla = (await ref.get()).data();
  const refresh = t.refresh || (byla && byla.refresh);
  if (!refresh) throw Object.assign(new Error('Google nie przekazał stałego dostępu. Zaloguj się jeszcze raz i zaznacz wszystkie zgody.'), { status: 400 });
  const brakZgod = g.ZAKRESY.filter(z => z.startsWith('https') && !t.zakres.includes(z));
  await ref.set({ email: t.email, imie: t.imie, nazwa: t.nazwa || '', foto: t.foto, refresh, zakres: t.zakres, polaczenie: 'ok',
    ...(byla ? {} : { godzina: DOMYSLNA_GODZINA, dniRobocze: true, punkty: [], push: [], utworzona: new Date().toISOString() }) }, { merge: true });
  const sesja = crypto.randomBytes(32).toString('base64url');
  await db.collection('sesje').doc(hash(sesja)).set({ email: t.email, utworzono: new Date().toISOString() });
  return { sesja, brakZgod };
}
async function kto(req) {
  const m = String(req.get('authorization') || '').match(/^Bearer (.+)$/);
  if (!m) return null;
  const s = await db.collection('sesje').doc(hash(m[1])).get();
  return s.exists ? s.data().email : null;
}
// menadżerka biura: widzi zadania i Tabelę KRAMM całego zespołu, może pisać do wszystkich naraz
const MENADZERKI = ['zanna@kramm.pl'];
// administratorka: wgrywa tajną Bazę wiedzy KRAMM
const ADMINKI = ['magdalena.p@kramm.pl'];
const czyAdminka = email => ADMINKI.includes(String(email || '').toLowerCase());
const czyMenadzerka = email => MENADZERKI.includes(String(email || '').toLowerCase());
function profil(a) {
  return { email: a.email, imie: a.imie, foto: a.foto, godzina: a.godzina, dniRobocze: a.dniRobocze !== false, punkty: a.punkty || [],
    powiadomienia: (a.push || []).filter(dobraSub).length, polaczenie: a.polaczenie || 'ok',
    arkusze: (a.arkusze || []).map(x => ({ id: x.id, nazwa: x.nazwa })), zakladkaTabeli: a.zakladkaTabeli || '', tourWidziany: !!a.tourWidziany, czujkaMaile: a.czujkaMaile !== false, dyzury: a.dyzury !== false, czujkaLeady: a.czujkaLeady !== false,
    menadzerka: czyMenadzerka(a.email), adminka: czyAdminka(a.email), finanse: finanse.czyFinanse(a.email), podajeZysk: finanse.czyPodajeZysk(a.email),
    brakZgod: g.ZAKRESY.filter(z => z.startsWith('https') && !String(a.zakres || '').includes(z)).length > 0 };
}

// ---------- API dla aplikacji ----------
exports.api = onRequest({ region: REGION, secrets: SEKRETY, cors: [/^https:\/\/magdalenap-kramm\.github\.io$/, /^https:\/\/asystentka-kramm\.(web\.app|firebaseapp\.com)$/, /^http:\/\/localhost(:\d+)?$/], timeoutSeconds: 300, memory: '512MiB' }, async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ blad: 'Tylko POST' });
  const body = req.body || {};
  try {
    if (body.akcja === 'konfig') return res.json({ vapid: VAPID_PUBLIC.value().trim(), clientId: g.CLIENT_ID, zakresy: g.ZAKRESY.join(' ') });
    if (body.akcja === 'polacz') return res.json(await polacz(body));

    const email = await kto(req);
    if (!email) return res.status(401).json({ kod: 'polacz', blad: 'Zaloguj się' });
    const ref = agentkaRef(email);
    const a = (await ref.get()).data();
    if (!a) return res.status(401).json({ kod: 'polacz', blad: 'Zaloguj się' });

    switch (body.akcja) {
      case 'ja': {
        const ocz = (await ref.collection('stan').doc('oczekujace').get()).data();
        return res.json({ profil: profil(a), brief: await dzisiejszyBrief(email), oczekujace: ocz && ocz.typ ? ocz : null });
      }
      case 'ustawienia': {
        const zm = {};
        if (body.godzina !== undefined) { const h = czas.doPieciu(body.godzina); if (!h) return res.status(400).json({ blad: 'Zła godzina' }); zm.godzina = h; }
        if (body.dniRobocze !== undefined) zm.dniRobocze = !!body.dniRobocze;
        if (body.tourWidziany) zm.tourWidziany = true;
        if (body.czujkaMaile !== undefined) zm.czujkaMaile = !!body.czujkaMaile;
        if (body.czujkaLeady !== undefined) zm.czujkaLeady = !!body.czujkaLeady;
        if (body.dyzury !== undefined) zm.dyzury = !!body.dyzury;
        if (body.zakladkaTabeli !== undefined) zm.zakladkaTabeli = String(body.zakladkaTabeli).slice(0, 60);
        if (Array.isArray(body.punkty)) zm.punkty = body.punkty.map(p => String(p).trim()).filter(Boolean).slice(0, 15);
        await ref.update(zm);
        return res.json({ profil: profil({ ...a, ...zm }) });
      }
      case 'push': {
        const s = body.subskrypcja;
        if (!s || !s.endpoint) return res.status(400).json({ blad: 'Brak subskrypcji' });
        // tylko subskrypcje z nowego adresu Asystentki - stare (z adresu Notatki) pokazywały powiadomienia na ikonie Notatki
        const zrodlo = String(body.zrodlo || '');
        if (zrodlo !== ZRODLO_ASYSTENTKI) return res.json({ ok: true, powiadomienia: (a.push || []).filter(dobraSub).length });
        const push = [...(a.push || []).filter(x => x.endpoint !== s.endpoint && dobraSub(x)), { ...s, zrodlo }].slice(-5);
        await ref.update({ push });
        if (body.test) await wyslijPush(email, { tytul: 'Asystentka KRAMM', tresc: 'Powiadomienia działają. Rano przyjdzie tu Twój brief.', url: './' });
        return res.json({ ok: true, powiadomienia: push.length });
      }
      case 'odczytane': {
        if (a.licznik) await ref.update({ licznik: 0 });
        return res.json({ ok: true });
      }
      case 'tabela_zakladki': {
        const api = g.klient(await g.tokenDostepu(a, GOOGLE_CLIENT_SECRET.value().trim()));
        const lista = await tabela.zakladki(api);
        return res.json({ lista, wybrana: tabela.zgadnijZakladke(a, lista), url: tabela.TABELA_URL });
      }
      case 'arkusze_szukaj': {
        const api = g.klient(await g.tokenDostepu(a, GOOGLE_CLIENT_SECRET.value().trim()));
        return res.json({ wyniki: await g.szukajArkuszy(api, String(body.fraza || '').slice(0, 100)) });
      }
      case 'arkusze_dodaj': {
        if (!body.id || !body.nazwa) return res.status(400).json({ blad: 'Brak arkusza' });
        const arkusze = [...(a.arkusze || []).filter(x => x.id !== body.id), { id: String(body.id), nazwa: String(body.nazwa).slice(0, 120) }].slice(-5);
        await ref.update({ arkusze });
        return res.json({ profil: profil({ ...a, arkusze }) });
      }
      case 'arkusze_usun': {
        const arkusze = (a.arkusze || []).filter(x => x.id !== body.id);
        await ref.update({ arkusze });
        return res.json({ profil: profil({ ...a, arkusze }) });
      }
      case 'zadania': {
        const dzien = /^\d{4}-\d{2}-\d{2}$/.test(body.dzien || '') ? body.dzien : czas.dzien();
        const api = g.klient(await g.tokenDostepu(a, GOOGLE_CLIENT_SECRET.value().trim()));
        if (dzien === czas.dzien()) await zalegle(email);
        const [zadania, wydarzenia, zal] = await Promise.all([zadaniaDnia(email, dzien), g.wydarzenia(api, dzien, dzien).catch(() => []), []]);
        const dyzur = (await dyzury.dnia(db, dzien).catch(() => [])).map(o => o.imie);
        return res.json({ dzien, zadania, zalegle: zal, dyzur, wydarzenia: wydarzenia.map(e => ({ godzina: e.caly ? '' : e.start.slice(11, 16), tytul: e.tytul, miejsce: e.miejsce })) });
      }
      case 'wiadomosci': {
        const [q, wy] = await Promise.all([ref.collection('wiadomosci').orderBy('czas', 'desc').limit(60).get(), ref.collection('wyslane').orderBy('czas', 'desc').limit(60).get()]);
        return res.json({ wiadomosci: q.docs.map(x => ({ id: x.id, ...x.data() })), wyslane: wy.docs.map(x => ({ id: x.id, ...x.data() })), zespol: (await zespol()).filter(x => x.email !== email) });
      }
      case 'wiadomosc_przeczytana': {
        if (body.odpowiedz === 'nie' && !String(body.uzasadnienie || '').trim()) return res.status(400).json({ blad: 'Napisz krótko, dlaczego nie.' });
        await oznaczWiadomosc(a, body.id, ['ok', 'nie'].includes(body.odpowiedz) ? body.odpowiedz : null, body.uzasadnienie);
        return res.json({ ok: true });
      }
      case 'baza_info': {
        if (!czyAdminka(email)) return res.status(403).json({ blad: 'Brak uprawnień' });
        return res.json({ baza: await pytania.bazaInfo(db) });
      }
      case 'baza_wgraj': {
        if (!czyAdminka(email)) return res.status(403).json({ blad: 'Brak uprawnień' });
        const tekst = String(body.tekst || '').trim();
        if (tekst.length < 500) return res.status(400).json({ blad: 'To za mało tekstu - wklej całą bazę' });
        if (tekst.length > 900000) return res.status(400).json({ blad: 'Baza jest za duża (max ok. 900 tys. znaków)' });
        return res.json({ baza: await pytania.wgrajBaze(db, tekst, email) });
      }
      case 'pytanie_szukaj': {
        const tekst = String(body.tekst || '').trim().slice(0, 500);
        if (!tekst) return res.json({ podpowiedz: null });
        const podpowiedz = await pytania.szukaj(db, { klucz: ANTHROPIC_API_KEY.value().trim(), tekst }).catch(e => { logger.warn('szukaj pytań', e.message); return null; });
        return res.json({ podpowiedz });
      }
      case 'pytanie_rozwiazane': {   // agentce wystarczyła odpowiedź Asystentki - zapis do jej historii
        if (body.id) await db.collection('pytania_baza').doc(String(body.id)).update({ pomoglo: admin.firestore.FieldValue.increment(1) }).catch(() => {});
        const pyt = String(body.pytanie || '').trim().slice(0, 1000), odp = String(body.odpowiedz || '').trim().slice(0, 2000);
        if (pyt && odp) await ref.collection('pytania_asystentka').add({ pytanie: pyt, odpowiedz: odp, zrodlo: body.zrodlo === 'baza' ? 'baza' : 'zanna', czas: Date.now() });
        return res.json({ ok: true });
      }
      case 'transkrypcja': {
        // iPhone: nagranie WAV 16 kHz z telefonu -> tekst (Google Speech-to-Text)
        const audio = String(body.audio || '');
        if (!audio || audio.length > 4e6) return res.status(400).json({ blad: 'Brak nagrania' });
        const tok = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', { headers: { 'Metadata-Flavor': 'Google' } }).then(r => r.json());
        const r = await fetch('https://speech.googleapis.com/v1/speech:recognize', { method: 'POST',
          headers: { Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/json', 'x-goog-user-project': process.env.GCLOUD_PROJECT || 'calm-metric-514918-h8' },
          body: JSON.stringify({ config: { encoding: 'LINEAR16', sampleRateHertz: 16000, languageCode: 'pl-PL', enableAutomaticPunctuation: true, model: 'latest_short' }, audio: { content: audio } }) });
        const d = await r.json();
        if (!r.ok) { logger.warn('transkrypcja', JSON.stringify(d).slice(0, 400)); return res.status(502).json({ blad: 'Rozpoznawanie mowy niedostępne' }); }
        const tekst = (d.results || []).map(x => (x.alternatives && x.alternatives[0] && x.alternatives[0].transcript) || '').join(' ').trim();
        return res.json({ tekst });
      }
      // ---------- finanse (Dominika, Ada) ----------
      case 'fin_miesiac': case 'fin_rok': case 'fin_dodaj': case 'fin_status': case 'fin_usun': case 'fin_stale': case 'fin_stale_zapisz': case 'fin_stale_usun': {
        if (!finanse.czyFinanse(email)) return res.status(403).json({ blad: 'Brak dostępu do finansów' });
        const imie = a.nazwa || a.imie || email;
        const powiadomInne = async (tytul, tresc) => { for (const e of finanse.FINANSE.filter(x => x !== email)) await wyslijPush(e, { tytul, tresc, url: './?finanse=1', tag: 'fin-' + Date.now() }).catch(() => {}); };
        if (body.akcja === 'fin_miesiac') {
          const m = /^\d{4}-\d{2}$/.test(body.miesiac || '') ? body.miesiac : finanse.miesiacZ(czas.dzien());
          const lista = await finanse.pozycje(db, m);
          const wyc = (await db.collection('ustawienia').doc('wyciag').get()).data() || {};
          return res.json({ miesiac: m, pozycje: lista, podsumowanie: finanse.podsumuj(lista), saldo: wyc.saldo || null, kategorie: { wydatek: finanse.KATEGORIE_WYDATKOW, wplyw: finanse.KATEGORIE_WPLYWOW } });
        }
        if (body.akcja === 'fin_rok') return res.json(await finanse.rok(db, /^\d{4}$/.test(String(body.rok)) ? String(body.rok) : czas.dzien().slice(0, 4)));
        if (body.akcja === 'fin_dodaj') {
          const typ = body.typ === 'wplyw' ? 'wplyw' : 'wydatek', k = finanse.kwota(body.kwota), nazwa = String(body.nazwa || '').trim().slice(0, 200);
          const termin = /^\d{4}-\d{2}-\d{2}$/.test(body.termin || '') ? body.termin : czas.dzien();
          if (!nazwa || !(k > 0)) return res.status(400).json({ blad: 'Wpisz nazwę i kwotę' });
          const kat = (typ === 'wplyw' ? finanse.KATEGORIE_WPLYWOW : finanse.KATEGORIE_WYDATKOW).includes(body.kategoria) ? body.kategoria : 'Inne';
          const d = await finanse.col(db).add({ miesiac: termin.slice(0, 7), typ, kategoria: kat, nazwa, kwota: k, termin, status: typ === 'wplyw' ? (body.wplynelo ? 'wplynelo' : 'oczekiwane') : 'do_zaplaty', zrodlo: 'reczne', kto: imie, czas: Date.now() });
          if (typ === 'wydatek') await powiadomInne('Nowa płatność do zrobienia', `${nazwa}: ${k} zł, termin ${termin} (dodała ${imie})`);
          return res.json({ ok: true, id: d.id });
        }
        if (body.akcja === 'fin_status') {
          const dRef = finanse.col(db).doc(String(body.id || '-')); const p = (await dRef.get()).data();
          if (!p) return res.status(404).json({ blad: 'Nie ma takiej pozycji' });
          const dozw = p.typ === 'wplyw' ? ['oczekiwane', 'wplynelo'] : ['do_zaplaty', 'wyslany', 'potwierdzony'];
          if (!dozw.includes(body.status)) return res.status(400).json({ blad: 'Zły status' });
          await dRef.update({ status: body.status, [`zmiana_${body.status}`]: { kto: imie, kiedy: Date.now() } });
          if (body.status === 'wyslany') await powiadomInne('Przelew wysłany - do potwierdzenia', `${p.nazwa}: ${p.kwota} zł (${imie}). Potwierdź, gdy pojawi się na wyciągu.`);
          if (body.status === 'potwierdzony') await powiadomInne('Przelew potwierdzony na koncie', `${p.nazwa}: ${p.kwota} zł`);
          return res.json({ ok: true });
        }
        if (body.akcja === 'fin_usun') { await finanse.col(db).doc(String(body.id || '-')).delete(); return res.json({ ok: true }); }
        if (body.akcja === 'fin_stale') return res.json({ stale: (await db.collection('finanse_stale').get()).docs.map(x => ({ id: x.id, ...x.data() })).sort((x, y) => (+x.dzien || 0) - (+y.dzien || 0)) });
        if (body.akcja === 'fin_stale_zapisz') {
          const nazwa = String(body.nazwa || '').trim().slice(0, 200), k = finanse.kwota(body.kwota), dz = Math.min(Math.max(parseInt(body.dzien, 10) || 10, 1), 28);
          if (!nazwa || !(k > 0)) return res.status(400).json({ blad: 'Wpisz nazwę i kwotę' });
          const sRef = body.id ? db.collection('finanse_stale').doc(String(body.id)) : db.collection('finanse_stale').doc();
          await sRef.set({ nazwa, kwota: k, dzien: dz, aktywny: true, kto: imie, czas: Date.now() }, { merge: true });
          // bieżący miesiąc: dopisz / popraw pozycję
          const m = finanse.miesiacZ(czas.dzien());
          await finanse.col(db).doc(`stale-${sRef.id}-${m}`).set({ miesiac: m, typ: 'wydatek', kategoria: 'Koszty stałe', nazwa, kwota: k, termin: `${m}-${String(dz).padStart(2, '0')}`, zrodlo: 'stale', staly: sRef.id, czas: Date.now() }, { merge: true });
          const pRef = finanse.col(db).doc(`stale-${sRef.id}-${m}`); if (!(await pRef.get()).data().status) await pRef.update({ status: 'do_zaplaty' });
          return res.json({ ok: true, id: sRef.id });
        }
        if (body.akcja === 'fin_stale_usun') { await db.collection('finanse_stale').doc(String(body.id || '-')).set({ aktywny: false }, { merge: true }); return res.json({ ok: true }); }
        return res.status(400).json({ blad: 'Nieznana akcja' });
      }
      case 'wlasc_lista': case 'wlasc_dodaj': case 'wlasc_status': case 'wlasc_usun': case 'wlasc_kopiuj': {
        const fin = finanse.czyFinanse(email);
        if (!fin && !finanse.czyPodajeZysk(email)) return res.status(403).json({ blad: 'Brak dostępu' });
        const m = /^\d{4}-\d{2}$/.test(body.miesiac || '') ? body.miesiac : czas.dzien().slice(0, 7);
        const kto = a.nazwa || a.imie || email;
        if (body.akcja === 'wlasc_dodaj') {
          const wpisy = body.tekst ? wlasciciele.parsujLinie(body.tekst) : [{ nazwa: String(body.nazwa || '').trim().slice(0, 120), kwota: wlasciciele.kw(body.kwota) }].filter(w => w.nazwa && w.kwota > 0);
          try {
            const w = await wlasciciele.dodaj(db, { miesiac: m, rodzaj: body.rodzaj, wpisy, termin: body.termin, kto });
            for (const e of finanse.FINANSE.filter(x => x !== email)) await wyslijPush(e, { tytul: 'Przelewy dla właścicieli', tresc: `${kto} dodała ${w.dodane} ${w.dodane === 1 ? 'przelew' : 'przelewy'} (${wlasciciele.RODZAJE[body.rodzaj]}): ${w.suma.toLocaleString('pl-PL')} zł`, url: './?finanse=1', tag: 'wlasc-' + m }).catch(() => {});
          } catch (e) { return res.status(400).json({ blad: e.message }); }
        }
        if (body.akcja === 'wlasc_kopiuj') {
          const poprz = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7) - 2, 1)).toISOString().slice(0, 7);
          const stare = (await wlasciciele.lista(db, poprz)).filter(p => p.rodzaj === body.rodzaj);
          if (!stare.length) return res.status(400).json({ blad: 'W poprzednim miesiącu nie było takich przelewów' });
          const juz = new Set((await wlasciciele.lista(db, m)).filter(p => p.rodzaj === body.rodzaj).map(p => p.nazwa.toLowerCase()));
          await wlasciciele.dodaj(db, { miesiac: m, rodzaj: body.rodzaj, wpisy: stare.filter(p => !juz.has(p.nazwa.toLowerCase())).map(p => ({ nazwa: p.nazwa, kwota: p.kwota })), kto }).catch(() => {});
        }
        if (body.akcja === 'wlasc_status' || body.akcja === 'wlasc_usun') {
          const dRef = wlasciciele.col(db).doc(String(body.id || '-')); const p = (await dRef.get()).data();
          if (!p) return res.status(404).json({ blad: 'Nie ma takiej pozycji' });
          if (body.akcja === 'wlasc_usun') { if (!fin && p.status !== 'do_wyslania') return res.status(403).json({ blad: 'Tę pozycję może usunąć tylko Dominika albo Ada' }); await dRef.delete(); }
          else if (body.akcja === 'wlasc_status') {
            if (!fin) return res.status(403).json({ blad: 'Status zmienia Dominika albo Ada' });
            if (body.kwota !== undefined) { const k = wlasciciele.kw(body.kwota); if (k > 0) await dRef.update({ kwota: k }); }
            if (body.status) await dRef.update({ status: body.status === 'wyslany' ? 'wyslany' : 'do_wyslania', zmiana: { kto, kiedy: Date.now() } });
          }
        }
        return res.json({ miesiac: m, lista: await wlasciciele.lista(db, m), rodzaje: wlasciciele.RODZAJE, mogeZmieniac: fin });
      }
      case 'fin_dziewczyny': {
        if (!finanse.czyFinanse(email)) return res.status(403).json({ blad: 'Brak dostępu do finansów' });
        const rok = /^\d{4}$/.test(String(body.rok)) ? String(body.rok) : czas.dzien().slice(0, 4);
        const wyplaty = (await finanse.col(db).where('miesiac', '>=', `${rok}-01`).where('miesiac', '<=', `${rok}-12`).get()).docs.map(x => x.data()).filter(p => p.typ === 'wydatek' && p.kategoria === 'Pracownicy i zlecenia');
        const sprobuj = async kto => { const x = (await db.collection('agentki').doc(kto).get()).data(); if (!x || !x.refresh) throw new Error('brak'); return dziewczyny.policz(g.klient(await g.tokenDostepu(x, GOOGLE_CLIENT_SECRET.value().trim())), rok, wyplaty); };
        let lista = null, blad = null;
        for (const kto of [email, 'dominika@kramm.pl', finanse.PODAJE_ZYSK[0]]) { try { lista = await sprobuj(kto); break; } catch (e) { blad = e.message; } }
        if (!lista) return res.status(400).json({ blad: 'Nie udało się odczytać Tabeli Dziewczyny Kramm: ' + blad });
        const dz = (await db.collection('finanse_dzial').get()).docs.filter(x => x.id.startsWith(rok)).reduce((a, x) => a + ((x.data().dzialNajmu || {}).zysk || 0), 0);
        return res.json({ rok, lista, dzialNajmu: Math.round(dz) });
      }
      case 'doradca_stan': case 'doradca_zasady': case 'doradca_pytanie': {
        if (!finanse.czyFinanse(email)) return res.status(403).json({ blad: 'Brak dostępu do finansów' });
        if (body.akcja === 'doradca_zasady') await doradca.zapiszZasady(db, body.zasady || {});
        if (body.akcja === 'doradca_pytanie') {
          const t = String(body.tresc || '').trim(); if (!t) return res.status(400).json({ blad: 'Wpisz pytanie' });
          return res.json(await doradca.pytanie(db, finanse, ANTHROPIC_API_KEY.value().trim(), t));
        }
        return res.json(await doradca.oblicz(db, finanse));
      }
      case 'fin_diagnoza': {
        if (!czyAdminka(email) && !finanse.czyFinanse(email)) return res.status(403).json({ blad: 'Brak uprawnień' });
        const u = async id => ((await db.collection('ustawienia').doc(id).get()).data()) || null;
        const wyc = await u('wyciag'), sal = await u('saldeo'), tr = await u('trello'), nj = await u('najmy');
        const m = czas.dzien().slice(0, 7);
        const statusy = {}; (await finanse.col(db).where('miesiac', '==', m).get()).docs.forEach(x => { const d = x.data(); const k = `${d.typ}:${d.status}`; statusy[k] = (statusy[k] || 0) + 1; });
        const doPrz = (await finanse.col(db).where('status', '==', 'do_przejrzenia').get()).size;
        const alarmy = (await finanse.col(db).where('status', '==', 'wyslany').get()).docs.filter(x => x.data().alarm_wyciag || x.data().alarm_saldeo).length;
        const zas = await u('finanse_zasady');
        return res.json({
          wyciag: wyc ? { ostatnia: wyc.ostatnia || null, najnowszaData: wyc.najnowszaData || null, zrodlo: wyc.zrodlo || null, saldoZnane: !!wyc.saldo, saldoData: wyc.saldo ? wyc.saldo.data : null, operacji: (wyc.wynik || {}).operacji || 0, nowych: (wyc.wynik || {}).nowych || 0, potwierdzone: (wyc.wynik || {}).potwierdzone || 0, doPrzejrzenia: (wyc.wynik || {}).doPrzejrzenia || 0 } : null,
          najmy: nj ? { ostatnia: nj.ostatnia || null, blad: nj.blad || null, miesiecy: nj.miesiecy || 0 } : null,
          trello: tr ? { polaczone: true, ostatnia: tr.ostatnia || null, blad: tr.blad || null } : { polaczone: false },
          saldeo: sal ? { polaczone: true, blad: sal.blad || null } : { polaczone: false },
          zasadyUstawione: !!zas, statusy, doPrzejrzenia: doPrz, alarmy, miesiac: m
        });
      }
      case 'wyciag_stan': case 'wyciag_wgraj': case 'fin_przejrzyj': {
        if (!finanse.czyFinanse(email)) return res.status(403).json({ blad: 'Brak dostępu do finansów' });
        if (body.akcja === 'wyciag_stan') { const przej = (await finanse.col(db).where('status', '==', 'do_przejrzenia').get()).docs.map(x => ({ id: x.id, ...x.data() })).sort((a, b) => (b.termin || '').localeCompare(a.termin || '')).slice(0, 60); return res.json({ ...((await bank.stan(db)) || {}), doPrzejrzenia: przej, kategorie: finanse.KATEGORIE_WPLYWOW }); }
        if (body.akcja === 'fin_przejrzyj') {
          const dRef = finanse.col(db).doc(String(body.id || '-')); const p = (await dRef.get()).data();
          if (!p || p.status !== 'do_przejrzenia') return res.status(404).json({ blad: 'Nie ma takiej pozycji' });
          if (body.pomin) await dRef.update({ status: 'pominiete', zmiana_pominiete: { kto: a.nazwa || a.imie || email, kiedy: Date.now() } });
          else await dRef.update({ status: 'wplynelo', kategoria: finanse.KATEGORIE_WPLYWOW.includes(body.kategoria) ? body.kategoria : 'Inne', zmiana_wplynelo: { kto: a.nazwa || a.imie || email, kiedy: Date.now() } });
          return res.json({ ok: true });
        }
        const tekst = String(body.tekst || '');
        if (tekst.length > 3e6) return res.status(400).json({ blad: 'Plik jest za duży - pobierz krótszy okres' });
        const ops = bank.parsuj(tekst);
        if (!ops.length) return res.status(400).json({ blad: 'Nie widzę operacji w tym pliku. Pobierz z mBanku historię w formacie CSV albo MT940.' });
        const w = await bank.dopasuj(db, finanse.col, ops, { zrodlo: 'mBank', wczytaj: m => finanse.pozycje(db, m) });
        const alarmy = await bank.alarm(db, finanse.col, async (t, x) => { for (const e of finanse.FINANSE) await wyslijPush(e, { tytul: t, tresc: x, url: './?finanse=1', tag: 'alarm-' + Date.now() }).catch(() => {}); });
        for (const e of finanse.FINANSE.filter(x => x !== email)) if (w.potwierdzone) await wyslijPush(e, { tytul: 'Wyciąg z mBanku wgrany', tresc: `Potwierdzone przelewy: ${w.potwierdzone}${w.info.length ? ' - ' + w.info.slice(0, 3).join(', ') : ''}`, url: './?finanse=1', tag: 'wyciag-' + Date.now() }).catch(() => {});
        return res.json({ ...w, alarmy });
      }
      case 'saldeo_stan': case 'saldeo_polacz': case 'saldeo_sync': case 'saldeo_firma': case 'saldeo_odlacz': {
        if (!finanse.czyFinanse(email)) return res.status(403).json({ blad: 'Brak dostępu do finansów' });
        try {
          if (body.akcja === 'saldeo_polacz') await saldeo.polacz(db, { username: body.login, token: body.token });
          if (body.akcja === 'saldeo_firma') await db.collection('ustawienia').doc('saldeo').update({ firma: String(body.firma || '') });
          if (body.akcja === 'saldeo_odlacz') await db.collection('ustawienia').doc('saldeo').delete();
          if (body.akcja === 'saldeo_sync' || body.akcja === 'saldeo_polacz') await saldeo.synchronizuj(db, finanse.col, null, m => finanse.pozycje(db, m));
        } catch (e) { return res.status(400).json({ blad: e.message, ...(await saldeo.stan(db)) }); }
        return res.json(await saldeo.stan(db));
      }
      case 'trello_stan': case 'trello_polacz': case 'trello_tablica': case 'trello_karty': case 'trello_dodaj': case 'trello_zrobione': case 'trello_odlacz': {
        if (!finanse.czyFinanse(email)) return res.status(403).json({ blad: 'Brak dostępu' });
        try {
          if (body.akcja === 'trello_polacz') return res.json(await trello.polacz(db, { klucz: body.klucz, token: body.token }));
          if (body.akcja === 'trello_tablica') { await db.collection('ustawienia').doc('trello').update({ tablica: String(body.tablica || '') }); await trello.przygotujListy(db); }
          if (body.akcja === 'trello_odlacz') { await db.collection('ustawienia').doc('trello').delete(); await db.collection('ustawienia').doc('trello_stan').delete(); }
          if (body.akcja === 'trello_karty') return res.json({ karty: await trello.karty(db), listy: trello.LISTY, ja: email });
          if (body.akcja === 'trello_dodaj') {
            const nazwa = String(body.nazwa || '').trim(); if (!nazwa) return res.status(400).json({ blad: 'Wpisz, co jest do zrobienia' });
            const dla = email === 'info@kramm.pl' ? 'dlaDominiki' : 'dlaAdy';
            const id = await trello.dodaj(db, { dla, nazwa, termin: body.termin, pilne: !!body.pilne });
            const doKogo = dla === 'dlaAdy' ? 'info@kramm.pl' : 'dominika@kramm.pl';
            await wyslijPush(doKogo, { tytul: `${body.pilne ? 'PILNE - ' : ''}Nowe w Trello od ${a.imie || 'KRAMM'}`, tresc: nazwa.slice(0, 140), url: './?finanse=1', tag: 'trello-' + id }).catch(() => {});
            const st = db.collection('ustawienia').doc('trello_stan'); const z = ((await st.get()).data() || {}).znane || {}; z[id] = { lista: dla, nazwa }; await st.set({ znane: z }, { merge: true });
            return res.json({ ok: true, id });
          }
          if (body.akcja === 'trello_zrobione') await trello.zrobione(db, String(body.id || ''));
        } catch (e) { return res.status(400).json({ blad: e.message }); }
        return res.json(await trello.stan(db));
      }
      case 'najmy_import': {
        if (!finanse.czyFinanse(email) && !finanse.czyPodajeZysk(email)) return res.status(403).json({ blad: 'Brak uprawnień' });
        try { return res.json(await importujNajmy()); } catch (e) { return res.status(400).json({ blad: e.message }); }
      }
      case 'zysk_podaj': {   // Magda: zysk biura z najmu długiego i krótkiego - do tabelki Dominiki
        if (!finanse.czyPodajeZysk(email) && !finanse.czyFinanse(email)) return res.status(403).json({ blad: 'Brak uprawnień' });
        const dzis = czas.dzien(), okres = +dzis.slice(8, 10) <= 15 ? `1-15.${dzis.slice(5, 7)}` : `16-${new Date(Date.UTC(+dzis.slice(0, 4), +dzis.slice(5, 7), 0)).getUTCDate()}.${dzis.slice(5, 7)}`;
        const wpisy = [['dlugi', 'Przychód - najem długi', 'Przychód biura - najem długi'], ['krotki', 'Przychód - najem krótki', 'Przychód biura - najem krótki']];
        const dodane = [];
        for (const [pole, kat, nazwa] of wpisy) {
          const k = finanse.kwota(body[pole]); if (!(k > 0)) continue;
          await finanse.col(db).doc(`zysk-${pole}-${dzis.slice(0, 7)}-${+dzis.slice(8, 10) <= 15 ? 'a' : 'b'}`).set({ miesiac: dzis.slice(0, 7), typ: 'wplyw', kategoria: kat, nazwa: `${nazwa} (${okres})`, kwota: k, termin: dzis, status: 'wplynelo', zrodlo: 'magda', kto: a.nazwa || a.imie || email, czas: Date.now() });
          dodane.push(`${nazwa.replace('Przychód biura - ', '')}: ${k} zł`);
        }
        if (!dodane.length) return res.status(400).json({ blad: 'Wpisz co najmniej jedną kwotę' });
        await wyslijPush('dominika@kramm.pl', { tytul: 'Przychód z najmu od Magdy', tresc: dodane.join(', ') + ` (${okres})`, url: './?finanse=1', tag: 'zysk-' + dzis }).catch(() => {});
        const zRef = ref.collection('zadania').doc(`zysk-${dzis}`); if ((await zRef.get()).exists) await zRef.update({ zrobione: true });
        return res.json({ ok: true, dodane });
      }
      case 'dyzury_miesiac': {
        const m = /^\d{4}-\d{2}$/.test(body.miesiac || '') ? body.miesiac : dyzury.miesiacZ(czas.dzien());
        const dni = await dyzury.miesiac(db, m);
        const nast = dyzury.kolejnyMiesiac(dyzury.miesiacZ(czas.dzien()));
        return res.json({ miesiac: m, dni, ja: email, edycja: m >= dyzury.miesiacZ(czas.dzien()) && m <= nast,
          zaznaczDzis: dyzury.czyOstatniRoboczy() ? nast : null });
      }
      case 'dyzur_przelacz': {
        const dzien = String(body.dzien || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dzien)) return res.status(400).json({ blad: 'Zły dzień' });
        const m = dyzury.miesiacZ(dzien), teraz = dyzury.miesiacZ(czas.dzien());
        if (m < teraz || m > dyzury.kolejnyMiesiac(teraz) || dzien < czas.dzien()) return res.status(400).json({ blad: 'Dyżury zaznaczasz na bieżący i kolejny miesiąc, od dziś' });
        const api = g.klient(await g.tokenDostepu(a, GOOGLE_CLIENT_SECRET.value().trim()));
        // imię i nazwisko: dłuższa z nazw - z konta Google albo z katalogu KRAMM
        const pelne = [(komendy.KATALOG_KRAMM.find(([, e]) => e === email) || [])[0], a.nazwa, a.imie].filter(Boolean).sort((x, y) => y.split(' ').length - x.split(' ').length)[0] || email;
        const jest = await dyzury.przelacz(db, { dzien, email, imie: pelne, api });
        await dyzury.poprawTytuly(db, { email, imie: pelne, api }).catch(() => {});
        return res.json({ ok: true, jest });
      }
      case 'moje_pytania': {   // historia pytań agentki: do Żanny i rozwiązane przez Asystentkę
        const [doZ, asys] = await Promise.all([
          ref.collection('wyslane').where('pytanie', '==', true).get(),
          ref.collection('pytania_asystentka').orderBy('czas', 'desc').limit(200).get()]);
        const lista = [
          ...doZ.docs.map(x => x.data()).map(w => ({ pytanie: w.tekst, czas: w.czas, odpowiedz: w.odpowiedzTekst || '', kto: w.doImie || 'Żanna', czeka: !w.odpowiedzTekst })),
          ...asys.docs.map(x => x.data()).map(w => ({ pytanie: w.pytanie, czas: w.czas, odpowiedz: w.odpowiedz, kto: w.zrodlo === 'baza' ? 'Asystentka (Baza wiedzy)' : 'Asystentka (wcześniejsza odpowiedź Żanny)', czeka: false }))
        ].sort((a, b) => b.czas - a.czas).slice(0, 300);
        return res.json({ pytania: lista });
      }
      case 'pytania_lista': {
        if (!czyMenadzerka(email)) return res.status(403).json({ blad: 'Brak uprawnień' });
        const q = await ref.collection('wiadomosci').where('pytanie', '==', true).get();
        const lista = q.docs.map(x => ({ id: x.id, ...x.data() })).sort((x, y) => y.czas - x.czas).slice(0, 200);
        const st = (await db.collection('ustawienia').doc('pytania').get()).data() || {};
        return res.json({ pytania: lista, dokument: st.dokument ? `https://docs.google.com/document/d/${st.dokument}/edit` : null });
      }
      case 'pytanie_odpowiedz': {
        // odpowiedź na pytanie w wolnej chwili - trafia do pytającej z powiadomieniem
        const tekst = String(body.tekst || '').trim().slice(0, 1000);
        if (!tekst) return res.status(400).json({ blad: 'Wpisz odpowiedź' });
        const wRef = ref.collection('wiadomosci').doc(String(body.id || '-'));
        const w = (await wRef.get()).data();
        if (!w) return res.status(404).json({ blad: 'Nie ma takiego pytania' });
        const imie = a.nazwa || a.imie, teraz = Date.now();
        await wRef.update({ przeczytana: true, odpowiedzTekst: tekst, odpowiedziano: teraz });
        // baza pytań i odpowiedzi + dokument na Dysku menadżerki
        if (w.pytanie) {
          await pytania.zapisz(db, wRef.id, { pytanie: w.tekst, odpowiedz: tekst, odEmail: w.od || '', odImie: w.odImie || '', czas: w.czas || teraz, odpowiedziano: teraz, odpowiadala: email }).catch(e => logger.warn('baza pytań', e.message));
          await pytania.dokument(db, g.klient(await g.tokenDostepu(a, GOOGLE_CLIENT_SECRET.value().trim()))).catch(e => logger.warn('dokument pytań', e.message));
        }
        if (w.od) {
          await agentkaRef(w.od).collection('wyslane').doc(wRef.id).update({ stan: 'odpowiedziala', odpowiedzTekst: tekst, czytano: teraz }).catch(() => {});
          await agentkaRef(w.od).collection('wiadomosci').add({ od: email, odImie: imie, tekst: `Odpowiedź na „${w.tekst.slice(0, 120)}”: ${tekst}`, czas: teraz, przeczytana: false, potwierdzenie: 'odpowiedz' });
          await wyslijPush(w.od, { tytul: `${imie} odpowiedziała na pytanie`, tresc: tekst.slice(0, 140), url: './?wiadomosci=1', tag: 'odp-' + wRef.id }).catch(() => {});
        }
        return res.json({ ok: true });
      }
      case 'wiadomosc_wyslij': {
        const tekst = String(body.tekst || '').trim().slice(0, 500);
        const zesp = await zespol();
        const zadanie = !!body.zadanie;
        const pytanie = !zadanie && !!body.pytanie;
        const dzienW = zadanie ? (/^\d{4}-\d{2}-\d{2}$/.test(body.dzien || '') ? body.dzien : czas.dzien()) : null;
        if (body.do === '*') {
          if (!czyMenadzerka(email)) return res.status(403).json({ blad: 'Tylko menadżerka biura może pisać do wszystkich' });
          if (!tekst) return res.status(400).json({ blad: 'Wpisz treść' });
          const adresatki = zesp.filter(x => x.email !== email);
          for (const x of adresatki) await wyslijDoAgentki(a, { do: x.email, tekst, zadanie, pytanie, dzien: dzienW }).catch(e => logger.warn('do wszystkich', x.email, e.message));
          return res.json({ ok: true, ile: adresatki.length });
        }
        if (!tekst || !zesp.some(x => x.email === body.do)) return res.status(400).json({ blad: 'Wybierz adresatkę i wpisz treść' });
        await wyslijDoAgentki(a, { do: body.do, tekst, zadanie, pytanie, dzien: dzienW });
        return res.json({ ok: true });
      }
      case 'zespol_podglad': {
        if (!czyMenadzerka(email)) return res.status(403).json({ blad: 'Brak uprawnień' });
        const dzien = /^\d{4}-\d{2}-\d{2}$/.test(body.dzien || '') ? body.dzien : czas.dzien();
        const q = await db.collection('agentki').get();
        const osoby = await Promise.all(q.docs.filter(x => x.data().refresh || x.data().imie).map(async x => {
          const d = x.data();
          if (dzien === czas.dzien()) await przeniesZalegle(x.id).catch(() => {});
          const [zad, tab, otw] = await Promise.all([
            zadaniaDnia(x.id, dzien),
            x.ref.collection('stan').doc('tabela').get().then(t => t.data() || null).catch(() => null),
            x.ref.collection('zadania').where('zrobione', '==', false).get().then(z => z.docs.filter(y => y.id.startsWith('umowa-')).map(y => y.data().tekst)).catch(() => []),
          ]);
          return { email: x.id, imie: d.nazwa || d.imie || x.id, zakladka: d.zakladkaTabeli === '-' ? null : (d.zakladkaTabeli || (tab && tab.zakladka) || null),
            zadania: zad.map(z => ({ tekst: z.tekst, zrobione: !!z.zrobione, od: z.od || '', zDnia: z.zDnia || '' })),
            tabela: tab ? { piatek: tab.dzien, uzupelniona: !!tab.uzupelniona, kiedy: tab.kiedy || null } : null, umowy: otw };
        }));
        osoby.sort((x, y) => x.imie.localeCompare(y.imie, 'pl'));
        return res.json({ dzien, osoby });
      }
      case 'zadanie_dodaj': {
        const tekst = String(body.tekst || '').trim().slice(0, 300);
        if (!tekst || !/^\d{4}-\d{2}-\d{2}$/.test(body.dzien || '')) return res.status(400).json({ blad: 'Brak treści lub dnia' });
        const d = await ref.collection('zadania').add({ dzien: body.dzien, tekst, zrobione: false, utworzono: Date.now(), ...(body.od ? { od: String(body.od).slice(0, 80) } : {}) });
        if (body.wiadomosc) await oznaczWiadomosc(a, body.wiadomosc, 'ok').catch(() => {});
        return res.json({ id: d.id });
      }
      case 'zadanie_zmien': {
        if (String(body.id).startsWith('tabela-') && body.zrobione) {
          const u = await tabela.uzupelniona({ api: g.klient(await g.tokenDostepu(a, GOOGLE_CLIENT_SECRET.value().trim())), ref });
          if (!u.jest) return res.status(409).json({ blad: 'Najpierw uzupełnij swoją zakładkę w Tabeli KRAMM. Zadanie odhaczy się samo po zmianach.' });
        }
        const zm = {};
        if (body.zrobione !== undefined) zm.zrobione = !!body.zrobione;
        if (/^\d{4}-\d{2}-\d{2}$/.test(body.dzien || '')) zm.dzien = body.dzien;
        const zRef = ref.collection('zadania').doc(String(body.id));
        const przed = (await zRef.get()).data() || {};
        await zRef.update(zm);
        // zadanie zlecone przez inną dziewczynę zostało wykonane -> potwierdzenie dla zlecającej
        if (zm.zrobione && !przed.zrobione && przed.odEmail && przed.odEmail !== email) {
          const imie = a.nazwa || a.imie;
          if (przed.wiadomosc) await agentkaRef(przed.odEmail).collection('wyslane').doc(przed.wiadomosc).update({ stan: 'wykonane', odpowiedz: 'wykonane', wykonano: Date.now() }).catch(() => {});
          await agentkaRef(przed.odEmail).collection('wiadomosci').add({ od: email, odImie: imie, tekst: `Wykonane ✓ „${String(przed.tekst).slice(0, 140)}”`, czas: Date.now(), przeczytana: false, potwierdzenie: 'wykonane' }).catch(() => {});
          await wyslijPush(przed.odEmail, { tytul: `${imie}: zadanie wykonane ✓`, tresc: String(przed.tekst).slice(0, 140), url: './?wiadomosci=1', tag: 'wyk-' + body.id }).catch(() => {});
        }
        return res.json({ ok: true });
      }
      case 'zadanie_usun': {
        if (String(body.id).startsWith('tabela-')) {
          const u = await tabela.uzupelniona({ api: g.klient(await g.tokenDostepu(a, GOOGLE_CLIENT_SECRET.value().trim())), ref });
          if (!u.jest) return res.status(409).json({ blad: 'Tego zadania nie da się usunąć, dopóki nie uzupełnisz tabeli KRAMM.' });
        }
        await ref.collection('zadania').doc(String(body.id)).delete();
        return res.json({ ok: true });
      }
      case 'brief': {
        const b = !body.odswiez && await dzisiejszyBrief(email);
        return res.json({ brief: b || await zrobBrief(email) });
      }
      case 'komenda': {
        const stanRef = ref.collection('stan');
        const [oczD, rozD] = await Promise.all([stanRef.doc('oczekujace').get(), stanRef.doc('rozmowa').get()]);
        const ocz = oczD.exists && oczD.data().typ ? oczD.data() : null;
        const roz = rozD.exists && Date.now() - (rozD.data().czas || 0) < 15 * 60000 ? rozD.data().wpisy || [] : [];
        let b = await dzisiejszyBrief(email);
        const tekst = String(body.tekst || '').slice(0, 1000);
        if (/^(przygotuj|zrób|odśwież|zaktualizuj) (mi )?(brief|podsumowanie)/i.test(tekst.trim())) {
          b = await zrobBrief(email);
          return res.json({ mow: b.mowa, oczekuje: false, brief: b });
        }
        const w = await komendy.obsluz({ agentka: a, tekst, zadania: dz => zadaniaDnia(email, dz), zespol: await zespol(), wiadomosci: () => noweWiadomosci(email), stan: { oczekujace: ocz, rozmowa: roz, brief: b, ostatniaWiadomosc: rozD.exists && Date.now() - (rozD.data().czas || 0) < 15 * 60000 ? rozD.data().ostatniaWiadomosc || null : null, ostatniMail: rozD.exists && Date.now() - (rozD.data().czas || 0) < 15 * 60000 ? rozD.data().ostatniMail || null : null }, sekret: GOOGLE_CLIENT_SECRET.value().trim(), klucz: ANTHROPIC_API_KEY.value().trim() });
        const ostatniMail = w.wybranyMail || (rozD.exists && rozD.data().ostatniMail) || null;
        const ostatniaWiadomosc = w.ostatniaWiadomosc || (rozD.exists && rozD.data().ostatniaWiadomosc) || null;
        const zapisy = [stanRef.doc('rozmowa').set({ czas: Date.now(), ostatniMail, ostatniaWiadomosc, wpisy: [...roz, { rola: 'agentka', tekst }, { rola: 'asystentka', tekst: w.mow }].slice(-10) })];
        if (w.noweOczekujace === null) zapisy.push(stanRef.doc('oczekujace').set({ typ: null }));
        else if (w.noweOczekujace) zapisy.push(stanRef.doc('oczekujace').set({ ...w.noweOczekujace, czas: Date.now() }));
        if (w.zapisz) zapisy.push(ref.update(w.zapisz));
        if (w.wyslijWiadomosc) zapisy.push(wyslijDoAgentki(a, w.wyslijWiadomosc));
        (w.przeczytane || []).forEach(id => zapisy.push(oznaczWiadomosc(a, id)));
        if (w.noweZadanie) zapisy.push(ref.collection('zadania').add({ ...w.noweZadanie, zrobione: false, utworzono: Date.now() }));
        if (w.wyslanyWatek && b) {
          b.maile = (b.maile || []).filter(m => m.watek !== w.wyslanyWatek).map((m, i) => ({ ...m, nr: i + 1 }));
          zapisy.push(ref.collection('briefy').doc(b.data).update({ maile: b.maile }));
        }
        await Promise.all(zapisy);
        return res.json({ mow: w.mow, oczekuje: !!w.oczekuje, ekran: w.ekran || null, profil: w.zapisz ? profil({ ...a, ...w.zapisz }) : undefined, brief: w.wyslanyWatek ? b : undefined });
      }
      case 'wyloguj': {
        const m = String(req.get('authorization')).match(/^Bearer (.+)$/);
        await db.collection('sesje').doc(hash(m[1])).delete();
        return res.json({ ok: true });
      }
      default: return res.status(400).json({ blad: 'Nieznana akcja' });
    }
  } catch (e) {
    if (e.kod === 'polacz') {
      const email = await kto(req).catch(() => null);
      if (email) await agentkaRef(email).update({ polaczenie: 'wygaslo' }).catch(() => {});
      return res.status(401).json({ kod: 'polacz', blad: e.message });
    }
    logger.error('api', body.akcja, e);
    return res.status(e.status || 500).json({ blad: e.message || 'Błąd serwera' });
  }
});

// ---------- poranny brief: co 5 minut sprawdza, komu pora go wysłać ----------
exports.poranek = onSchedule({ region: REGION, schedule: 'every 5 minutes', timeZone: czas.STREFA, secrets: SEKRETY, timeoutSeconds: 540, memory: '512MiB' }, async () => {
  const dzis = czas.dzien(), teraz = czas.godzina(), weekend = czas.czyWeekend();
  const naMinuty = h => +h.slice(0, 2) * 60 + +h.slice(3, 5);
  const wszystkie = await db.collection('agentki').get();
  const godzinaTeraz = +teraz.slice(0, 2);
  const piatek = new Date(dzis + 'T12:00:00Z').getUTCDay() === 5;
  for (const doc of wszystkie.docs) {
    const a = doc.data();
    // po północy: niewykonane zadania z wczoraj przechodzą na dziś
    if (a.przeniesiono !== dzis && (a.refresh || a.imie)) {
      await przeniesZalegle(doc.id).catch(e => logger.warn('przenies', doc.id, e.message));
      await doc.ref.update({ przeniesiono: dzis }).catch(() => {});
    }
    // piątek 15-18: co godzinę przypomnienie o Tabeli KRAMM, dopóki zakładka się nie zmieni
    if (piatek && a.refresh && tabela.PRZYPOMNIENIA[godzinaTeraz]) {
      try {
        const sRef = doc.ref.collection('stan').doc('tabela');
        const st = (await sRef.get()).data();
        if (st && st.dzien === dzis && !st.uzupelniona && st.ostatniaGodzina !== godzinaTeraz) {
          await sRef.update({ ostatniaGodzina: godzinaTeraz });
          const u = await tabela.uzupelniona({ api: g.klient(await g.tokenDostepu(a, GOOGLE_CLIENT_SECRET.value().trim())), ref: doc.ref });
          if (u.jest) await wyslijPush(a.email, { tytul: 'Tabela KRAMM', tresc: 'Dziękuję! Tabela uzupełniona, miłego weekendu 🎉', url: './' });
          else await wyslijPush(a.email, { tytul: 'Tabela KRAMM', tresc: tabela.PRZYPOMNIENIA[godzinaTeraz], url: './' });
        }
      } catch (e) { logger.error('tabela', a.email, e.message); }
    }
    const godz = a.godzina || DOMYSLNA_GODZINA;
    if (a.ostatniBrief === dzis || (a.dniRobocze !== false && weekend) || !a.refresh) continue;
    const roznica = naMinuty(teraz) - naMinuty(godz);
    if (roznica < 0 || roznica > 120) continue;
    await doc.ref.update({ ostatniBrief: dzis });          // blokada przed podwójnym wysłaniem
    try {
      const b = await zrobBrief(a.email);
      const piatek = (b.tabela && b.tabela.zadania || []).some(t => t.startsWith('Uzupełnij tabelę'));
      await wyslijPush(a.email, { tytul: `Dzień dobry, ${a.imie}`, tresc: (piatek ? 'Piątek: uzupełnij tabelę KRAMM. ' : '') + podsumowanie(b), url: './?brief=1' });
    } catch (e) {
      logger.error('poranek', a.email, e);
      if (e.kod === 'polacz') {
        await doc.ref.update({ polaczenie: 'wygaslo' });
        await wyslijPush(a.email, { tytul: 'Asystentka KRAMM', tresc: 'Zaloguj się ponownie, żeby dostać poranny brief.', url: './' }).catch(() => {});
      }
    }
  }
});

// ---------- czujka: pilne maile i nowe leady w ciągu dnia (dni robocze 7-20) ----------
exports.czujka = onSchedule({ region: REGION, schedule: 'every 15 minutes', timeZone: czas.STREFA, secrets: SEKRETY, timeoutSeconds: 300, memory: '512MiB' }, async () => {
  const h = +czas.godzina().slice(0, 2);
  if (czas.czyWeekend() || h < 7 || h >= 20) return;
  const wszystkie = await db.collection('agentki').get();
  for (const doc of wszystkie.docs) {
    const a = doc.data();
    if (!a.refresh || !(a.push || []).filter(dobraSub).length || (a.czujkaMaile === false && a.czujkaLeady === false)) continue;
    try {
      const api = g.klient(await g.tokenDostepu(a, GOOGLE_CLIENT_SECRET.value().trim()));
      const sRef = doc.ref.collection('stan').doc('czujka');
      const st = (await sRef.get()).data() || {};
      const nowy = {};
      if (a.czujkaMaile !== false) {
        const m = await czujka.pilneMaile({ api, agentka: a, znane: st.watki, klucz: ANTHROPIC_API_KEY.value().trim() });
        nowy.watki = m.znane;
        for (const x of m.pilne.slice(0, 3)) await wyslijPush(a.email, { tytul: `Pilny mail: ${x.od}`, tresc: `${x.temat} - ${x.powod}`, url: './', tag: 'mail-' + x.id });
      }
      if (a.czujkaLeady !== false && (a.arkusze || []).length) {
        const l = await czujka.noweLeady({ api, arkusze: a.arkusze, stan: st.leady });
        nowy.leady = l.stan;
        for (const x of l.wynik) await wyslijPush(a.email, { tytul: x.ile === 1 ? `Nowy lead: ${x.arkusz}` : `${x.ile} nowe leady: ${x.arkusz}`, tresc: x.opis || 'Sprawdź arkusz', url: './', tag: 'lead-' + x.arkusz });
      }
      await sRef.set({ ...st, ...nowy, czas: Date.now() });
    } catch (e) { logger.warn('czujka', a.email, e.message); }
  }
});

// ---------- Saldeo: co godzinę w dni robocze 8-19 sprawdza wyciągi (tylko odczyt) ----------
exports.saldeoSync = onSchedule({ region: REGION, schedule: '7 8-19 * * 1-5', timeZone: czas.STREFA, secrets: SEKRETY, timeoutSeconds: 300, memory: '512MiB' }, async () => {
  const powiadom = async (tytul, tresc) => { for (const e of finanse.FINANSE) await wyslijPush(e, { tytul, tresc: tresc || 'Szczegóły w zakładce Finanse', url: './?finanse=1', tag: 'saldeo-' + Date.now() }).catch(() => {}); };
  try { await saldeo.synchronizuj(db, finanse.col, powiadom, m => finanse.pozycje(db, m)); } catch (e) { logger.warn('saldeo', e.message); }
  try { await bank.alarm(db, finanse.col, powiadom); } catch (e) { logger.warn('saldeo alarm', e.message); }
});

// ---------- import z arkusza „Zestawienia NAJMY” (konto Magdy, tylko odczyt) ----------
async function importujNajmy() {
  const a = (await db.collection('agentki').doc(finanse.PODAJE_ZYSK[0]).get()).data();
  if (!a || !a.refresh) { await db.collection('ustawienia').doc('najmy').set({ ostatnia: Date.now(), blad: 'Magda musi być zalogowana w Asystentce' }, { merge: true }); throw new Error('Magda musi być zalogowana w Asystentce'); }
  const st = db.collection('ustawienia').doc('najmy');
  try { const w = await najmy.importuj(db, g.klient(await g.tokenDostepu(a, GOOGLE_CLIENT_SECRET.value().trim())), finanse.col); await st.set({ ostatnia: Date.now(), blad: null, miesiecy: w.miesiace.length }); return w; }
  catch (e) { await st.set({ ostatnia: Date.now(), blad: String(e.message).slice(0, 200) }, { merge: true }); throw e; }
}
exports.najmySync = onSchedule({ region: REGION, schedule: '23 6 * * *', timeZone: czas.STREFA, secrets: SEKRETY, timeoutSeconds: 120 }, async () => {
  try { await importujNajmy(); } catch (e) { logger.warn('najmy', e.message); }
});

// ---------- Trello: co 15 minut w dni robocze 7-20 (nowe karty i zrobione) ----------
exports.trelloSync = onSchedule({ region: REGION, schedule: '*/15 7-20 * * 1-5', timeZone: czas.STREFA, secrets: SEKRETY, timeoutSeconds: 120 }, async () => {
  try { await trello.synchronizuj(db, (e, w) => wyslijPush(e, w).catch(() => {})); } catch (e) { logger.warn('trello', e.message); }
});

exports._test = { podsumowanie };
