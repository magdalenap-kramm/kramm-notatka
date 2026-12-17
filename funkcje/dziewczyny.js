// Ile każda z dziewczyn przynosi firmie - szacunek z „Tabeli Dziewczyny Kramm” (umowy i prowizje)
// i z wypłat w Finansach (kategoria „Pracownicy i zlecenia”, po imieniu w nazwie).
const tabela = require('./tabela');

const bezPl = t => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l').trim();
const liczba = t => { const s = String(t || '').replace(/[\s\u00a0]|zł|pln/gi, '').replace(',', '.'); const n = parseFloat(s); return isNaN(n) ? null : n; };

// przychód dla KRAMM z umowy: "2,7%" od ceny, "1,5 czynszu" dla najmu, albo kwota w zł
function przychod(cena, umowa) {
  const c = liczba(cena), u = String(umowa || '').toLowerCase();
  if (/%/.test(u)) { const p = liczba(u.replace('%', '')); return c && p ? Math.round(c * p / 100) : null; }
  if (/czynsz/.test(u)) { const x = liczba(u.replace(/czynsz\w*/, '')) || 1; return c ? Math.round(c * x) : null; }
  const k = liczba(u); return k && k > 50 ? Math.round(k) : null;
}

async function policz(api, rok, wyplaty) {
  const zakl = await tabela.zakladki(api);
  const wynik = [];
  for (const z of zakl) {
    const w = (await api(`https://sheets.googleapis.com/v4/spreadsheets/${tabela.TABELA_ID}/values/${encodeURIComponent(`'${z}'!A1:N300`)}`)).values || [];
    const iNag = w.findIndex(r => r.some(x => /osoba prowadz/i.test(x || '')));
    if (iNag < 0) continue;
    const nag = w[iNag].map(x => bezPl(x));
    const k = re => nag.findIndex(n => re.test(n));
    const cCena = k(/^cena/), cUm = k(/przychod/), cSt = k(/^status/), cData = k(/ostatniej zmiany/), cRodz = k(/^rodzaj/);
    const o = { imie: z.trim(), zrealizowane: 0, przychod: 0, bezKwoty: 0, wToku: 0, potencjal: 0, sprzedaz: 0, najem: 0 };
    for (const r of w.slice(iNag + 1)) {
      const st = bezPl(r[cSt]); if (!st) continue;
      const p = przychod(r[cCena], r[cUm]);
      if (st.startsWith('zrealiz')) {
        const d = tabela.data(r[cData]);
        if (d && d.slice(0, 4) !== String(rok)) continue;
        o.zrealizowane++; if (p) o.przychod += p; else o.bezKwoty++;
        if (/najem/.test(bezPl(r[cRodz]))) o.najem++; else o.sprzedaz++;
      } else if (st.startsWith('w toku')) { o.wToku++; if (p) o.potencjal += p; }
    }
    const tz = bezPl(z).split(/[^a-z]+/).filter(Boolean);
    o.koszt = Math.round(wyplaty.filter(x => { const tp = bezPl(x.nazwa).split(/[^a-z]+/).filter(Boolean); return tz.every(t => tp.some(q => q.startsWith(t))); }).reduce((a, x) => a + (+x.kwota || 0), 0));
    o.zysk = o.przychod - o.koszt;
    if (o.zrealizowane || o.wToku || o.koszt) wynik.push(o);
  }
  return wynik.sort((a, b) => b.zysk - a.zysk);
}

module.exports = { policz, przychod };
