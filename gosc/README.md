# Aplikacja gościa KRAMM Apartments

Adres dla gości: https://kramm-gosc.web.app - panel Sylwii: https://kramm-gosc.web.app/panel.html

- **Weryfikacja:** gość podaje numer rezerwacji (z Hotres, Booking.com lub Airbnb) i nazwisko, potem wpisuje 6-cyfrowy kod z SMS-a wysłanego na numer z rezerwacji.
- **Kody dostępu:** kod do drzwi pochodzi z rezerwacji w Hotres (kod klucza przy pokoju). Widać go od północy w dniu przyjazdu do 12:00 w dniu wyjazdu.
- **Czat:** asystentka odpowiada na typowe pytania (`gosc-funkcje/bot.js`, zasady i cennik w `gosc-funkcje/zasady.js`). Późne wymeldowanie, zmiany terminu, awarie i zamówienia przekazuje Sylwii - ona dostaje SMS i odpisuje w panelu.
- **Panel Sylwii:** rozmowy, karty apartamentów (adres, wejście, parking, Wi-Fi - zapisane w bazie, nie w repozytorium) i ustawienia (telefon do powiadomień, WhatsApp dla gości, nadawca SMS).

## Pierwsze uruchomienie

1. shell.cloud.google.com i wklej:
   ```
   git clone https://github.com/magdalenap-kramm/kramm-notatka && cd kramm-notatka && bash narzedzia/wdroz-goscia.sh
   ```
   Skrypt zapyta niewidocznie o: Kod Auth i Klucz API z Hotres (Konfiguracja -> Serwis -> API), token SMSAPI (Hotres -> Ustawienia -> Powiadomienia) i hasło do panelu Sylwii. Zamiast kluczy Hotres i SMSAPI można wpisać `demo`, żeby najpierw przetestować aplikację na przykładowych rezerwacjach (numer 1001, nazwisko Nowak - kod SMS pokaże się na ekranie). Klucze podmienia się poleceniem `ZMIEN_SEKRETY=1 bash narzedzia/wdroz-goscia.sh`.
2. W panelu Sylwii -> Ustawienia wpisz telefon Sylwii i WhatsApp, a w Apartamenty dodaj karty apartamentów (pokój wybiera się z listy pokoi Hotres).
3. W Hotres (Szablony wiadomości) dodaj link https://kramm-gosc.web.app do potwierdzenia rezerwacji i do SMS-a w dniu przyjazdu.

Kolejne zmiany w `gosc/` i `gosc-funkcje/` wgrywają się same po wypchnięciu na GitHub.

## Limity i bezpieczeństwo

- Klucz API Hotres jest wspólny z innymi usługami, a Hotres przyjmuje 120 zapytań na godzinę. Aplikacja bierze najwyżej 60, listę nadchodzących pobytów odświeża co 15 minut i trzyma wyniki w Firestore.
- Klucze są w Secret Manager, nie w repozytorium (repozytorium jest publiczne). Karty apartamentów z hasłami Wi-Fi są w Firestore.
- Kod SMS ważny 10 minut, max 5 prób; sesja gościa wygasa 2 dni po wyjeździe. Rozmowy usuwane 60 dni po wyjeździe.

## Testy
`cd gosc-funkcje && npm install && npm test` - cała ścieżka gościa i panelu na atrapie bazy i danych demo.
