// Set language, direction and theme before the app bundle loads so the
// first paint is already mirrored and themed. Arabic is the default; an
// explicit English choice in localStorage is respected. Keep the keys in
// sync with src/i18n/index.tsx and src/lib/themes.ts.
(function () {
  try {
    var stored = window.localStorage.getItem('barhomnz-lang');
    var lang = stored === 'en' ? 'en' : 'ar';
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  } catch (error) {
    // Ignore: the document already defaults to Arabic/RTL.
  }
  try {
    var themeIds = ['forest-mist', 'dune', 'oasis', 'damask', 'slate'];
    var storedId = window.localStorage.getItem('barhomnz-theme-id');
    var themeId = themeIds.indexOf(storedId) >= 0 ? storedId : 'forest-mist';
    var storedMode = window.localStorage.getItem('barhomnz-theme-mode');
    var legacy = window.localStorage.getItem('barhomnz-theme');
    var mode =
      storedMode === 'light' || storedMode === 'dark' || storedMode === 'system'
        ? storedMode
        : legacy === 'dark'
          ? 'dark'
          : 'light';
    var dark = mode === 'dark';
    if (mode === 'system') {
      dark = false;
      try {
        dark = !!(
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-color-scheme: dark)').matches
        );
      } catch (mediaError) {
        dark = false;
      }
    }
    document.documentElement.dataset.theme = themeId;
    document.documentElement.classList.toggle('dark', dark);
    // Keep the legacy resolved key in sync for older code paths.
    window.localStorage.setItem('barhomnz-theme', dark ? 'dark' : 'light');
  } catch (error) {
    // Ignore: the stylesheet defaults to the Forest Mist light theme.
  }
})();
