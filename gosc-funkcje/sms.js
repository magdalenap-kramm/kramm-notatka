// Wysyłka SMS. Tryb "smsapi" korzysta z konta SMSAPI.pl (token z panelu SMSAPI,
// ten sam, który jest wpisany w Hotres -> Ustawienia -> Powiadomienia).
// Tryb "console" wypisuje treść w konsoli serwera - do testów bez kosztów.

const MODE = () => (process.env.SMSAPI_TOKEN || "demo") === "demo" ? "console" : "smsapi";

async function sendSms(to, message, from) {
  to = String(to || "").replace(/\D/g, "");
  if (!to) throw new Error("Brak numeru telefonu");
  if (MODE() === "console") {
    console.log(`[SMS do ${to}] ${message}`);
    return { ok: true, mode: "console" };
  }
  
  const body = new URLSearchParams({ to, message, format: "json", encoding: "utf-8" });
  if (from) body.set("from", from);
  const res = await fetch("https://api.smsapi.pl/sms.do", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.SMSAPI_TOKEN || ""}` },
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(`SMSAPI: ${data.message || res.status}`);
  return { ok: true, mode: "smsapi" };
}

module.exports = { sendSms, mode: MODE };
