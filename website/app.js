/* Barhomnz landing page — bilingual toggle, gallery, latest release link */
(function () {
  'use strict';

  var STORAGE_KEY = 'barhomnz-site-lang';
  var DEFAULT_LANG = 'ar';
  var state = { lang: DEFAULT_LANG, activeShot: 0 };

  function readLang() {
    try {
      var query = new URLSearchParams(window.location.search).get('lang');
      if (query === 'en' || query === 'ar') return query;
      var stored = window.localStorage.getItem(STORAGE_KEY);
      if (stored === 'en' || stored === 'ar') return stored;
    } catch (err) {
      /* storage or URLSearchParams unavailable */
    }
    return DEFAULT_LANG;
  }

  function saveLang(lang) {
    try {
      window.localStorage.setItem(STORAGE_KEY, lang);
    } catch (err) {
      /* ignore private mode */
    }
  }

  function syncAttributes(lang) {
    var prefix = 'data-' + lang + '-';
    var allowed = { 'aria-label': true, alt: true, title: true, placeholder: true, content: true };
    var all = document.querySelectorAll('*');
    for (var i = 0; i < all.length; i += 1) {
      var el = all[i];
      for (var j = 0; j < el.attributes.length; j += 1) {
        var name = el.attributes[j].name;
        if (name.indexOf(prefix) !== 0) continue;
        var target = name.slice(prefix.length);
        if (!allowed[target] && target.indexOf('aria-') !== 0) continue;
        el.setAttribute(target, el.getAttribute(name));
      }
    }
  }

  function syncText(lang) {
    var nodes = document.querySelectorAll('[data-ar][data-en]');
    for (var i = 0; i < nodes.length; i += 1) {
      var el = nodes[i];
      if (el.tagName === 'META') {
        el.setAttribute('content', el.getAttribute('data-' + lang) || '');
        continue;
      }
      el.textContent = el.getAttribute('data-' + lang) || '';
    }
    var metas = document.querySelectorAll('meta[data-ar][data-en]');
    for (var m = 0; m < metas.length; m += 1) {
      var meta = metas[m];
      if (meta.hasAttribute('content')) {
        meta.setAttribute('content', meta.getAttribute('data-' + lang) || meta.getAttribute('content'));
      }
    }
    var title = document.querySelector('title[data-ar][data-en]');
    if (title) {
      document.title = title.getAttribute('data-' + lang) || document.title;
    }
  }

  function updateGallery(lang) {
    var thumbs = document.querySelectorAll('.thumb');
    if (!thumbs.length) return;
    var active = thumbs[state.activeShot] || thumbs[0];
    var image = document.getElementById('gallery-image');
    var caption = document.getElementById('gallery-caption');
    if (image && active) {
      image.src = active.getAttribute('data-shot') || image.getAttribute('src');
      image.alt = active.getAttribute('data-' + lang + '-alt') || image.alt;
    }
    if (caption && active) {
      caption.textContent =
        active.getAttribute('data-' + lang + '-caption') || caption.textContent;
    }
  }

  function applyLanguage(lang, persist) {
    var next = lang === 'en' ? 'en' : 'ar';
    state.lang = next;
    var root = document.documentElement;
    root.setAttribute('lang', next);
    root.setAttribute('dir', next === 'ar' ? 'rtl' : 'ltr');

    syncText(next);
    syncAttributes(next);
    updateGallery(next);

    if (persist) saveLang(next);

    var toggle = document.getElementById('lang-toggle');
    if (toggle) {
      toggle.setAttribute('aria-pressed', next === 'en' ? 'true' : 'false');
    }
  }

  function initLanguage() {
    var initial = readLang();
    applyLanguage(initial, false);
    var toggle = document.getElementById('lang-toggle');
    if (toggle) {
      toggle.addEventListener('click', function () {
        applyLanguage(state.lang === 'ar' ? 'en' : 'ar', true);
      });
    }
  }

  function selectShot(index) {
    var thumbs = Array.prototype.slice.call(document.querySelectorAll('.thumb'));
    if (!thumbs.length) return;
    var next = (index + thumbs.length) % thumbs.length;
    state.activeShot = next;
    for (var i = 0; i < thumbs.length; i += 1) {
      var isActive = i === next;
      thumbs[i].classList.toggle('is-active', isActive);
      thumbs[i].setAttribute('aria-selected', isActive ? 'true' : 'false');
      thumbs[i].tabIndex = isActive ? 0 : -1;
    }
    updateGallery(state.lang);
  }

  function initGallery() {
    var thumbs = Array.prototype.slice.call(document.querySelectorAll('.thumb'));
    if (!thumbs.length) return;
    thumbs.forEach(function (thumb, index) {
      thumb.tabIndex = index === 0 ? 0 : -1;
      thumb.addEventListener('click', function () {
        selectShot(index);
      });
      thumb.addEventListener('keydown', function (event) {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          var rtl = document.documentElement.dir === 'rtl';
          var step = event.key === 'ArrowRight' ? 1 : -1;
          if (rtl) step *= -1;
          selectShot(state.activeShot + step);
          var active = document.querySelectorAll('.thumb')[state.activeShot];
          if (active) active.focus();
        }
      });
    });
  }

  function formatMegabytes(bytes) {
    if (typeof bytes !== 'number' || !isFinite(bytes) || bytes <= 0) return null;
    var mb = Math.round(bytes / (1024 * 1024));
    return mb + ' MB';
  }

  function initRelease() {
    if (typeof window.fetch !== 'function') return;
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timeout = controller
      ? window.setTimeout(function () {
          controller.abort();
        }, 8000)
      : null;

    window
      .fetch('https://api.github.com/repos/retr0rev/barhomnz/releases/latest', {
        headers: { Accept: 'application/vnd.github+json' },
        signal: controller ? controller.signal : undefined,
      })
      .then(function (response) {
        if (!response.ok) throw new Error('release request failed');
        return response.json();
      })
      .then(function (release) {
        if (timeout) window.clearTimeout(timeout);
        if (!release || typeof release.tag_name !== 'string') return;
        var asset = null;
        if (Array.isArray(release.assets)) {
          for (var i = 0; i < release.assets.length; i += 1) {
            var name = String(release.assets[i].name || '');
            if (/\.exe$/i.test(name)) {
              asset = release.assets[i];
              break;
            }
          }
        }
        var versionNodes = document.querySelectorAll('[data-release-version]');
        for (var v = 0; v < versionNodes.length; v += 1) {
          versionNodes[v].textContent = release.tag_name;
        }
        var sizeText = asset ? formatMegabytes(asset.size) : null;
        if (sizeText) {
          var sizeNodes = document.querySelectorAll('[data-release-size]');
          for (var s = 0; s < sizeNodes.length; s += 1) sizeNodes[s].textContent = sizeText;
        }
        var downloadUrl =
          asset && typeof asset.browser_download_url === 'string'
            ? asset.browser_download_url
            : typeof release.html_url === 'string'
              ? release.html_url
              : null;
        if (downloadUrl) {
          var links = document.querySelectorAll('.js-download-link');
          for (var l = 0; l < links.length; l += 1) links[l].setAttribute('href', downloadUrl);
        }
      })
      .catch(function () {
        if (timeout) window.clearTimeout(timeout);
        /* Keep the static fallback link and version already in the markup. */
      });
  }

  function init() {
    initLanguage();
    initGallery();
    initRelease();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
