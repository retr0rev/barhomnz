// Set language + direction before the app bundle loads so the first
// paint is already mirrored. Keep the key in sync with src/i18n/index.tsx.
(function () {
  try {
    var lang = window.localStorage.getItem('barhomnz-lang') === 'ar' ? 'ar' : 'en';
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  } catch (error) {
    // Ignore: defaults in the html element already say en/ltr.
  }
})();
