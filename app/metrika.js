/* Волпень — Яндекс Метрика (счётчик 114266783) и баннер согласия на cookie.
   Один файл для лендинга (/) и игры (/app/), выбор хранится в localStorage volpen.ru — общий для обоих.
   Метрика грузится ТОЛЬКО после «Принять». Вебвизор выключен: в игре вводят почту и пишут заметки.
   Цели: window.VM.goal('имя', {параметры}) — без согласия ничего не делает. Список целей — в README сервера. */
(function () {
  'use strict';
  var ID = 114266783, KEY = 'volpen_cookie_v1';
  var inApp = /\/app\//.test(location.pathname);
  var loaded = false;

  function choice() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function remember(v) { try { localStorage.setItem(KEY, v); } catch (e) {} }

  function load() {
    if (loaded) return;
    loaded = true;
    (function (m, e, t, r, i, k, a) {
      m[i] = m[i] || function () { (m[i].a = m[i].a || []).push(arguments); };
      m[i].l = 1 * new Date();
      for (var j = 0; j < document.scripts.length; j++) { if (document.scripts[j].src === r) return; }
      k = e.createElement(t); a = e.getElementsByTagName(t)[0]; k.async = 1; k.src = r; a.parentNode.insertBefore(k, a);
    })(window, document, 'script', 'https://mc.yandex.ru/metrika/tag.js?id=' + ID, 'ym');
    window.ym(ID, 'init', {
      ssr: true, clickmap: true, trackLinks: true, accurateTrackBounce: true, webvisor: false,
      trackHash: inApp,                        // разделы игры — #game, #diary, #wallet, #profile
      referrer: document.referrer, url: location.href
    });
  }

  window.VM = {
    goal: function (name, params) {
      if (!loaded || !window.ym) return;
      try { window.ym(ID, 'reachGoal', name, params || undefined); } catch (e) {}
    },
    consent: function () { return choice(); }
  };

  if (choice() === 'yes') { load(); return; }
  if (choice() === 'no') return;

  // ---- баннер ----
  function banner() {
    var css = document.createElement('style');
    css.textContent =
      '.vm-cookie{position:fixed;left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom,0px));z-index:9999;' +
      'max-width:520px;margin:0 auto;padding:14px 16px;border-radius:16px;background:rgba(28,14,62,.97);color:#f1ecff;' +
      'border:1px solid rgba(232,196,120,.45);box-shadow:0 10px 30px rgba(0,0,0,.45);font:14px/1.45 Manrope,system-ui,sans-serif;}' +
      '.vm-cookie p{margin:0 0 10px;}.vm-cookie a{color:#e8c478;}' +
      '.vm-cookie .vm-row{display:flex;gap:10px;}.vm-cookie button{flex:1;padding:10px 12px;border-radius:11px;font:600 14px Manrope,system-ui,sans-serif;cursor:pointer;}' +
      '.vm-cookie .vm-yes{background:linear-gradient(180deg,#183584,#0c1b52);color:#fff;border:1px solid #38d3ff;}' +
      '.vm-cookie .vm-no{background:none;color:#bdb2df;border:1px solid rgba(189,178,223,.35);}';
    document.head.appendChild(css);
    var box = document.createElement('div');
    box.className = 'vm-cookie';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', 'Согласие на cookie');
    var policy = inApp ? '../privacy.html#cookies' : 'privacy.html#cookies';
    box.innerHTML = '<p>Мы используем cookie и Яндекс Метрику, чтобы понимать, как улучшить игру. Без вашего согласия статистику не собираем. ' +
      '<a href="' + policy + '" target="_blank" rel="noopener">Подробнее</a></p>' +
      '<div class="vm-row"><button type="button" class="vm-no">Отказаться</button><button type="button" class="vm-yes">Принять</button></div>';
    box.querySelector('.vm-yes').addEventListener('click', function () { remember('yes'); box.remove(); load(); });
    box.querySelector('.vm-no').addEventListener('click', function () { remember('no'); box.remove(); });
    document.body.appendChild(box);
  }
  if (document.body) banner(); else document.addEventListener('DOMContentLoaded', banner);
})();
