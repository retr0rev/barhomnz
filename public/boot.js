// Set language + direction before the app bundle loads so the first
// paint is already mirrored. Arabic is the default; an explicit English
// choice in localStorage is respected. Keep the key in sync with
// src/i18n/index.tsx.
(function () {
  try {
    var stored = window.localStorage.getItem('barhomnz-lang');
    var lang = stored === 'en' ? 'en' : 'ar';
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  } catch (error) {
    // Ignore: the document already defaults to Arabic/RTL.
  }
})();
