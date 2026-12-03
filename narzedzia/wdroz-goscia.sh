#!/bin/bash
# Pierwsze uruchomienie aplikacji gościa KRAMM Apartments. Uruchom w Google Cloud Shell (shell.cloud.google.com):
#   git clone https://github.com/magdalenap-kramm/kramm-notatka && cd kramm-notatka && bash narzedzia/wdroz-goscia.sh
# Później aplikacja wgrywa się sama po każdej zmianie w folderach gosc/ i gosc-funkcje/ (GitHub Actions).
# Żeby podmienić zapisane klucze: ZMIEN_SEKRETY=1 bash narzedzia/wdroz-goscia.sh
set -e
PROJEKT=calm-metric-514918-h8
STRONA=kramm-gosc
FB="npx -y firebase-tools@latest"

echo "== Projekt $PROJEKT"
gcloud config set project "$PROJEKT" >/dev/null

sekret_jest() { gcloud secrets describe "$1" >/dev/null 2>&1; }
ustaw_sekret() {
  if sekret_jest "$1"; then printf '%s' "$2" | gcloud secrets versions add "$1" --data-file=- >/dev/null
  else printf '%s' "$2" | gcloud secrets create "$1" --replication-policy=automatic --data-file=- >/dev/null; fi
}
zapytaj_sekret() {
  if sekret_jest "$1" && [ -z "$ZMIEN_SEKRETY" ]; then echo "   $1: jest (pomijam)"; return; fi
  read -r -s -p "   Wklej $2 i naciśnij Enter: " W; echo
  [ -n "$W" ] || { echo "Pusto - przerywam."; exit 1; }
  ustaw_sekret "$1" "$W"; echo "   $1: zapisany"
}

echo "== Klucze (wklejane niewidocznie, nie trafiają do repozytorium)"
echo "   Wpisz demo zamiast kluczy Hotres lub SMSAPI, jeśli chcesz najpierw przetestować aplikację na przykładowych danych."
zapytaj_sekret HOTRES_AUTH "Kod Auth z Hotres (Konfiguracja -> Serwis -> API)"
zapytaj_sekret HOTRES_APIKEY "Klucz API z Hotres (to samo miejsce)"
zapytaj_sekret SMSAPI_TOKEN "token SMSAPI (Hotres -> Ustawienia -> Powiadomienia, pole Token / ApiKey przy SmsAPI)"
zapytaj_sekret GOSC_PANEL_HASLO "hasło do panelu Sylwii (wymyśl, min. 12 znaków)"
if ! sekret_jest GOSC_SESJA; then ustaw_sekret GOSC_SESJA "$(openssl rand -hex 32)"; echo "   GOSC_SESJA: wygenerowany"; fi
sekret_jest ANTHROPIC_API_KEY || zapytaj_sekret ANTHROPIC_API_KEY "klucz API Claude (console.anthropic.com -> API keys)"

echo "== Logowanie Firebase"
if ! $FB projects:list >/dev/null 2>&1; then $FB login --no-localhost; fi

echo "== Strona $STRONA.web.app"
if ! $FB hosting:sites:get "$STRONA" --project "$PROJEKT" >/dev/null 2>&1; then
  $FB hosting:sites:create "$STRONA" --project "$PROJEKT" || { echo "Nazwa $STRONA jest zajęta. Zmień STRONA w tym skrypcie i w .firebaserc."; exit 1; }
fi

echo "== Instaluję i testuję funkcje"
(cd gosc-funkcje && npm install --no-audit --no-fund && node test.js)

echo "== Wdrażam"
$FB deploy --only functions:gosc,hosting:gosc,firestore:rules --project "$PROJEKT" --force

echo
echo "Gotowe."
echo "Aplikacja gościa: https://$STRONA.web.app"
echo "Panel Sylwii:     https://$STRONA.web.app/panel.html"
