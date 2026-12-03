// Asystentka czatu. Najpierw stałe reguły (działają zawsze i nic nie kosztują),
// a jeśli ustawiony jest ANTHROPIC_API_KEY, pytania spoza reguł trafiają do modelu Claude.
// Kody dostępu nigdy nie są wysyłane do modelu - gość widzi je tylko w zakładce Dostęp.

const Z = require("./zasady");

const norm = s => String(s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/ł/g, "l");

// h = powód przekazania do Sylwii (jeśli reguła wymaga jej decyzji)
function rules(card) {
  const park = card.parking || {};
  return [
    { k: ["sylwi", "czlowiek", "konsultant", "zadzwon", "telefon do", "porozmawiac"], h: "prośba o kontakt",
      a: `Przekazuję rozmowę ${Z.opiekunkaDo}. Odpowie tutaj w czacie.` },
    { k: ["awari", "nie dziala", "zepsu", "cieknie", "zalal", "brak pradu", "brak wody", "ogrzewan", "zimno w"], h: "awaria",
      a: `Przekazuję zgłoszenie ${Z.opiekunkaDo}, ona umówi naprawę i odezwie się tutaj. ${Z.awaria}` },
    { k: ["anul", "odwol", "zmien termin", "zmiana termin", "przeloz", "przedluz pobyt", "dodatkowa noc"], h: "zmiana rezerwacji",
      a: `${Z.anulacje} Przekazuję Twoją wiadomość ${Z.opiekunkaDo}.` },
    { k: ["wymeld", "check-out", "checkout", "wyjazd", "pozniej wyjsc", "do ktorej"], h: /12|pozn|przedluz|dluzej/,
      a: `Wymeldowanie do ${Z.wymeldowanie}. Do ${Z.wymeldowaniePozne} można zostać bez dopłaty, ale wymaga to potwierdzenia ${Z.opiekunkaDo}.${card.wymeldowanie ? " " + card.wymeldowanie : ""}` },
    { k: ["zameld", "check-in", "checkin", "przyjazd", "o ktorej moge", "wczesniej"], h: /wczesniej/,
      a: `Zameldowanie od ${Z.zameldowanie}. Jeśli apartament będzie wcześniej gotowy, damy znać tutaj. Wejście jest samodzielne - instrukcja i kody są w zakładce Dostęp.` },
    { k: ["kod", "klucz", "skrzynk", "domofon", "wejsc", "drzwi"],
      a: "Kody do drzwi i skrzynki na klucze są w zakładce Dostęp. Pojawiają się w dniu przyjazdu." },
    { k: ["parking", "parkow", "samochod", "auto ", "pilot", "hala", "garaz"],
      a: park.opis || "Przy tym apartamencie nie ma własnego parkingu. Najbliższe miejsca są na ulicy lub obok budynku." },
    { k: ["wifi", "wi-fi", "internet", "haslo"],
      a: card.wifi && card.wifi.siec ? `Sieć: ${card.wifi.siec}, hasło: ${card.wifi.haslo}` : "Nazwa sieci i hasło są na karcie przy routerze w apartamencie." },
    { k: ["bagaz", "walizk", "przechow"], a: Z.bagaz },
    { k: ["pies", "psa", "kot", "zwierz"], h: card.zwierzeta ? null : "zwierzę",
      a: card.zwierzeta ? "W tym apartamencie zwierzęta są mile widziane, dopłata 100 zł za dobę." : `Ten apartament nie przyjmuje zwierząt. Przekazuję pytanie ${Z.opiekunkaDo} - sprawdzi inne możliwości.` },
    { k: ["sprzatan", "recznik", "posciel", "lozeczk", "cennik", "dodatk", "ile kosztuje"], h: /zamaw|chce|poprosz|prosze|potrzebuj/,
      a: Z.cennik.map(c => `${c.nazwa}: ${c.cena}`).join("\n") + "\nJeśli chcesz coś zamówić, napisz - przekażę Sylwii." },
    { k: ["adres", "gdzie jest", "jak dojechac", "dojazd"],
      a: card.adres ? `Adres: ${card.adres}.` : "Adres znajdziesz w zakładce Pobyt." },
    { k: ["smiec", "smietnik", "odpady"], a: card.uwagi || "Informację o śmietniku przekaże Sylwia." },
  ];
}

function ruleAnswer(text, card) {
  const n = norm(text);
  for (const r of rules(card)) {
    if (!r.k.some(k => n.includes(norm(k)))) continue;
    let handover = null;
    if (typeof r.h === "string") handover = r.h;
    else if (r.h instanceof RegExp && r.h.test(n)) handover = "prośba wymagająca potwierdzenia";
    return { text: r.a, handover };
  }
  return null;
}

async function aiAnswer(text, card, history) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return null;
  const safeCard = { ...card, kodSkrzynki: undefined };
  const system = `Jesteś asystentką gości KRAMM Apartments w Poznaniu. Odpowiadasz krótko (1-3 zdania), uprzejmie, w języku gościa.
Korzystaj wyłącznie z poniższych zasad i karty apartamentu. Nie wymyślaj faktów, cen ani godzin.
Nigdy nie podawaj kodów dostępu - kieruj do zakładki Dostęp.
Jeśli sprawa wymaga decyzji człowieka (zmiana terminu, późne wymeldowanie, wcześniejsze zameldowanie, awaria, reklamacja, zamówienie dodatku, coś czego nie ma w danych), ustaw handover.
Odpowiedz wyłącznie JSON: {"text": "...", "handover": null lub krótki powód}.
ZASADY: ${JSON.stringify(Z)}
KARTA APARTAMENTU: ${JSON.stringify(safeCard)}`;
  const messages = history.slice(-8).filter(m => m.who === "guest" || m.who === "bot")
    .map(m => ({ role: m.who === "guest" ? "user" : "assistant", content: m.text }));
  if (!messages.length || messages[messages.length - 1].content !== text) messages.push({ role: "user", content: text });
  while (messages.length && messages[0].role !== "user") messages.shift();
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || "claude-haiku-5-5", max_tokens: 400, system, messages }),
    });
    const data = await res.json();
    const raw = (data.content || []).map(c => c.text || "").join("");
    const json = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    if (!json.text) return null;
    return { text: String(json.text).slice(0, 1200), handover: json.handover ? String(json.handover).slice(0, 80) : null };
  } catch (e) {
    console.error("AI:", e.message);
    return null;
  }
}

async function answer(text, card, history = []) {
  return ruleAnswer(text, card)
    || (await aiAnswer(text, card, history))
    || { text: `Nie mam pewnej odpowiedzi, więc przekazuję pytanie ${Z.opiekunkaDo}. Odpowie tutaj w czacie.`, handover: "pytanie bez odpowiedzi" };
}

module.exports = { answer, ruleAnswer };
