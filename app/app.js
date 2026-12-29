/* Волпень — интерфейс: экраны, вход, стол с колодой, дневник с заметками, кошелёк, профиль, онбординг.
   Данные — на сервере (game.js → API n8n). Здесь только отрисовка и ожидание ответов. */
(function () {
  'use strict';

  var G = window.Game;
  var $ = function (id) { return document.getElementById(id); };
  // Telegram Mini App (game.js нашёл подписанные данные запуска): вход через Telegram, без оплаты, установки и выхода.
  // Что прятать — классы no-tg / tg-only в разметке (styles.css, html.tg).
  var TG = G.tg, TGW = TG ? window.Telegram.WebApp : null;
  function tgAtLeast(v) { return !!(TGW && TGW.isVersionAtLeast && TGW.isVersionAtLeast(v)); }
  if (TG) document.documentElement.classList.add('tg');
  var DEBUG = /[?&]debug=1\b/.test(location.search);
  var SHUFFLE_MS = DEBUG ? 2000 : 10000;   // тасовка идёт до касания, но не дольше 10 секунд
  var SCREENS = ['login', 'game', 'love', 'diary', 'wallet', 'profile'];

  // Юр. документы лежат в лендинге. Локально: ../landing/, в опубликованной версии — рядом.
  // На сайте лендинг лежит в корне, а приложение — в /app/.
  var LEGAL_BASE = !/\/app\//.test(location.pathname) ? ''
    : /^(localhost|127\.0\.0\.1)$/.test(location.hostname) ? '../landing/' : '../';
  document.querySelectorAll('.legal').forEach(function (a) { a.href = LEGAL_BASE + a.dataset.doc + '.html'; });
  // в Telegram внешние ссылки (документы) — во встроенном браузере Telegram, игра остаётся открытой
  if (TG) document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[target=_blank]');
    if (!a || !/^https?:/.test(a.href)) return;
    e.preventDefault();
    TGW.openLink(a.href);
  });

  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function fmtDate(ts) {
    var d = new Date(ts);
    return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' }) + ', ' + d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }
  function fmtPhone(digits) { // digits: 10 цифр после +7
    var d = (digits || '').padEnd(10, '_');
    return '+7 (' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6, 8) + '-' + d.slice(8, 10);
  }
  var toastTimer;
  function toast(msg) {
    var t = $('toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.classList.remove('show'); }, msg.length > 60 ? 4200 : 2600);
  }
  function rub(kop) {   // 199000 → «1 990 ₽», 9950 → «99,50 ₽»
    var r = Math.round(Number(kop) || 0) / 100;
    return r.toLocaleString('ru-RU', { minimumFractionDigits: r % 1 ? 2 : 0, maximumFractionDigits: 2 }).replace(/\s/g, '\u00a0') + '\u00a0₽';
  }
  function fmtDay(ts) { return new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }).replace(/\s*г\.$/, ''); }
  function plural(n, forms) { // forms: ['день', 'дня', 'дней']
    var a = n % 10, b = n % 100;
    return forms[a === 1 && b !== 11 ? 0 : a >= 2 && a <= 4 && (b < 12 || b > 14) ? 1 : 2];
  }
  var DAYS = ['день', 'дня', 'дней'];

  /* ================= шаринг ================= */
  // На сайте пока нет https: там нет ни меню «Поделиться», ни буфера обмена — поэтому везде есть запасной путь.
  function downloadBlob(blob, name) {
    var url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  // Картинка: системное меню с файлом, где оно есть; иначе — скачивание. Ответ: 'shared' | 'downloaded' | 'cancel'
  function shareImage(blobPromise, name, text) {
    return Promise.resolve(blobPromise).then(function (blob) {
      if (!blob) throw new Error('пустая картинка');
      var file = typeof File === 'function' ? new File([blob], name, { type: blob.type || 'image/jpeg' }) : null;
      if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
        return navigator.share({ files: [file], text: text }).then(function () { return 'shared'; }, function (err) {
          if (err && err.name === 'AbortError') return 'cancel';
          if (TG) { tgShareText(text); return 'shared'; }
          downloadBlob(blob, name); return 'downloaded';   // жест «протух», пока рисовали — просто сохраняем
        });
      }
      // в Telegram на Android нет ни меню «Поделиться», ни скачивания — отправляем текст со ссылкой в чат
      if (TG) { tgShareText(text); return 'shared'; }
      downloadBlob(blob, name); return 'downloaded';
    });
  }

  // Окно Telegram «Переслать в чат»: ссылка + текст
  function tgShare(url, text) {
    TGW.openTelegramLink('https://t.me/share/url?url=' + encodeURIComponent(url) + '&text=' + encodeURIComponent(text || ''));
  }
  function tgShareText(text) {   // текст карты/недели заканчивается ссылкой-приглашением — её Telegram подставит сам
    var link = G.inviteLink();
    tgShare(link, String(text).replace(link, '').trim());
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return legacyCopy(text); });
    return Promise.resolve(legacyCopy(text));
  }
  function legacyCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, text.length);
    var ok = false; try { ok = document.execCommand('copy'); } catch (e) {}
    ta.remove(); return ok;
  }

  // Подарок за приглашение начисляет сервер, когда друг впервые входит по ссылке (раз в день).
  var INVITE_HINT = ' Когда друг войдёт впервые, вам придёт +1 попытка.';
  function rewardInvite() { return ''; }

  // цель Яндекс Метрики (metrika.js; без согласия на cookie ничего не делает)
  // + те же шаги воронки в свой счётчик (G.track: дневные суммы на сервере, без cookie и без данных о человеке)
  var FUNNEL = { guest_card: 1, guest_save: 1, code_sent: 1, signup: 1, login: 1, card: 1 };
  function goal(name, params) {
    if (window.VM) window.VM.goal(name, params);
    if (FUNNEL[name]) G.track(name);
  }

  function shareInvite() {
    goal('invite');
    var link = G.inviteLink(), text = 'Играю в «Волпень» — тяну карту дня. Лови подарочную попытку:';
    if (TG) { tgShare(link, text); return; }
    if (navigator.share && window.isSecureContext) {
      navigator.share({ title: 'Волпень', text: text, url: link }).then(function () {
        toast('Приглашение отправлено.' + INVITE_HINT);
      }, function (err) { if (!err || err.name !== 'AbortError') copyInvite(link); });
      return;
    }
    copyInvite(link);
  }
  function copyInvite(link) {
    copyText(link).then(function (ok) {
      if (ok) toast('Ссылка скопирована — отправьте её другу.' + INVITE_HINT);
      else { location.hash = '#profile'; setTimeout(function () { $('invite-link').select(); }, 50); toast('Скопируйте ссылку и отправьте её другу'); }
    });
  }

  /* ================= роутер ================= */
  var current = null;
  function route() {
    var name = (location.hash || '').slice(1);
    // без входа на сайте — гостевой стол (одна карта в день), остальные разделы — через вход; в Telegram — сразу вход
    if (!G.state.user) name = !TG && (name === '' || name === 'game') ? 'game' : 'login';
    else if (name === 'login' || SCREENS.indexOf(name) === -1 || (TG && name === 'wallet')) name = 'game';   // в Telegram кошелька нет
    if (current === 'game' && name !== 'game') leaveGame();
    current = name;
    if (TG) tgBack(name);
    SCREENS.forEach(function (s) { $('screen-' + s).hidden = s !== name; });
    $('app').classList.toggle('is-login', name === 'login');
    $('app').classList.toggle('is-guest', !G.state.user);
    var tab = name === 'love' ? 'game' : name;   // пятая стихия открывается с экрана игры
    document.querySelectorAll('.tabbar a').forEach(function (a) { a.classList.toggle('active', a.dataset.tab === tab); });
    if (location.hash.slice(1) !== name) history.replaceState(null, '', '#' + name);
    window.scrollTo(0, 0);
    ({ login: renderLogin, game: renderGame, love: renderLove, diary: renderDiary, wallet: renderWallet, profile: renderProfile })[name]();
    if (name === 'game' && G.state.user && !G.state.onboarded && $('onboard').hidden) openOnboard();   // первый вход — «Как играть» (гостю не мешаем)
  }
  window.addEventListener('hashchange', route);

  /* ================= вход ================= */
  // Шаг 1: имя, почта, галочки → сервер шлёт письмо с кодом. Шаг 2: код из письма → вход.
  var loginEmail = '', resendTimer = null;
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  function renderLogin() {
    if (TG) { renderTgLogin(); return; }
    $('form-start').hidden = false; $('form-code').hidden = true;
    $('ref-note').hidden = !G.state.pendingRef;
    var ge = G.guestEntry();   // гостевая карта за сегодня — сохранится в дневник после входа
    $('guest-note').hidden = !ge;
    if (ge) $('guest-note-el').textContent = ge.elementName;
    var old = G.legacy;   // играли в прототипе на этом устройстве — подставим имя
    if (old && !$('in-name').value) $('in-name').value = old.name || '';
  }

  function setBusy(form, on, label) {
    var b = form.querySelector('button[type=submit]');
    if (on) { form.dataset.busy = '1'; b.dataset.label = b.textContent; b.textContent = label; b.disabled = true; }
    else { delete form.dataset.busy; if (b.dataset.label) b.textContent = b.dataset.label; b.disabled = false; }
  }

  // Отправить письмо с кодом; then — письмо ушло (или уже было отправлено меньше минуты назад)
  function requestCode(email) {
    return G.sendCode(email).then(function (d) { return d.resend_after || 60; }, function (e) {
      if (e.code === 'code_wait') return 60;   // письмо ушло только что — просто ждём его
      throw e;
    });
  }

  $('form-start').addEventListener('submit', function (e) {
    e.preventDefault();
    var form = this, name = $('in-name').value.trim(), email = $('in-email').value.trim().toLowerCase(), err = $('err-start');
    if (form.dataset.busy) return;
    if (name.length < 2) { err.textContent = 'Введите имя — хотя бы две буквы'; $('in-name').focus(); return; }
    if (!EMAIL_RE.test(email)) { err.textContent = 'Проверьте адрес почты'; $('in-email').focus(); return; }
    if (!$('in-agree').checked) { err.textContent = 'Нужно принять пользовательское соглашение'; return; }
    if (!$('in-consent').checked) { err.textContent = 'Нужно согласие на обработку персональных данных'; return; }
    err.textContent = '';
    setBusy(form, true, 'Отправляем письмо…');
    requestCode(email).then(function (wait) {
      goal('code_sent');
      loginEmail = email;
      $('code-email').textContent = email;
      $('form-start').hidden = true; $('form-code').hidden = false;
      $('in-code').value = ''; $('err-code').textContent = '';
      $('in-code').focus();
      startResendTimer(wait);
    }, function (e2) {
      err.textContent = e2.message;
      if (e2.code === 'bad_email' || e2.code === 'mail_failed') $('in-email').focus();
    }).finally(function () { setBusy(form, false); });
  });

  function startResendTimer(sec) {
    var left = sec || 60, b = $('btn-resend');
    b.disabled = true; clearInterval(resendTimer);
    function tick() {
      b.textContent = left > 0 ? 'Отправить снова через ' + left + ' с' : 'Отправить снова';
      if (left-- <= 0) { b.disabled = false; clearInterval(resendTimer); }
    }
    tick();
    resendTimer = setInterval(tick, 1000);
  }
  $('btn-resend').addEventListener('click', function () {
    var b = this;
    b.disabled = true; $('err-code').textContent = '';
    requestCode(loginEmail).then(function (wait) {
      toast('Отправили новое письмо. Подойдёт код из любого письма за последние 10 минут');
      startResendTimer(wait);
    }, function (e) { $('err-code').textContent = e.message; startResendTimer(e.code === 'mail_rate' ? 600 : 30); });
  });
  $('btn-change-email').addEventListener('click', function () { clearInterval(resendTimer); renderLogin(); $('in-email').focus(); });
  $('in-code').addEventListener('input', function (e) {
    e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6);
    if (e.target.value.length === 6) $('form-code').requestSubmit();
  });

  $('form-code').addEventListener('submit', function (e) {
    e.preventDefault();
    var code = $('in-code').value, form = this, err = $('err-code');
    if (code.length < 4) { err.textContent = 'Введите код из письма — 6 цифр'; $('in-code').select(); return; }
    if (form.dataset.busy) return;
    form.dataset.busy = '1'; err.textContent = 'Проверяем…';
    G.login($('in-name').value.trim(), loginEmail, code).then(function (res) {
      goal(res.newUser ? 'signup' : 'login', { guest: res.hadGuest });
      if (res.newUser && res.hadGuest) G.track('signup_guest');
      clearInterval(resendTimer);
      err.textContent = '';
      resetDeck(); setState('idle'); lastEntry = null;   // гостевая карта на столе больше не нужна — она в дневнике
      location.hash = '#game';
      var left = G.attempts().left;
      toast('Добро пожаловать, ' + G.state.user.name + '!' + (res.guestSaved ? ' Карта сохранена в дневник, попыток на сегодня: ' + left + '.'
        : res.hadGuest ? ' Сегодня у вас уже есть карты — пробная в дневник не попала.' : '') + (res.welcomed ? ' Друг подарил вам попытку.' : ''));
    }, function (e2) {
      if (e2.code === 'bad_email' || e2.code === 'bad_name' || e2.code === 'no_consent') {   // ошибка в первой форме
        clearInterval(resendTimer); renderLogin(); $('err-start').textContent = e2.message;
      } else {
        err.textContent = e2.code === 'bad_code' ? 'Неверный код, попробуйте ещё раз' : e2.message;
        if (e2.code === 'code_expired') $('btn-resend').disabled = false;
        $('in-code').select();
      }
    }).finally(function () { delete form.dataset.busy; });
  });

  /* ================= вход из Telegram ================= */
  // Знакомый игрок входит сам (tg_login без согласий). Новичок: сервер отвечает no_consent → форма с именем и галочками.
  var tgStage = 'wait';
  function renderTgLogin() {
    $('tg-wait').hidden = tgStage === 'form';
    $('form-tg').hidden = tgStage !== 'form';
    $('tg-ref-note').hidden = !(G.state.pendingRef || TG.start);
    if (tgStage === 'form' && !$('tg-name').value) $('tg-name').value = String(TG.user.first_name || '').trim().slice(0, 30);
  }
  function tgEnter(res) {
    goal(res.newUser ? 'signup' : 'login', { via: 'telegram' });
    location.hash = '#game';
    route();
    if (res.newUser || res.welcomed) toast('Добро пожаловать, ' + G.state.user.name + '!' + (res.welcomed ? ' Друг подарил вам попытку на сегодня.' : ''));
  }
  function tgAutoLogin() {
    tgStage = 'wait';
    $('tg-wait-text').textContent = 'Входим через Telegram…';
    $('err-tg-wait').textContent = '';
    $('btn-tg-retry').hidden = true;
    if (current === 'login') renderTgLogin();
    G.tgLogin(null, false).then(tgEnter, function (e) {
      if (e.code === 'no_consent') { tgStage = 'form'; renderTgLogin(); return; }
      $('tg-wait-text').textContent = 'Не получилось войти';
      $('err-tg-wait').textContent = e.message;
      $('btn-tg-retry').hidden = e.code === 'tg_bad' || e.code === 'tg_expired' || e.code === 'blocked';
    });
  }
  if (TG) {
    $('btn-tg-retry').addEventListener('click', tgAutoLogin);
    $('form-tg').addEventListener('submit', function (e) {
      e.preventDefault();
      var form = this, name = $('tg-name').value.trim(), err = $('err-tg');
      if (form.dataset.busy) return;
      if (name.length < 2) { err.textContent = 'Введите имя — хотя бы две буквы'; $('tg-name').focus(); return; }
      if (!$('tg-agree').checked) { err.textContent = 'Нужно принять пользовательское соглашение'; return; }
      if (!$('tg-consent').checked) { err.textContent = 'Нужно согласие на обработку персональных данных'; return; }
      err.textContent = '';
      setBusy(form, true, 'Входим…');
      G.tgLogin(name, true).then(tgEnter, function (e2) { err.textContent = e2.message; }).finally(function () { setBusy(form, false); });
    });
  }
  // Системная кнопка «Назад» Telegram: на вложенных экранах — к игре; открытое окно — закрыть
  function tgBack(name) {
    if (!tgAtLeast('6.1')) return;
    if (name === 'game' || name === 'login') TGW.BackButton.hide(); else TGW.BackButton.show();
  }
  if (tgAtLeast('6.1')) TGW.BackButton.onClick(function () {
    var open = document.querySelector('dialog[open]');
    if (open) { open.close(); return; }
    if (!$('onboard').hidden) { closeOnboard(); return; }
    location.hash = '#game';
  });

  /* ================= игра ================= */
  // idle → shuffling (карты меняются местами; касание или 10 с) → picking (карта стихии выходит вперёд)
  //      → picked (карта рубашкой вверх, ждёт касания) → result (карта перевёрнута)
  var stage = $('stage'), deckEl = $('deck'), resultEl = $('result-card');
  var backs = [].slice.call(deckEl.querySelectorAll('.back'));
  var CARD_SCALE = 0.62;   // размер карты в раскладке относительно стопки
  var MIN_TAP_MS = 600;    // касания сразу после старта не считаем — защита от двойного тапа по кнопке
  var cardBlob = null, weekBlob = null, lastEntry = null;
  var drawPending = false;   // сервер выбирает карту
  var gameState = 'idle', rafId = null, swapTimer = null, autoTimer = null, flipTimer = null, clockTimer = null, deckError = null;
  var slots = [0, 1, 2, 3], spread = 80, shuffleStart = 0;

  function setStatus(title, text) { $('status-title').textContent = title; $('status-text').textContent = text || ''; }
  function setState(s) {
    gameState = s; stage.dataset.state = s;
    var guest = G.isGuest();
    $('actions-idle').hidden = s !== 'idle';
    $('actions-result').hidden = s !== 'result' || guest;
    $('actions-guest').hidden = s !== 'result' || !guest;
    $('guest-login').hidden = s !== 'idle' || !guest;
    $('btn-shuffle').disabled = s !== 'idle' || !!deckError;
    $('btn-love').hidden = s === 'shuffling' || s === 'picking' || s === 'picked';
    $('status').hidden = s === 'limit';
    deckEl.tabIndex = s === 'shuffling' ? 0 : -1;
    resultEl.tabIndex = s === 'picked' ? 0 : -1;
    if (s !== 'limit') clearInterval(clockTimer);
  }

  function renderAttempts() {
    var a = G.attempts(), dots = '';
    var paid = a.base + a.extra;
    for (var i = 0; i < a.total; i++) dots += '<i class="' + (i >= paid ? 'bonus ' : i >= a.base ? 'extra ' : '') + (i < a.left ? 'on' : '') + '"></i>';
    $('attempts-dots').innerHTML = dots;
    $('attempts-text').textContent = 'Осталось попыток: ' + a.left + ' из ' + a.total;
    renderStreak();
    if (DEBUG) $('debug-info').textContent = 'сервер: ' + G.API + ' · тасовка до ' + SHUFFLE_MS / 1000 + ' с';
  }

  function renderStreak() {
    var st = G.streak(), el = $('streak');
    el.hidden = st.count < 2;
    el.classList.toggle('risk', st.atRisk);
    el.innerHTML = st.atRisk
      ? 'Серия <b>' + st.count + '</b> ' + plural(st.count, DAYS) + ' — сегодняшняя карта её продолжит'
      : '✦ <b>' + st.count + '</b> ' + plural(st.count, DAYS) + ' подряд с картой дня';
  }

  function renderGame() {
    $('debug').hidden = !DEBUG;
    renderInstall();
    renderAttempts();
    if (gameState === 'picked') { showPickedStatus(); return; }
    if (gameState === 'shuffling' || gameState === 'picking' || gameState === 'result') return;
    showIdleOrLimit();
  }

  function showIdleOrLimit() {
    renderAttempts();
    if (deckError) { setState('idle'); setStatus('Колода не загрузилась', deckError); return; }
    if (G.isGuest()) {   // гость: карта за сегодня уже вытянута — показываем её и зовём сохранить
      var ge = G.guestEntry();
      if (ge) { showGuestCard(ge); return; }
      if (G.guestCard() && G.deckReady) { G.deckReady.then(function () { if (current === 'game' && gameState === 'idle') showIdleOrLimit(); }, function () {}); }
      setState('idle');
      setStatus('Готовы к карте дня?', 'Подумайте о своём выборе и запустите тасовку');
      return;
    }
    if (G.attempts().left <= 0) { showLimit(); return; }
    setState('idle');
    setStatus('Готовы к карте дня?', 'Подумайте о своём выборе и запустите тасовку');
  }

  // Гостевая карта на столе (перевёрнута) + призыв сохранить её в дневник
  function showGuestCard(e) {
    lastEntry = e;
    prepareResult(e);
    setState('result');
    resultEl.classList.add('is-flipped');
    showGuestStatus();
  }
  function showGuestStatus() {
    setStatus('Ваша карта дня', 'Пока она только на этом экране');
    $('guest-ref').hidden = !G.state.pendingRef;
  }
  $('btn-guest-save').addEventListener('click', function () { goal('guest_save'); });
  $('btn-guest-share').addEventListener('click', function () { $('btn-share').click(); });

  function showLimit() {
    setState('limit');
    var canBuy = G.canBuyExtra(), extra = G.product('extra2'), shop = G.shop();
    $('btn-buy-extra').hidden = !canBuy || !extra;
    if (extra) $('btn-buy-extra').textContent = '+' + (extra.grants.extra_attempts || 2) + ' попытки за ' + rub(extra.price);
    $('extra-note').hidden = canBuy;
    $('btn-sub-limit').hidden = !!shop.sub || !G.product('sub_month');
    var hasBonus = !!G.attempts().bonus;
    $('btn-invite-limit').hidden = hasBonus;
    $('bonus-note').hidden = !hasBonus;
    var tick = function () {
      var ms = G.msUntilMidnight();
      if (G.attempts().left > 0) { clearInterval(clockTimer); showIdleOrLimit(); return; }
      var s = Math.floor(ms / 1000);
      $('limit-clock').textContent = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(function (n) { return String(n).padStart(2, '0'); }).join(':');
    };
    tick(); clearInterval(clockTimer); clockTimer = setInterval(tick, 1000);
  }

  // Позиция карты в раскладке: слоты 0..3 веером, дробный слот — точка между ними
  function slotTransform(slot, lift) {
    var c = slot - 1.5;
    return 'translate(' + (c * spread).toFixed(1) + 'px,' + (Math.abs(c) * 9 + (lift || 0)).toFixed(1) + 'px) rotate(' + (c * 5).toFixed(1) + 'deg) scale(' + CARD_SCALE + ')';
  }

  // Колода обратно в стопку (без анимаций и встроенных стилей)
  function resetDeck() {
    clearTimeout(swapTimer); swapTimer = null;
    deckEl.classList.remove('live');
    backs.forEach(function (b) {
      if (b.getAnimations) b.getAnimations().forEach(function (a) { a.cancel(); });
      b.style.transform = ''; b.style.opacity = ''; b.style.zIndex = '';
    });
  }

  $('btn-shuffle').addEventListener('click', startShuffle);
  function startShuffle() {
    if (gameState !== 'idle' || deckError) return;
    if (G.attempts().left <= 0) { showLimit(); return; }
    setState('shuffling');
    setStatus('Колода тасуется…', 'Коснитесь колоды, когда почувствуете момент');
    resetDeck();
    spread = Math.max(40, Math.min(84, (stage.clientWidth - deckEl.offsetWidth * CARD_SCALE - 8) / 3));
    slots = [0, 1, 2, 3];
    backs.forEach(function (b, i) { b.style.transform = slotTransform(slots[i]); });   // раскладываем веером (CSS-переход)
    shuffleStart = Date.now();
    swapTimer = setTimeout(function () { deckEl.classList.add('live'); swapStep(); }, 520);
    autoTimer = setTimeout(function () { stopShuffle(true); }, SHUFFLE_MS);

    // кольцо: сколько осталось до автоостановки
    var bar = $('ring-bar'), num = $('ring-num'), start = performance.now(), C = 2 * Math.PI * 28;
    bar.style.strokeDasharray = C; bar.style.strokeDashoffset = C;
    num.textContent = Math.round(SHUFFLE_MS / 1000);
    if (rafId) cancelAnimationFrame(rafId);
    (function frame(now) {
      if (gameState !== 'shuffling') { rafId = null; return; }
      var p = Math.min(1, (now - start) / SHUFFLE_MS);
      bar.style.strokeDashoffset = C * (1 - p);
      num.textContent = Math.max(1, Math.ceil((SHUFFLE_MS - (now - start)) / 1000));
      rafId = p < 1 ? requestAnimationFrame(frame) : null;
    })(start);
  }

  // Один ход тасовки: одна или две пары карт меняются местами — одна карта взлетает, другая ныряет под неё
  function swapStep() {
    if (gameState !== 'shuffling') return;
    var order = [0, 1, 2, 3];
    for (var i = 3; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)), t = order[i]; order[i] = order[j]; order[j] = t; }
    var pairs = Math.random() < 0.35 ? [[order[0], order[1]], [order[2], order[3]]] : [[order[0], order[1]]];
    var dur = 330 + Math.round(Math.random() * 90);
    backs.forEach(function (b) { b.style.zIndex = 1; });
    pairs.forEach(function (p, k) {
      var a = p[0], b = p[1], sa = slots[a], sb = slots[b];
      slots[a] = sb; slots[b] = sa;
      moveCard(a, sa, sb, -44 - k * 8, dur, 4 + k);
      moveCard(b, sb, sa, 16, dur, 2);
    });
    swapTimer = setTimeout(swapStep, dur + 40);
  }
  function moveCard(i, from, to, lift, dur, z) {
    var b = backs[i], end = slotTransform(to);
    b.style.zIndex = z;
    b.style.transform = end;
    if (b.animate) b.animate([{ transform: slotTransform(from) }, { transform: slotTransform((from + to) / 2, lift), offset: 0.5 }, { transform: end }], { duration: dur, easing: 'ease-in-out' });
  }

  // Касание стола: во время тасовки — остановить, у карты рубашкой вверх — перевернуть
  stage.addEventListener('click', function (e) {
    if (gameState === 'idle') { if (e.target.closest('.deck')) startShuffle(); return; }   // касание сетки карт — тоже старт
    if (gameState === 'shuffling') { if (Date.now() - shuffleStart >= MIN_TAP_MS) stopShuffle(false); return; }
    if (gameState === 'picked') flipCard();
  });
  deckEl.addEventListener('keydown', function (e) {
    if ((e.key === 'Enter' || e.key === ' ') && gameState === 'shuffling') { e.preventDefault(); stopShuffle(false); }
  });
  resultEl.addEventListener('keydown', function (e) {
    if ((e.key === 'Enter' || e.key === ' ') && gameState === 'picked') { e.preventDefault(); flipCard(); }
  });

  function prepareResult(entry) {
    resultEl.classList.remove('is-flipped');
    $('result-img').src = entry.image;
    $('result-label').textContent = entry.elementName;
    $('result-text').textContent = entry.text;
    $('result-detail').textContent = entry.detail || '';
    $('result-paper').classList.toggle('has-detail', !!entry.detail);
    cardBlob = window.Share ? Share.renderCard(entry) : Promise.reject(new Error('нет share.js'));
    cardBlob.catch(function () {});   // ошибку покажем при нажатии «Поделиться»
  }

  function stopShuffle(auto) {
    if (gameState !== 'shuffling') return;
    clearTimeout(autoTimer); clearTimeout(swapTimer); swapTimer = null;
    if (rafId) cancelAnimationFrame(rafId); rafId = null;
    backs.forEach(function (b) {   // фиксируем колоду там, где она остановилась, пока сервер выбирает карту
      if (b.getAnimations) b.getAnimations().forEach(function (a) { try { a.commitStyles(); } catch (err) {} a.cancel(); });
    });
    deckEl.classList.remove('live');
    if (G.state.settings.vibro) {
      if (tgAtLeast('6.1') && TGW.HapticFeedback) TGW.HapticFeedback.impactOccurred('medium');   // в Telegram на iPhone navigator.vibrate нет
      else if (navigator.vibrate) navigator.vibrate(60);
    }
    setState('picking');
    setStatus(auto ? 'Колода остановилась' : 'Стоп!', 'Карта выходит из колоды…');
    drawPending = true;
    G.draw().then(function (entry) {
      drawPending = false;
      lastEntry = entry;
      prepareResult(entry);
      if (current !== 'game' || gameState !== 'picking') { setState('picked'); if (current === 'game') showPickedStatus(); return; }
      renderAttempts();
      revealChosen(entry);
    }, function (err) {
      drawPending = false;
      resetDeck();
      if (current !== 'game') { setState('idle'); return; }
      toast(err.message);
      setState('idle');
      if (err.code === 'no_attempts') G.refresh().then(showIdleOrLimit, showIdleOrLimit); else showIdleOrLimit();
    });
  }

  // карта выпавшей стихии выходит вперёд — ровно туда, где появится крупная карта; остальные уходят
  function revealChosen(entry) {
    var chosen = backs.filter(function (b) { return b.dataset.el === entry.elementId; })[0] || backs[0];
    var k = Math.min(252, window.innerWidth - 56) / (deckEl.offsetWidth || 180);
    void deckEl.offsetWidth;
    backs.forEach(function (b, i) {
      if (b === chosen) { b.style.zIndex = 9; b.style.transform = 'translateY(30px) scale(' + k.toFixed(3) + ')'; }
      else { b.style.opacity = '0'; b.style.transform = slotTransform(slots[i], 40); }
    });
    clearTimeout(flipTimer);
    flipTimer = setTimeout(function () {
      setState('picked'); resetDeck(); showPickedStatus();
      resultEl.focus({ preventScroll: true });
    }, 520);
  }

  function showPickedStatus() {
    if (lastEntry) setStatus('Стихия: ' + lastEntry.elementName, 'Коснитесь карты, чтобы перевернуть');
  }

  function flipCard() {
    if (gameState !== 'picked' || !lastEntry) return;
    setState('result');
    resultEl.classList.add('is-flipped');
    if (lastEntry.guest) { goal('guest_card'); showGuestStatus(); return; }
    goal('card');
    renderRemindOffer();
    setStatus('Ваша карта дня', 'Карта сохранена в дневник');
    var left = G.attempts().left;
    $('btn-again').textContent = left > 0 ? 'Ещё раз (осталось ' + left + ')' : 'На сегодня всё';
    renderNoteBtn();
    var e = lastEntry;
    if (e.milestone) setTimeout(function () { toast('Уже ' + e.streak + ' ' + plural(e.streak, DAYS) + ' подряд с картой дня ✦'); }, 800);
  }

  $('btn-again').addEventListener('click', function () { showIdleOrLimit(); if (gameState === 'idle') startShuffle(); });

  $('btn-share').addEventListener('click', function () {
    goal('share', { what: 'card' });
    var e = lastEntry; if (!e) return;
    var text = '«' + e.text + '» — ' + e.elementName + '. Моя карта дня в игре «Волпень». Вытяни свою: ' + G.inviteLink();
    var b = this; b.disabled = true;
    shareImage(cardBlob || Share.renderCard(e), 'karta-dnya.jpg', text).then(function (how) {
      if (how === 'shared') toast('Спасибо, что делитесь!' + rewardInvite());
      else if (how === 'downloaded') toast('Картинка сохранена — её можно выложить в сторис');
    }, function () { toast('Не удалось подготовить картинку'); }).then(function () { b.disabled = false; });
  });

  $('btn-invite-limit').addEventListener('click', shareInvite);

  // «Поделиться» в шапке: после карты — картинка карты, до неё — ссылка-приглашение
  $('btn-hero-share').addEventListener('click', function () {
    if (gameState === 'result' && lastEntry) $('btn-share').click(); else shareInvite();
  });

  /* ================= оплата ================= */
  // Покупка товара: денег на балансе хватает — списываем с баланса, нет — доплата картой через Robokassa.
  var buyCode = null;
  function openBuy(code) {
    var p = G.product(code), shop = G.shop();
    if (!p) { toast('Покупка сейчас недоступна'); return; }
    goal('pay_open', { what: code });
    if (p.kind === 'extra' && !G.canBuyExtra()) { toast('Расширение «+2» на сегодня уже куплено'); return; }
    var need = Math.max(0, p.price - shop.balance);
    if (need > 0 && !shop.pay.ready) { toast('Оплата картой скоро появится'); return; }
    buyCode = code;
    var sub = p.kind === 'subscription';
    $('buy-eyebrow').textContent = sub ? 'Подписка «Плюс»' : 'Расширение лимита';
    $('buy-title').textContent = sub ? p.period_days + ' ' + plural(p.period_days, DAYS) + ' · 6 попыток в день' : '+' + (p.grants.extra_attempts || 2) + ' попытки сегодня';
    $('buy-price').textContent = rub(p.price);
    $('buy-desc').textContent = sub
      ? (shop.sub ? 'Продлим от конца текущей подписки — до ' + fmtDay(shop.sub.ends + p.period_days * 864e5) + '.' : 'Начнётся сразу после оплаты.')
      : 'Действует до полуночи по вашему времени.';
    var bal = $('buy-balance');
    bal.hidden = shop.balance <= 0;
    bal.textContent = need === 0 ? 'Спишем с баланса. Останется ' + rub(shop.balance - p.price) + '.'
      : 'С баланса — ' + rub(shop.balance) + ', картой — ' + rub(need) + '.';
    $('buy-test').hidden = need === 0 || !shop.pay.test;
    $('buy-ok').textContent = need === 0 ? 'Оплатить с баланса' : 'Оплатить ' + rub(need);
    var dlg = $('dlg-buy');
    if (dlg.showModal) dlg.showModal(); else if (confirm('Оплатить ' + rub(need || p.price) + '?')) doBuy(code);
  }
  $('dlg-buy').addEventListener('close', function () { if (this.returnValue === 'ok' && buyCode) doBuy(buyCode); });
  function doBuy(code) {
    var p = G.product(code), shop = G.shop();
    if (!p) return;
    if (shop.balance >= p.price) {
      G.buy(code).then(function () {
        goal('buy_balance', { product: code });
        toast(p.kind === 'extra' ? '+' + (p.grants.extra_attempts || 2) + ' попытки добавлены' : 'Подписка «Плюс» до ' + fmtDay(G.shop().sub.ends));
        afterMoney();
      }, function (err) { toast(err.message); G.refresh().then(afterMoney, function () {}); });
    } else {
      toast('Переходим на страницу оплаты…');
      G.startPay({ product: code }).catch(function (err) { toast(err.message); G.refresh().then(afterMoney, function () {}); });
    }
  }
  // после покупки — перерисовать текущий экран
  function afterMoney() {
    if (current === 'game' && (gameState === 'idle' || gameState === 'limit')) showIdleOrLimit();
    else if (current === 'game') renderAttempts();
    else if (current === 'wallet') renderWallet();
  }
  $('btn-buy-extra').addEventListener('click', function () { openBuy('extra2'); });
  $('btn-sub-limit').addEventListener('click', openSub);
  $('btn-sub').addEventListener('click', openSub);

  // Выбор срока подписки
  function openSub() {
    goal('pay_open', { what: 'subscription' });
    var shop = G.shop(), plans = shop.products.filter(function (p) { return p.kind === 'subscription'; });
    if (!plans.length) { toast('Подписка сейчас недоступна'); return; }
    var month = plans.filter(function (p) { return p.period_days <= 31; })[0];
    $('sub-plans').innerHTML = plans.map(function (p) {
      var perMonth = p.period_days > 31 ? Math.round(p.price / (p.period_days / 30.4) / 100) : 0;
      var save = month && p.period_days > 31 ? Math.round((1 - p.price / (month.price * p.period_days / month.period_days)) * 100) : 0;
      return '<button class="plan' + (p.period_days > 31 ? ' best' : '') + '" value="' + esc(p.code) + '"><b>' + p.period_days + ' ' + plural(p.period_days, DAYS) + '</b>' +
        '<span class="pr">' + rub(p.price) + '</span>' + (perMonth ? '<small>≈ ' + perMonth + ' ₽ в месяц' + (save > 0 ? ', выгоднее на ' + save + '%' : '') + '</small>' : '') + '</button>';
    }).join('');
    var note = $('sub-dlg-note');
    note.hidden = !shop.sub;
    if (shop.sub) note.textContent = 'Сейчас подписка действует до ' + fmtDay(shop.sub.ends) + '. Новый срок добавится к нему.';
    var dlg = $('dlg-sub');
    if (dlg.showModal) dlg.showModal();
  }
  $('dlg-sub').addEventListener('close', function () {
    var code = this.returnValue;
    if (code && code !== 'cancel' && G.product(code)) setTimeout(function () { openBuy(code); }, 50);
  });

  // Пополнение баланса
  function openTopup() {
    goal('pay_open', { what: 'topup' });
    var shop = G.shop();
    if (!shop.pay.ready) { toast('Пополнение скоро появится'); return; }
    $('topup-amount').value = ''; $('err-topup').textContent = '';
    $('topup-test').hidden = !shop.pay.test;
    document.querySelectorAll('#topup-chips button').forEach(function (b) { b.classList.remove('on'); });
    var dlg = $('dlg-topup');
    if (dlg.showModal) dlg.showModal();
  }
  $('btn-topup').addEventListener('click', openTopup);
  $('topup-chips').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return;
    document.querySelectorAll('#topup-chips button').forEach(function (x) { x.classList.toggle('on', x === b); });
    $('topup-amount').value = b.dataset.v; $('err-topup').textContent = '';
  });
  $('topup-amount').addEventListener('input', function (e) {
    e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6);
    document.querySelectorAll('#topup-chips button').forEach(function (x) { x.classList.toggle('on', x.dataset.v === e.target.value); });
  });
  $('form-topup').addEventListener('submit', function (e) {
    if (e.submitter && e.submitter.value === 'cancel') return;
    var pay = G.shop().pay, v = parseInt($('topup-amount').value, 10) || 0;
    var min = pay.topup_min / 100, max = pay.topup_max / 100;
    if (v < min || v > max) {
      e.preventDefault();
      $('err-topup').textContent = 'Сумма от ' + rub(pay.topup_min) + ' до ' + rub(pay.topup_max);
      $('topup-amount').focus(); return;
    }
  });
  $('dlg-topup').addEventListener('close', function () {
    if (this.returnValue !== 'ok') return;
    var v = parseInt($('topup-amount').value, 10) || 0;
    toast('Переходим на страницу оплаты…');
    G.startPay({ amount: String(v) }).catch(function (err) { toast(err.message); });
  });

  // Галочка «продлевать с баланса»
  $('wallet-renew').addEventListener('change', function (e) {
    var on = e.target.checked;
    G.setRenew(on).then(function () { toast(on ? 'Подписка продлится с баланса, если на нём хватит денег' : 'Автопродление выключено'); renderWallet(); },
      function (err) { e.target.checked = !on; toast(err.message); });
  });

  // Возврат со страницы Robokassa: /app/?pay=success|fail&InvId=…&OutSum=…  — деньги зачисляет сервер,
  // здесь только ждём, когда он подтвердит счёт.
  var payPoll = null;
  function checkPayReturn() {
    var url = new URL(location.href), mode = url.searchParams.get('pay'), inv = url.searchParams.get('InvId');
    var pending = G.state.pendingPay, returned = !!(mode || inv);
    if (returned) {
      ['pay', 'InvId', 'OutSum', 'SignatureValue', 'Culture', 'IsTest', 'Shp_uid', 'EMail', 'Fee', 'PaymentMethod', 'IncCurrLabel'].forEach(function (k) { url.searchParams.delete(k); });
      history.replaceState(null, '', url.pathname + url.search + '#wallet');
    }
    if (!G.state.token) return;
    inv = inv || (pending && pending.inv);
    if (!inv) return;
    if (mode === 'fail') {
      G.clearPendingPay();
      setTimeout(function () { toast('Оплата не завершена — деньги не списаны'); }, 600);
      return;
    }
    // вернулись кнопкой «Назад» без параметров: тихо проверим недавний счёт, без экрана ожидания
    if (!returned) { if (pending && Date.now() - pending.ts < 3 * 3600e3) pollPay(inv, true); return; }
    pollPay(inv, false);
  }
  function pollPay(inv, quiet) {
    clearTimeout(payPoll);
    var box = $('pay-check'), tries = 0, started = Date.now();
    if (!quiet) { box.hidden = false; box.className = 'frame pay-check'; $('pay-check-title').textContent = 'Проверяем оплату…'; $('pay-check-text').textContent = 'Robokassa сообщает о платеже за несколько секунд.'; }
    (function step() {
      tries++;
      G.payStatus(inv).then(function (p) {
        if (p.status === 'paid' || p.status === 'refunded') { G.clearPendingPay(); payDone(p); return; }
        if (quiet) { if (tries < 2) payPoll = setTimeout(step, 3000); return; }
        if (Date.now() - started < 60000) { payPoll = setTimeout(step, tries < 5 ? 2000 : 4000); return; }
        $('pay-check-title').textContent = 'Оплата пока не подтверждена';
        $('pay-check-text').textContent = 'Если деньги списаны, Robokassa подтвердит платёж в течение нескольких минут — он появится в истории. Если вы закрыли страницу оплаты, счёт просто не оплачен.';
        box.className = 'frame pay-check bad';
      }, function (err) {
        if (err.code === 'not_found') { G.clearPendingPay(); box.hidden = true; return; }
        if (!quiet && tries < 6) payPoll = setTimeout(step, 3000); else box.hidden = true;
      });
    })();
  }
  function payDone(p) {
    goal('pay_success', { order_price: p.amount / 100, currency: 'RUB', purpose: p.purpose, product: p.product || undefined });
    var box = $('pay-check'), shop = G.shop(), text;
    if (p.note === 'product_unavailable') text = 'Оплата прошла, но расширение на сегодня уже было — ' + rub(p.amount) + ' на балансе.';
    else if (p.purpose === 'topup') text = 'Баланс пополнен на ' + rub(p.amount) + '.';
    else if (p.product === 'extra2') text = '+2 попытки добавлены — можно тянуть карту.';
    else text = 'Подписка «Плюс» действует до ' + (shop.sub ? fmtDay(shop.sub.ends) : '—') + '.';
    box.hidden = false; box.className = 'frame pay-check ok';
    $('pay-check-title').textContent = 'Оплата прошла' + (p.test ? ' (тест)' : '');
    $('pay-check-text').textContent = text;
    toast(text);
    afterMoney();
    if (current === 'wallet') G.loadWallet().then(renderWallet, function () {});
  }

  // Ушли с экрана игры. Посреди тасовки попытка не тратится; вытянутая карта дождётся касания.
  function leaveGame() {
    clearTimeout(autoTimer); clearTimeout(flipTimer); clearInterval(clockTimer);
    if (rafId) cancelAnimationFrame(rafId); rafId = null;
    if (drawPending) return;   // ответ сервера ещё в пути: анимация доиграет, когда вернёмся
    resetDeck();
    if (gameState === 'picking') setState('picked');
    else if (gameState === 'shuffling' || gameState === 'result') setState('idle');
  }

  if (DEBUG) {   // лимит и колода теперь на сервере — сбросить их отсюда нельзя
    $('dbg-reset-limit').addEventListener('click', function () { toast('Лимит считает сервер — сброс только в БД'); });
    $('dbg-reset-deck').addEventListener('click', function () { toast('Колоду ведёт сервер — сброс только в БД'); });
  }

  /* ================= заметки к картам ================= */
  var noteUid = null;

  // запись из дневника или только что вытянутая карта (дневник мог ещё не загрузиться)
  function entryByUid(uid) { return G.findEntry(uid) || (lastEntry && lastEntry.uid === uid ? lastEntry : null); }

  function renderNoteBtn() {
    var e = lastEntry && entryByUid(lastEntry.uid);
    $('btn-note').hidden = !e;
    if (e) $('btn-note').textContent = e.note ? '✎ Изменить заметку' : '✎ Записать, что откликнулось';
  }
  $('btn-note').addEventListener('click', function () { if (lastEntry) openNote(lastEntry.uid); });

  function updateNoteCount() {
    var n = $('note-input').value.length;
    $('note-count').textContent = n + ' / ' + G.NOTE_MAX;
    $('note-count').classList.toggle('full', n >= G.NOTE_MAX);
  }

  function openNote(uid) {
    var e = entryByUid(uid);
    if (!e) { toast('Эта карта уже удалена из дневника'); renderNoteBtn(); return; }
    noteUid = uid;
    var dlg = $('dlg-note');
    if (!dlg.showModal) {   // старые браузеры без <dialog>
      var t = prompt('Заметка к карте: что откликнулось, что вы решили?', e.note || '');
      if (t !== null) saveNote(t);
      return;
    }
    $('note-quote').textContent = '«' + e.text + '» — ' + e.elementName;
    $('note-input').value = e.note || '';
    $('note-delete').hidden = !e.note;
    updateNoteCount();
    dlg.returnValue = '';
    dlg.showModal();
    var ta = $('note-input'); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
  }

  function saveNote(text) {
    var uid = noteUid, e = entryByUid(uid); if (!e) return;
    var had = !!e.note;
    G.setNote(uid, text).then(function (fresh) {
      if (lastEntry && lastEntry.uid === uid) lastEntry.note = fresh.note;
      if (fresh.note) toast(had ? 'Заметка обновлена' : 'Заметка сохранена в дневнике');
      else if (had) toast('Заметка удалена');
      if (current === 'diary') renderDiaryList();
      renderNoteBtn();
    }, function (err) {
      toast(err.code === 'not_found' ? 'Эта карта уже удалена из дневника' : err.message);
      if (err.code !== 'not_found' && text) setTimeout(function () { openNote(uid); $('note-input').value = text; updateNoteCount(); }, 300);   // не теряем набранный текст
    });
  }

  $('note-input').addEventListener('input', updateNoteCount);
  $('note-input').addEventListener('keydown', function (e) {   // Ctrl/Cmd+Enter — сохранить
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('dlg-note').close('save'); }
  });
  $('dlg-note').addEventListener('close', function () {
    if (this.returnValue === 'save') saveNote($('note-input').value);
    else if (this.returnValue === 'delete') saveNote('');
  });

  /* ================= пятая стихия: проверка возраста (до подписки — заглушка) ================= */
  function fullYears(birth) {   // полных лет на сегодня; birth = 'ГГГГ-ММ-ДД'
    var p = birth.split('-').map(Number), now = new Date(), m = now.getMonth() + 1;
    var age = now.getFullYear() - p[0];
    if (m < p[1] || (m === p[1] && now.getDate() < p[2])) age--;
    return age;
  }
  function renderLove(edit) {
    var pr = G.state.profile, done = !!(pr && pr.adult) && edit !== true;
    $('form-love').hidden = done;
    $('love-done').hidden = !done;
    $('err-love').textContent = '';
    $('in-birth').max = G.todayKey();
    if (pr) { $('in-birth').value = pr.birth || ''; $('in-gender').value = pr.gender || ''; $('in-country').value = pr.country || ''; }
  }
  $('form-love').addEventListener('submit', function (e) {
    e.preventDefault();
    var birth = $('in-birth').value, gender = $('in-gender').value, country = $('in-country').value, err = $('err-love');
    var age = /^\d{4}-\d{2}-\d{2}$/.test(birth) ? fullYears(birth) : NaN;
    if (!birth) { err.textContent = 'Укажите дату рождения'; return; }
    if (!(age >= 0 && age <= 110)) { err.textContent = 'Проверьте дату рождения'; return; }
    if (!gender) { err.textContent = 'Выберите пол'; return; }
    if (!country) { err.textContent = 'Выберите страну'; return; }
    if (age < 18) {   // данные несовершеннолетних не отправляем; прежнюю анкету на сервере стираем
      err.textContent = 'Стихия «Любовь» доступна с 18 лет. Четыре стихии всегда с вами.';
      if (G.state.profile) G.api('profile', { clear: true }).then(function (d) { G.applyMe(d.me); G.save(); }, function () {});
      return;
    }
    var btn = this.querySelector('button[type="submit"], button:not([type])');
    if (btn) btn.disabled = true;
    err.textContent = '';
    G.saveProfile(birth, gender, country).then(function (adult) {
      if (!adult) { err.textContent = 'Стихия «Любовь» доступна с 18 лет. Четыре стихии всегда с вами.'; return; }
      renderLove();
      window.scrollTo(0, 0);
    }, function (e2) { err.textContent = e2.message; }).finally(function () { if (btn) btn.disabled = false; });
  });
  $('btn-love-edit').addEventListener('click', function () { renderLove(true); });

  /* ================= дневник ================= */
  function entryHtml(e, demo) {
    var note = '';
    if (e.note) note = demo
      ? '<div class="note"><span>Моя заметка</span>' + esc(e.note) + '</div>'
      : '<button class="note" type="button" data-uid="' + esc(e.uid) + '" title="Изменить заметку"><span>Моя заметка</span>' + esc(e.note) + '</button>';
    else if (!demo) note = '<button class="note-add" type="button" data-uid="' + esc(e.uid) + '">✎ Добавить заметку</button>';
    return '<div class="entry' + (demo ? ' demo' : '') + '">' +
      '<img src="' + esc(e.image) + '" alt="">' +
      '<div><div class="meta">' + esc(e.elementName) + '<span>' + fmtDate(e.ts) + '</span></div><q>' + esc(e.text) + '</q>' +
      (e.detail ? '<p class="detail">' + esc(e.detail) + '</p>' : '') + note + '</div>' +
      (demo ? '<span class="badge">демо</span>' : '<button class="del" type="button" data-uid="' + esc(e.uid) + '" aria-label="Удалить запись">×</button>') +
      '</div>';
  }

  var lastWeek = null;
  function renderWeek() {
    G.weekSummary().then(drawWeek, function () { $('week').hidden = true; });
  }
  function drawWeek(sum) {
    lastWeek = sum;
    $('week').hidden = !sum.total;
    if (!sum.total) { weekBlob = null; return; }
    var from = new Date(sum.from), to = new Date(sum.to), dm = { day: 'numeric', month: 'long' };
    $('week-range').textContent = from.getMonth() === to.getMonth()
      ? from.getDate() + '–' + to.toLocaleDateString('ru-RU', dm)
      : from.toLocaleDateString('ru-RU', dm) + ' – ' + to.toLocaleDateString('ru-RU', dm);
    $('week-tiles').innerHTML = [[sum.total, 'карт'], [sum.activeDays, plural(sum.activeDays, DAYS) + ' с картой'], [sum.streak.count, plural(sum.streak.count, DAYS) + ' подряд']]
      .map(function (t) { return '<div><b>' + t[0] + '</b><span>' + t[1] + '</span></div>'; }).join('');
    var max = Math.max.apply(null, sum.elements.map(function (e) { return e.count; }).concat([1]));
    $('week-bars').innerHTML = sum.elements.map(function (el) {
      var color = Share.ELEMENT_COLORS[el.id] || 'var(--gold)';
      return '<span class="nm">' + esc(el.name) + '</span><span class="tr"><i class="' + (el.count ? '' : 'zero') + '" style="width:' + (100 * el.count / max) + '%;background:' + color + '"></i></span><span class="n">' + el.count + '</span>';
    }).join('');
    $('week-top').textContent = sum.top ? 'Стихия недели — ' + sum.top.name : '';
    weekBlob = Share.renderWeek(sum);   // рисуем заранее: меню «Поделиться» открывается только сразу после нажатия
    weekBlob.catch(function () {});
  }
  $('btn-share-week').addEventListener('click', function () {
    goal('share', { what: 'week' });
    var b = this; b.disabled = true;
    var text = 'Моя неделя с картами в игре «Волпень». Попробуй и ты: ' + G.inviteLink();
    shareImage(weekBlob || (lastWeek ? Share.renderWeek(lastWeek) : Promise.reject(new Error('нет итогов'))), 'nedelya-s-kartami.jpg', text).then(function (how) {
      if (how === 'shared') toast('Спасибо, что делитесь!' + rewardInvite());
      else if (how === 'downloaded') toast('Картинка сохранена — её можно выложить в сторис');
    }, function () { toast('Не удалось подготовить картинку'); }).then(function () { b.disabled = false; });
  });

  function renderDiary() {
    renderWeek();
    if (!G.state.diaryLoaded) $('diary-list').innerHTML = '<div class="empty">Загружаем дневник…</div>';
    else renderDiaryList();
    G.loadDiary(false).then(renderDiaryList, function (err) {
      if (!G.state.diaryLoaded) $('diary-list').innerHTML = '<div class="empty">' + esc(err.message) + '<br><button class="btn small" type="button" id="btn-diary-retry">Повторить</button></div>';
    });
  }
  function renderDiaryList() {
    var list = G.state.diary;
    $('btn-clear-diary').hidden = !list.length;
    $('diary-list').innerHTML = list.length ? list.map(function (e) { return entryHtml(e, false); }).join('')
      : '<div class="empty">Карт пока нет.<br><a class="btn small" href="#game">Вытянуть карту</a></div>';
    $('btn-diary-more').hidden = !G.state.diaryMore;
  }
  $('btn-diary-more').addEventListener('click', function () {
    var b = this; b.disabled = true;
    G.loadDiary(true).then(renderDiaryList, function (err) { toast(err.message); }).finally(function () { b.disabled = false; });
  });
  $('diary-list').addEventListener('click', function (e) {
    if (e.target.id === 'btn-diary-retry') { renderDiary(); return; }
    var n = e.target.closest('.note, .note-add');
    if (n && n.dataset.uid) { openNote(n.dataset.uid); return; }
    var b = e.target.closest('.del'); if (!b) return;
    var entry = G.findEntry(b.dataset.uid);
    if (entry && entry.note && !confirm('Удалить карту вместе с заметкой?')) return;
    b.disabled = true;
    G.removeEntry(b.dataset.uid).then(function () { renderDiaryList(); renderWeek(); toast('Запись удалена'); },
      function (err) { b.disabled = false; toast(err.message); });
  });
  $('btn-clear-diary').addEventListener('click', function () {
    if (!confirm('Удалить все карты и заметки из дневника? На других устройствах они тоже исчезнут.')) return;
    G.clearDiary().then(function () { renderDiaryList(); renderWeek(); }, function (err) { toast(err.message); });
  });

  /* ================= кошелёк ================= */
  function renderWallet() {
    var a = G.attempts(), shop = G.shop();
    $('wallet-sum').innerHTML = esc(rub(shop.balance).replace(/\u00a0₽$/, '')) + ' <small>₽</small>';
    $('wallet-test').hidden = !shop.pay.test;
    $('wallet-attempts').textContent = a.left + ' из ' + a.total;
    $('wallet-extra').textContent = a.extraBought ? 'куплено на сегодня' : 'не куплено';
    var sub = shop.sub;
    $('wallet-sub').textContent = sub ? 'до ' + fmtDay(sub.ends) : 'не оформлена';
    $('wallet-renew-row').hidden = !sub;
    if (sub) $('wallet-renew').checked = !!sub.renew;
    var note = $('wallet-sub-note');
    note.hidden = !sub;
    if (sub) {
      var left = sub.days_left + ' ' + plural(sub.days_left, DAYS);
      note.textContent = sub.renew
        ? (shop.balance >= sub.price ? 'Через ' + left + ' продлится с баланса на тот же срок (' + rub(sub.price) + ').'
          : 'Осталось ' + left + '. Чтобы подписка продлилась сама, на балансе к этому дню должно быть ' + rub(sub.price) + '.')
        : 'Осталось ' + left + '. Автопродление выключено.';
    }
    $('btn-sub').textContent = sub ? 'Продлить подписку' : 'Подписка «Плюс» — 6 попыток в день';
    renderPayList(G.state.wallet ? G.state.wallet.history : null);
    G.loadWallet().then(function (w) { if (current === 'wallet') { renderPayList(w.history); $('wallet-sum').innerHTML = esc(rub(w.balance).replace(/\u00a0₽$/, '')) + ' <small>₽</small>'; } },
      function () { /* без связи — что есть */ });
  }
  function renderPayList(items) {
    if (!items) { $('pay-list').innerHTML = ''; $('pay-empty').hidden = true; return; }
    var ST = { paid: ['Оплачено', ''], 'new': ['Ожидает оплаты', 'wait'], expired: ['Не оплачено', 'bad'], refunded: ['Возвращено', 'bad'] };
    $('pay-list').innerHTML = items.map(function (h) {
      var st = h.kind === 'payment' ? (h.note === 'product_unavailable' && h.status === 'paid' ? ['Оплачено, деньги на балансе', ''] : ST[h.status] || [h.status, ''])
        : [h.amount < 0 ? 'Списано' : 'Зачислено', ''];
      var minus = h.kind !== 'payment' && h.amount < 0;
      return '<div class="pay"><b>' + esc(h.title) + (h.test ? '<span class="test">тест</span>' : '') + '</b>' +
        '<span class="amt' + (minus ? ' minus' : '') + '">' + (minus ? '−' : h.kind === 'payment' ? '' : '+') + esc(rub(Math.abs(h.amount))) + '</span>' +
        '<span class="when">' + fmtDate(h.ts) + '</span><span class="st ' + st[1] + '">' + esc(st[0]) + '</span></div>';
    }).join('');
    $('pay-empty').hidden = items.length > 0;
  }

  /* ================= профиль ================= */
  function renderProfile() {
    var u = G.state.user;
    $('p-avatar').textContent = (u.name[0] || '?').toUpperCase();
    $('p-name').textContent = u.name;
    $('p-email').textContent = TG && u.email ? u.email + ' · Telegram'
      : u.email || (u.phone ? fmtPhone(String(u.phone).replace(/\D/g, '').slice(-10)) : u.tg ? 'Вход через Telegram' : '');
    if (TG) {   // подписку, оформленную на сайте, показываем; купить её в Telegram нельзя
      $('p-link').hidden = !!u.email;
      var sub = G.shop().sub;
      $('p-sub').hidden = !sub;
      if (sub) $('p-sub').textContent = 'Подписка «Плюс» до ' + fmtDay(sub.ends);
    }
    $('p-since').textContent = 'В игре с ' + fmtDate(u.since);
    var st = G.streak();
    $('p-streak').textContent = st.best ? 'Серия: ' + st.count + ' ' + plural(st.count, DAYS) + ' · лучшая: ' + st.best : '';
    $('set-vibro').checked = !!G.state.settings.vibro;
    if (TG) renderRemind();
    $('invite-link').value = G.inviteLink();
    var a = G.attempts();
    $('invite-note').textContent = !a.bonus ? '' : a.bonusReason === 'invite'
      ? 'Друг пришёл по вашей ссылке — подарочная попытка на сегодня уже у вас.'
      : 'Сегодня у вас подарочная попытка от друга.';
    renderInstall();
  }
  $('btn-invite').addEventListener('click', shareInvite);
  $('invite-link').addEventListener('focus', function () { this.select(); });
  $('set-vibro').addEventListener('change', function (e) { G.state.settings.vibro = e.target.checked; G.save(); });

  /* ---- напоминание «Карта дня готова» от бота (только Telegram) ---- */
  var REMIND_DEFAULT_HOUR = 10;
  function renderRemind() {
    var r = G.remind(), on = !!(r && r.on);
    $('set-remind').checked = on;
    $('remind-time').hidden = !on;
    $('set-remind-hour').value = String(r ? r.hour : REMIND_DEFAULT_HOUR);
    var note = $('remind-note');
    note.hidden = !on;
    note.textContent = !on ? '' : r.blocked
      ? 'Бот не смог вам написать — похоже, он остановлен в Telegram. Выключите и снова включите напоминание.'
      : 'Бот @' + TG.bot + ' напишет в ' + String(r.hour).padStart(2, '0') + ':00, если в этот день вы ещё не тянули карту.';
  }
  // Боту нужно разрешение писать в личку: если игра открыта не из чата с ботом, Telegram спросит игрока сам
  function askWriteAccess() {
    return new Promise(function (resolve) {
      if ((TG.user && TG.user.allows_write_to_pm) || !tgAtLeast('6.9')) { resolve(true); return; }
      try { TGW.requestWriteAccess(function (ok) { if (ok) TG.user.allows_write_to_pm = true; resolve(!!ok); }); }
      catch (e) { resolve(true); }
    });
  }
  function saveRemind(on, hour) {
    var sw = $('set-remind'), sel = $('set-remind-hour');
    sw.disabled = sel.disabled = true;
    return G.setRemind(on, hour).then(function (r) {
      renderRemind();
      if (TGW.HapticFeedback) TGW.HapticFeedback.notificationOccurred('success');
      goal('remind', { on: !!on, hour: r ? r.hour : null });
      return r;
    }, function (err) { renderRemind(); toast(err.message); }).then(function (r) { sw.disabled = sel.disabled = false; return r; });
  }
  if (TG) {
    $('set-remind').addEventListener('change', function (e) {
      var on = e.target.checked;
      if (!on) { saveRemind(false).then(function (r) { if (r) toast('Напоминания выключены'); }); return; }
      askWriteAccess().then(function (ok) {
        if (!ok) { e.target.checked = false; toast('Без разрешения бот не сможет прислать напоминание'); return; }
        var r = G.remind();
        saveRemind(true, r ? r.hour : REMIND_DEFAULT_HOUR).then(function (x) {
          if (x) toast('Готово! Напомним в ' + String(x.hour).padStart(2, '0') + ':00, если карта дня ещё не открыта');
        });
      });
    });
    $('set-remind-hour').addEventListener('change', function (e) { saveRemind(true, e.target.value); });
  }
  // Предложение после карты: «Напомнить завтра?» — тем, кто напоминания ещё ни разу не настраивал.
  // Время — час, в который человек играет сейчас (привычка), ночью — 10:00. «Не надо» — снова не раньше чем через 7 дней, не больше двух отказов.
  var OFFER_GAP_MS = 7 * 864e5, OFFER_MAX_NO = 2;
  function offerHour() { var h = new Date().getHours(); return h < 6 ? REMIND_DEFAULT_HOUR : h; }
  function renderRemindOffer() {
    var box = $('remind-offer'), ask = G.state.remindAsk || {};
    var show = !!TG && !!G.state.me && G.remind() === null && (ask.n || 0) < OFFER_MAX_NO && !(ask.ts && Date.now() - ask.ts < OFFER_GAP_MS);
    box.hidden = !show;
    if (!show) return;
    var h = offerHour();
    box.dataset.hour = h;
    $('remind-offer-text').textContent = 'Бот напишет в ' + String(h).padStart(2, '0') + ':00' + (h === new Date().getHours() ? ' — в это время вы играли сегодня. ' : '. ') +
      'Только если карта ещё не открыта. Время можно поменять в профиле.';
    if (ask.shown !== G.todayKey()) { G.state.remindAsk = Object.assign({}, ask, { shown: G.todayKey() }); G.save(); G.track('remind_ask'); }
  }
  if (TG) {
    $('btn-offer-yes').addEventListener('click', function () {
      var box = $('remind-offer'), h = +box.dataset.hour || REMIND_DEFAULT_HOUR, btns = box.querySelectorAll('button');
      askWriteAccess().then(function (ok) {
        if (!ok) { toast('Без разрешения бот не сможет прислать напоминание'); return; }
        btns.forEach(function (x) { x.disabled = true; });
        return saveRemind(true, h).then(function (r) {
          btns.forEach(function (x) { x.disabled = false; });
          if (!r) return;
          box.hidden = true;
          G.track('remind_yes');
          toast('Готово! Завтра в ' + String(r.hour).padStart(2, '0') + ':00 напомним, если карта ещё не открыта');
        });
      });
    });
    $('btn-offer-no').addEventListener('click', function () {
      var ask = G.state.remindAsk || {};
      G.state.remindAsk = Object.assign({}, ask, { n: (ask.n || 0) + 1, ts: Date.now() });
      G.save();
      $('remind-offer').hidden = true;
      toast('Хорошо. Включить напоминание можно в профиле');
    });
  }
  $('btn-howto').addEventListener('click', function () { openOnboard(); });
  $('btn-logout').addEventListener('click', function () {
    if (!confirm('Выйти из аккаунта на этом устройстве? Дневник и заметки сохранятся — войдите с той же почтой, и они вернутся.')) return;
    var b = this; b.disabled = true;
    G.logout().then(function () {
      b.disabled = false;
      leaveGame(); setState('idle'); lastEntry = null;
      $('form-start').reset(); loginEmail = '';
      location.hash = '#login';
      route();
    });
  });

  /* ================= Telegram: привязка почты ================= */
  // mode 'login' — с экрана новичка («уже играю на сайте»), 'profile' — из профиля (аккаунт без почты).
  // Сервер сам решает: записать почту в этот аккаунт, подключить Telegram к аккаунту сайта или перенести дневник туда.
  var linkMode = 'profile', linkEmail = '';
  function linkStep(n) {
    $('link-step1').hidden = n !== 1; $('link-step2').hidden = n !== 2;
    $('err-link1').textContent = ''; $('err-link2').textContent = '';
  }
  function openLink(mode) {
    linkMode = mode;
    $('link-title').textContent = mode === 'login' ? 'Вход по почте' : 'Привязать почту';
    $('link-desc').textContent = mode === 'login'
      ? 'Укажите почту, с которой играете на сайте. Пришлём код — и дальше игра в Telegram будет открываться сразу в вашем аккаунте, с дневником и подпиской.'
      : 'Пришлём код на почту. Если на volpen.ru уже есть аккаунт с этой почтой, дневник, серия и приглашения отсюда перейдут в него, а подписка с сайта заработает и здесь. Имя останется как на сайте.';
    $('link-consent-row').hidden = mode !== 'login';   // вход в аккаунт сайта: добавляем Telegram ID — нужно согласие v5
    $('link-consent').checked = false;
    linkStep(1); $('link-code').value = '';
    if (linkEmail) $('link-email').value = linkEmail;
    $('dlg-link').showModal();
    $('link-email').focus();
  }
  if (TG) {
    $('btn-tg-have').addEventListener('click', function () { openLink('login'); });
    $('btn-link').addEventListener('click', function () { openLink('profile'); });
    [].forEach.call(document.querySelectorAll('#dlg-link [data-close]'), function (b) {
      b.addEventListener('click', function () { $('dlg-link').close(); });
    });
    $('link-step1').addEventListener('submit', function (e) {
      e.preventDefault();
      var form = this, email = $('link-email').value.trim().toLowerCase(), err = $('err-link1');
      if (form.dataset.busy) return;
      if (!EMAIL_RE.test(email)) { err.textContent = 'Проверьте адрес почты'; $('link-email').focus(); return; }
      if (linkMode === 'login' && !$('link-consent').checked) { err.textContent = 'Нужно согласие на обработку персональных данных'; return; }
      err.textContent = '';
      setBusy(form, true, 'Отправляем письмо…');
      requestCode(email).then(function () {
        linkEmail = email; $('link-sent').textContent = email;
        linkStep(2); $('link-code').focus();
      }, function (e2) { err.textContent = e2.message; }).finally(function () { setBusy(form, false); });
    });
    $('link-resend').addEventListener('click', function () {
      var b = this; b.disabled = true;
      requestCode(linkEmail).then(function () {
        $('err-link2').textContent = ''; toast('Отправили новое письмо'); $('link-code').value = ''; $('link-code').focus();
      }, function (e) { $('err-link2').textContent = e.message; });
      setTimeout(function () { b.disabled = false; }, 30000);
    });
    $('link-back').addEventListener('click', function () { linkStep(1); $('link-email').select(); });
    $('link-code').addEventListener('input', function (e) {
      e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6);
      if (e.target.value.length === 6) $('link-step2').requestSubmit();
    });
    $('link-step2').addEventListener('submit', function (e) {
      e.preventDefault();
      var form = this, code = $('link-code').value, err = $('err-link2');
      if (form.dataset.busy) return;
      if (code.length < 4) { err.textContent = 'Введите код из письма — 6 цифр'; $('link-code').select(); return; }
      setBusy(form, true, 'Проверяем…');
      G.tgLink(linkEmail, code, linkMode === 'login' && $('link-consent').checked).then(function (result) {
        goal('tg_link', { result: result });
        $('dlg-link').close();
        toast({ attached: 'Почта привязана. Теперь с ней можно входить и на сайте volpen.ru',
                linked: 'Готово! Вы в своём аккаунте с сайта',
                merged: 'Готово! Аккаунты объединены: дневник из Telegram перенесён',
                same: 'Эта почта уже привязана к вашему аккаунту' }[result] || 'Готово!');
        if (current === 'login') { location.hash = '#game'; route(); }
        else if (current === 'profile') renderProfile();
        else route();
      }, function (e2) {
        if (e2.code === 'no_account' && linkMode === 'login') {
          $('dlg-link').close();
          $('err-tg').textContent = 'На сайте нет аккаунта с почтой ' + linkEmail + '. Начните игру здесь — почту можно привязать потом в профиле.';
          return;
        }
        err.textContent = e2.code === 'bad_code' ? 'Неверный код, попробуйте ещё раз' : e2.message;
        $('link-code').select();
      }).finally(function () { setBusy(form, false); });
    });
  }

  /* ================= удаление аккаунта ================= */
  var SUPPORT_EMAIL = 'novak.fml@yandex.ru';
  function eraseStep(n) {
    $('erase-step1').hidden = n !== 1; $('erase-step2').hidden = n !== 2;
    $('err-erase1').textContent = ''; $('err-erase2').textContent = '';
  }
  function openErase() {
    var dlg = $('dlg-erase'), u = G.state.user || {};
    var tgOnly = TG && !u.email;   // аккаунт только из Telegram: подтверждение — сами данные запуска Telegram
    if (!u.email && !tgOnly) { toast('Чтобы удалить аккаунт, напишите на ' + SUPPORT_EMAIL); return; }
    eraseStep(1);
    $('erase-send').textContent = tgOnly ? 'Удалить навсегда' : 'Прислать код на почту';
    $('erase-code').value = '';
    $('erase-email').textContent = u.email;
    var showBalance = function (kop) {
      var has = kop > 0;
      $('erase-balance').hidden = !has;
      $('erase-send').disabled = has;
      if (has) $('erase-balance').innerHTML = 'На балансе ' + esc(rub(kop)) + '. Сначала вернём их вам: напишите на <a href="mailto:' + SUPPORT_EMAIL +
        '?subject=' + encodeURIComponent('Возврат остатка и удаление аккаунта') + '">' + SUPPORT_EMAIL + '</a> с этой почты — вернём остаток и удалим аккаунт.';
    };
    showBalance(G.state.me && G.state.me.wallet ? Number(G.state.me.wallet.balance) || 0 : 0);
    G.refresh().then(function (me) { if (me && me.wallet) showBalance(Number(me.wallet.balance) || 0); }, function () {});
    if (dlg.showModal) dlg.showModal();
    else if (confirm('Удалить аккаунт навсегда? Дневник, заметки и подписка будут стёрты.')) $('erase-send').click();
  }
  $('btn-erase').addEventListener('click', openErase);
  [].forEach.call(document.querySelectorAll('#dlg-erase [data-close]'), function (b) {
    b.addEventListener('click', function () { $('dlg-erase').close(); });
  });
  $('erase-send').addEventListener('click', function () {
    var b = this;
    if (TG && !(G.state.user || {}).email) { doErase(null, b); return; }
    b.disabled = true;
    G.sendCode(G.state.user.email).then(function () { return true; }, function (e) {
      if (e.code === 'code_wait') return true;   // письмо ушло только что — ждём его
      $('err-erase1').textContent = e.message; return false;
    }).then(function (ok) {
      b.disabled = false;
      if (!ok) return;
      if (!$('dlg-erase').open && !$('dlg-erase').showModal) {   // старые браузеры без <dialog>
        var c = prompt('Код из письма на ' + G.state.user.email); if (c) doErase(c, null);
        return;
      }
      eraseStep(2); $('erase-code').focus();
    });
  });
  $('erase-resend').addEventListener('click', function () {
    var b = this; b.disabled = true;
    G.sendCode(G.state.user.email).then(function () {
      $('err-erase2').textContent = ''; toast('Новый код отправлен'); $('erase-code').value = ''; $('erase-code').focus();
    }, function (e) { $('err-erase2').textContent = e.message; });
    setTimeout(function () { b.disabled = false; }, 30000);
  });
  $('erase-code').addEventListener('input', function (e) { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6); });
  $('erase-step2').addEventListener('submit', function (e) {
    e.preventDefault();
    var code = $('erase-code').value;
    if (code.length < 4) { $('err-erase2').textContent = 'Введите код из письма — 6 цифр'; return; }
    doErase(code, $('erase-ok'));
  });
  function doErase(code, btn) {
    if (btn) btn.disabled = true;
    G.erase(code).then(function () {
      goal('erase');
      if ($('dlg-erase').open) $('dlg-erase').close();
      leaveGame(); setState('idle'); lastEntry = null;
      $('form-start').reset(); loginEmail = '';
      location.hash = '#login';
      route();
      if (TG) tgAutoLogin();   // покажет форму для нового входа
      toast('Аккаунт удалён. Спасибо, что были с нами');
    }, function (err) {
      if (btn) btn.disabled = false;
      if (err.code === 'auth') { if ($('dlg-erase').open) $('dlg-erase').close(); return; }
      var box = !$('dlg-erase').open ? null : !$('erase-step2').hidden ? $('err-erase2') : $('err-erase1');
      if (box) { box.textContent = err.message; $('erase-code').select(); } else toast(err.message);
    });
  }

  /* ================= онбординг «Как играть» ================= */
  var obSlides = [].slice.call(document.querySelectorAll('#ob-track .ob-slide'));
  var obDots = [].slice.call(document.querySelectorAll('#ob-dots button'));
  var obIndex = 0, obX = null;

  function obGo(i) {
    obIndex = Math.max(0, Math.min(obSlides.length - 1, i));
    $('ob-track').style.transform = 'translateX(' + (-100 * obIndex) + '%)';
    obSlides.forEach(function (s, k) { s.classList.toggle('active', k === obIndex); s.setAttribute('aria-hidden', String(k !== obIndex)); s.inert = k !== obIndex; });
    obDots.forEach(function (d, k) { d.classList.toggle('on', k === obIndex); d.setAttribute('aria-current', k === obIndex ? 'step' : 'false'); });
    var last = obIndex === obSlides.length - 1;
    $('ob-next').textContent = last ? 'Начать игру' : 'Далее';
    $('ob-skip').style.visibility = last ? 'hidden' : '';
  }

  function openOnboard() {
    obGo(0);
    $('onboard').hidden = false;
    $('app').inert = true;
    document.body.classList.add('no-scroll');
    setTimeout(function () { $('ob-next').focus({ preventScroll: true }); }, 60);
  }

  function closeOnboard() {
    if ($('onboard').hidden) return;
    $('onboard').hidden = true;
    $('app').inert = false;
    document.body.classList.remove('no-scroll');
    G.setOnboarded();
    if (current === 'game' && gameState === 'idle') $('btn-shuffle').focus({ preventScroll: true });
  }

  $('ob-next').addEventListener('click', function () { if (obIndex < obSlides.length - 1) obGo(obIndex + 1); else closeOnboard(); });
  $('ob-skip').addEventListener('click', closeOnboard);
  obDots.forEach(function (d, k) { d.addEventListener('click', function () { obGo(k); }); });
  document.addEventListener('keydown', function (e) {
    if ($('onboard').hidden) return;
    if (e.key === 'ArrowRight') obGo(obIndex + 1);
    else if (e.key === 'ArrowLeft') obGo(obIndex - 1);
    else if (e.key === 'Escape') closeOnboard();
  });
  // свайп между слайдами
  var vp = $('ob-viewport');
  vp.addEventListener('pointerdown', function (e) { obX = e.clientX; });
  vp.addEventListener('pointerup', function (e) {
    if (obX === null) return;
    var dx = e.clientX - obX; obX = null;
    if (Math.abs(dx) > 40) obGo(obIndex + (dx < 0 ? 1 : -1));
  });
  vp.addEventListener('pointercancel', function () { obX = null; });

  /* ================= PWA: установка и офлайн ================= */
  var installPrompt = null;
  var isStandalone = function () { return matchMedia('(display-mode: standalone)').matches || navigator.standalone === true; };
  var isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var bannerHidden = function () { try { return localStorage.getItem('mp_install_hidden') === '1'; } catch (e) { return false; } };

  function renderInstall() {
    var text = $('install-text'), btn = $('btn-install'), steps = $('ios-steps');
    btn.hidden = true; steps.hidden = true;
    // RuStore — только для Android: на iPhone не показываем, а в Android-приложении (WebView) уже установлено
    $('link-rustore').hidden = isIOS || /MKAndroid\//.test(navigator.userAgent);
    if (isStandalone()) text.innerHTML = '<span class="ok">✓ Игра установлена</span> и открыта как приложение.';
    else if (installPrompt) { text.textContent = 'Установите игру: появится иконка на экране, как у обычного приложения.'; btn.hidden = false; }
    else if (isIOS) { text.textContent = 'Чтобы установить игру на iPhone, откройте её в Safari и:'; steps.hidden = false; }
    else text.textContent = 'Откройте игру в Chrome на Android или в Safari на iPhone и добавьте на главный экран. В Chrome и Edge на компьютере — значок установки в адресной строке.';
    var showBanner = !isStandalone() && !bannerHidden() && (installPrompt || isIOS);
    $('install-banner').hidden = !showBanner;
    $('btn-install-banner').textContent = installPrompt ? 'Установить' : 'Как?';
  }

  function doInstall() {
    if (!installPrompt) { location.hash = '#profile'; return; }
    installPrompt.prompt();
    installPrompt.userChoice.finally(function () { installPrompt = null; renderInstall(); });
  }
  $('btn-install').addEventListener('click', doInstall);
  $('btn-install-banner').addEventListener('click', doInstall);
  $('btn-install-close').addEventListener('click', function () {
    try { localStorage.setItem('mp_install_hidden', '1'); } catch (e) {}
    renderInstall();
  });
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); installPrompt = e; renderInstall(); });
  window.addEventListener('appinstalled', function () { installPrompt = null; renderInstall(); toast('Игра установлена — ищите иконку на экране'); });
  window.addEventListener('offline', function () { toast('Нет интернета — новые карты и дневник откроются, когда связь вернётся'); });

  if ('serviceWorker' in navigator && window.isSecureContext) {
    var hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').catch(function () { /* в песочнице превью воркеры запрещены */ });
    navigator.serviceWorker.addEventListener('controllerchange', function () { if (hadController) toast('Приложение обновлено'); hadController = true; });
  }

  /* ================= старт ================= */
  G.init();
  // счётчик воронки: открыл игру; без аккаунта на устройстве; по ссылке-приглашению (?ref= или startapp в Telegram)
  G.track('open');
  if (!G.state.token) G.track('open_new');
  if (!G.state.token && (new URL(location.href).searchParams.get('ref') || (TG && TG.start))) G.track('ref_open');
  (function takeRef() {   // ссылка-приглашение: ?ref=КОД
    var url = new URL(location.href), ref = url.searchParams.get('ref');
    if (!ref) return;
    if (!G.state.user) G.setPendingRef(ref);
    else if (G.state.user.refCode !== ref.toUpperCase()) setTimeout(function () { toast('Вы уже в игре — подарок по ссылке достаётся новым игрокам'); }, 900);
    url.searchParams.delete('ref');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  })();
  // токен перестал действовать (вышли на другом устройстве, истёк срок) — на экран входа
  G.onAuthLost = function () {
    leaveGame(); setState('idle'); lastEntry = null;
    location.hash = '#login'; route();
    if (TG) { tgAutoLogin(); return; }   // в Telegram просто входим заново по данным запуска
    toast('Сессия закончилась — войдите заново');
  };
  // свежие попытки и серия: при запуске и когда приложение снова на экране (мог наступить новый день)
  function syncMe() {
    if (!G.state.token) return;
    G.refresh().then(function () {
      if (current === 'game' && (gameState === 'idle' || gameState === 'limit')) showIdleOrLimit();
      else if (current === 'game') renderAttempts();
      else if (current === 'profile') renderProfile();
      else if (current === 'wallet') renderWallet();
      else if (current === 'love') renderLove();
    }, function () { /* без связи работаем со снимком */ });
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') syncMe(); });
  if (TGW) {   // окно на всю высоту, цвета игры, свайп вниз не закрывает игру посреди тасовки
    try { TGW.ready(); TGW.expand(); } catch (e) {}
    if (tgAtLeast('6.1')) { try { TGW.setHeaderColor('#0b57ad'); TGW.setBackgroundColor('#0d0726'); } catch (e) {} }
    if (tgAtLeast('7.7')) { try { TGW.disableVerticalSwipes(); } catch (e) {} }
  }
  if (!TG) checkPayReturn();
  G.loadDeck('data/predictions.json').catch(function () { /* колода из файла нужна только для картинок по умолчанию */ });
  route();
  if (TG && !G.state.token) tgAutoLogin();
  syncMe();
})();
