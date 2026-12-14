// Import z arkusza „Zestawienia NAJMY” (Magda) do Finansów Dominiki.
// Wpływ = przychód KRAMM z najmu (długi: „Przychody netto”, krótki: „zysk netto kramm”).
// Pensje działu najmu nie są tu odejmowane - Dominika płaci je jako wydatki, więc import zysku liczyłby je dwa razy.
// Koszty i zysk działu zapisujemy osobno, tylko do podglądu rentowności.
const ARKUSZ = '1YFbc-wnaUEETdcIrr0uD-JpUyu46683o_TKnD-8Ldj0';
const MIESIACE = ['styczeń', 'luty', 'marzec', 'kwiecień', 'maj', 'czerwiec', 'lipiec', 'sierpień', 'wrzesień', 'październik', 'listopad', 'grudzień'];
const KAT = { dlugi: 'Przychód - najem długi', krotki: 'Przychód - najem krótki' };

const liczba = v => { const s = String(v ?? '').replace(/\s|zł| /g, '').replace(',', '.'); return s === '' || isNaN(+s) ? null : Math.round(+s * 100) / 100; };

// wiersze arkusza -> { 'YYYY-MM': { przychod, koszty, zysk } } od pierwszego znacznika roku
function parsuj(wiersze, kol) {
  const out = {}; let rok = null;
  for (const w of wiersze) {
    const znak = [w[0], w[1]].map(x => String(x || '').trim()).find(x => /^20\d\d$/.test(x));
    if (znak) { rok = znak; continue; }
    if (!rok) continue;
    const i = MIESIACE.indexOf(String(w[1] || '').trim().toLowerCase()); if (i < 0) continue;
    const przychod = liczba(w[kol.przychod]); if (przychod === null) continue;
    out[`${rok}-${String(i + 1).padStart(2, '0')}`] = { przychod, koszty: liczba(w[kol.koszty]) || 0, zysk: liczba(w[kol.zysk]) || 0 };
  }
  return out;
}

async function importuj(db, api, col) {
  const pobierz = async zakl => (await api(`https://sheets.googleapis.com/v4/spreadsheets/${ARKUSZ}/values/${encodeURIComponent(`'${zakl}'!A1:Q200`)}`)).values || [];
  const dane = {
    dlugi: parsuj(await pobierz('Długoterminowy'), { przychod: 3, koszty: 15, zysk: 16 }),
    krotki: parsuj(await pobierz('Krótkoterminowy'), { przychod: 3, koszty: 10, zysk: 11 }),
  };
  const miesiace = [...new Set([...Object.keys(dane.dlugi), ...Object.keys(dane.krotki)])].sort();
  for (const m of miesiace) {
    const ost = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).getUTCDate();
    for (const typ of ['dlugi', 'krotki']) {
      const d = dane[typ][m]; if (!d) continue;
      await col(db).doc(`najmy-${typ}-${m}`).set({ miesiac: m, typ: 'wplyw', kategoria: KAT[typ], nazwa: `${KAT[typ]} - ${MIESIACE[+m.slice(5) - 1]}`, kwota: d.przychod, termin: `${m}-${ost}`, status: 'wplynelo', zrodlo: 'arkusz', czas: Date.now() });
      // miesiąc zamknięty w arkuszu zastępuje wpisy Magdy z 15. i końca miesiąca
      for (const p of ['a', 'b']) await col(db).doc(`zysk-${typ}-${m}-${p}`).delete().catch(() => {});
    }
    const dl = dane.dlugi[m] || { przychod: 0, koszty: 0, zysk: 0 }, kr = dane.krotki[m] || { przychod: 0, koszty: 0, zysk: 0 };
    await db.collection('finanse_dzial').doc(m).set({ dzialNajmu: { przychod: dl.przychod + kr.przychod, koszty: Math.round((dl.koszty + kr.koszty) * 100) / 100, zysk: Math.round((dl.zysk + kr.zysk) * 100) / 100, zyskDlugi: dl.zysk, zyskKrotki: kr.zysk } }, { merge: true });
  }
  return { miesiace };
}

module.exports = { ARKUSZ, parsuj, importuj, KAT };
