// Zasady KRAMM Apartments wspólne dla wszystkich apartamentów.
// Zmiany cen i godzin wprowadzaj tutaj - korzystają z nich czat i strona gościa.

module.exports = {
  zameldowanie: "16:00",
  wymeldowanie: "11:00",
  wymeldowaniePozne: "12:00",
  cennik: [
    { nazwa: "Sprzątanie w trakcie pobytu", cena: "150 zł netto" },
    { nazwa: "Dodatkowa pościel lub ręcznik", cena: "50 zł za osobę" },
    { nazwa: "Łóżeczko dla dziecka", cena: "100 zł za pobyt" },
    { nazwa: "Zwierzę (w wybranych apartamentach)", cena: "100 zł za dobę" },
  ],
  bagaz: "Nie przechowujemy bagażu w apartamencie. Najbliższa przechowalnia jest na Dworcu Głównym PKP w Poznaniu.",
  anulacje: "Rezerwację można anulować bezpłatnie do 30 dni przed przyjazdem oraz w ciągu 24 godzin od jej złożenia. Później anulacja jest płatna w 100%. Zmiany terminów potwierdza Sylwia.",
  wsparcie: "Nie jesteśmy hotelem z całodobową recepcją. Po 20:00 nie mamy wsparcia telefonicznego - pisz w czacie, odpowiemy najszybciej, jak się da.",
  awaria: "W sytuacji zagrożenia zdrowia lub życia dzwoń pod 112.",
  opiekunka: "Sylwia",
  // odmiana imienia: komu? czego? (Sylwii) i z kim? (z Sylwią)
  opiekunkaDo: "Sylwii",
  opiekunkaZ: "Sylwią",
};
