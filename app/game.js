/* Волпень — логика игры через сервер.
   Попытки, выбор карты, дневник, заметки, серия, баланс и подписка живут на сервере (n8n + MySQL) и одинаковы на всех устройствах.
   Оплата — через Robokassa: сервер выставляет подписанный счёт, приложение уходит на страницу оплаты и после возврата
   опрашивает статус счёта (деньги зачисляет только сервер по уведомлению Robokassa).
   На устройстве храним только токен входа, последний снимок профиля (чтобы экран рисовался сразу) и настройки.
   Интерфейс прежний: синхронные attempts()/streak()/findEntry() читают снимок, действия возвращают Promise. */
(function () {
  'use strict';

  var API = 'https://api.volpen.ru/webhook/mk/v1';
  // Telegram Mini App: есть подписанные данные запуска (initData) → вход через Telegram (op tg_login), без почты.
  // Хранилище на устройстве своё: аккаунт привязан к пользователю Telegram, а не к браузеру.
  var TGW = window.Telegram && window.Telegram.WebApp;
  var TG = TGW && TGW.initData ? {
    initData: TGW.initData,
    user: (TGW.initDataUnsafe && TGW.initDataUnsafe.user) || {},   // только подсказки (имя); проверяет подпись сервер
    start: (TGW.initDataUnsafe && TGW.initDataUnsafe.start_param) || null,
    bot: 'volpen_game_bot'
  } : null;
  var CONSENT_VERSION = 'v5';       // редакция согласия и политики, которую принимает игрок
  var KEY = TG ? 'mk_api_v1_tg' : 'mk_api_v1';   // токен и снимок
  var LEGACY_KEY = 'mp_session_v1'; // прототип до сервера: берём оттуда имя и телефон для подсказки при входе
  // Гостевая карта (сайт без входа): одна карта в день из открытой колоды, выбирает браузер, на сервер не уходит.
  // При входе по почте её id передаётся в login (guest_card) — сервер записывает её первой картой дня (009_guest_card.sql).
  var GUEST_KEY = 'mk_guest_v1';    // {cardId, day, ts}
  var NOTE_MAX = 500;
  var SITE = 'https://volpen.ru';
  var TIMEOUT_MS = 15000;

  function todayKey(d) {
    d = d || new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function addDays(key, n) {
    var p = key.split('-'), d = new Date(+p[0], +p[1] - 1, +p[2] + n);
    return todayKey(d);
  }
  function deviceTz() {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch (e) { return null; }
  }
  function freshState() {
    return { token: null, me: null, user: null, onboarded: false, profile: null, pendingRef: null, pendingPay: null,
      remindAsk: null,   // предложение напоминаний после карты (Telegram): {n — сколько раз отказались, ts — когда, shown — день показа}
      wallet: null, diary: [], diaryMore: false, diaryTotal: 0, diaryLoaded: false,
      settings: { vibro: true, sound: true } };
  }
  // Ключ нажатия «Оплатить»/«Купить»: сервер по нему не создаёт второй счёт и не списывает дважды
  function idem() {
    var a = new Uint8Array(12);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(a); else for (var i = 0; i < a.length; i++) a[i] = Math.random() * 256;
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  // Ошибка API с кодом сервера: e.code ('auth', 'no_attempts', 'network', …), e.message — текст для человека
  function apiError(code, message, status) {
    var e = new Error(message || 'Ошибка'); e.code = code; e.status = status || 0; return e;
  }
  // Запись дневника в формате интерфейса
  function entryFrom(x) {
    return { uid: x.uid, cardId: x.card_id, elementId: x.element_id, elementName: x.element_name, image: x.image,
      text: x.text, detail: x.detail || '', note: x.note || '', noteTs: x.note_ts || null, ts: x.ts, source: x.source, day: x.day };
  }

  var refreshing = null;

  var FUNNEL_KEY = 'mk_funnel_v1';  // {day, e: [события, уже посчитанные сегодня с этого устройства]}
  var PLATFORM = TG ? 'tg' : /MKAndroid\//.test(navigator.userAgent) ? 'android' : 'web';
  var funnelQueue = [], funnelTimer = null;
  function markFunnel(evs) {
    var day = todayKey(), sent;
    try { sent = JSON.parse(localStorage.getItem(FUNNEL_KEY)); } catch (e) { sent = null; }
    if (!sent || sent.day !== day || !Array.isArray(sent.e)) sent = { day: day, e: [] };
    evs.forEach(function (x) { if (sent.e.indexOf(x) < 0) sent.e.push(x); });
    try { localStorage.setItem(FUNNEL_KEY, JSON.stringify(sent)); } catch (e) {}
  }
  // Отправить накопленное. Без токена — счётчик ничего не знает о человеке. Не дошло — не отмечаем, уйдёт при следующем запуске.
  function flushFunnel(leaving) {
    clearTimeout(funnelTimer);
    if (!funnelQueue.length) return;
    var evs = funnelQueue.splice(0, 10);
    var req = fetch(API + '?op=track', { method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
      keepalive: !!leaving, body: JSON.stringify({ p: PLATFORM, e: evs }) });
    if (leaving) { markFunnel(evs); req.catch(function () {}); }
    else req.then(function (r) { if (r.ok) markFunnel(evs); }, function () {});
    if (funnelQueue.length) funnelTimer = setTimeout(flushFunnel, 1500);
  }
  window.addEventListener('pagehide', function () { flushFunnel(true); });
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') flushFunnel(true); });

  var Game = {
    NOTE_MAX: NOTE_MAX,
    SITE: SITE,
    API: API,
    todayKey: todayKey,
    addDays: addDays,
    state: freshState(),
    legacy: null,          // {name} из прототипа — подставить в форму входа
    deck: null,            // predictions.json: картинки, демо-записи и карта гостя
    deckReady: null,       // Promise загрузки колоды
    cards: [],
    onAuthLost: null,      // интерфейс подписывается: токен больше не действует → на экран входа
    tg: TG,                // не null — игра открыта внутри Telegram

    init: function () {
      try {
        var saved = JSON.parse(localStorage.getItem(KEY));
        // в Telegram снимок чужого пользователя Telegram (общее устройство) не берём — войдём заново
        if (saved && typeof saved === 'object' && !(TG && saved.tgId !== String(TG.user.id)))
          this.state = Object.assign(freshState(), saved, { diary: [], diaryLoaded: false });
      } catch (e) { /* без хранилища — только память */ }
      if (this.state.me) this.applyMe(this.state.me);
      if (TG) return;   // подсказки из прототипа — только для сайта
      try {
        var old = JSON.parse(localStorage.getItem(LEGACY_KEY));
        if (old && old.user) this.legacy = { name: old.user.name || '' };
        if (old && old.pendingRef && !this.state.pendingRef) this.state.pendingRef = old.pendingRef;
        if (old && old.settings) this.state.settings = Object.assign(this.state.settings, old.settings);
      } catch (e) {}
    },

    save: function () {
      var s = this.state;
      var keep = { token: s.token, me: s.me, pendingRef: s.pendingRef, pendingPay: s.pendingPay, settings: s.settings, onboarded: s.onboarded, remindAsk: s.remindAsk,
        tgId: TG ? String(TG.user.id) : undefined };
      try { localStorage.setItem(KEY, JSON.stringify(keep)); } catch (e) {}
    },

    reset: function () {
      var settings = this.state.settings;
      this.state = freshState();
      this.state.settings = settings;
      try { localStorage.removeItem(KEY); localStorage.removeItem(LEGACY_KEY); sessionStorage.removeItem(LEGACY_KEY); } catch (e) {}
    },

    /* ---------- сервер ---------- */
    api: function (op, args) {
      var self = this, ctrl = window.AbortController ? new AbortController() : null;
      var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS) : null;
      var headers = { 'Content-Type': 'application/json' };
      if (this.state.token) headers.Authorization = 'Bearer ' + this.state.token;
      return fetch(API + '?op=' + encodeURIComponent(op), {
        method: 'POST', headers: headers, body: JSON.stringify(args || {}), cache: 'no-store', signal: ctrl ? ctrl.signal : undefined
      }).then(function (res) {
        return res.json().catch(function () { return null; }).then(function (body) {
          if (body && body.ok) return body.data;
          var err = body && body.error ? apiError(body.error.code, body.error.message, res.status)
            : apiError('internal', 'Сервер не отвечает как надо (' + res.status + '). Попробуйте позже', res.status);
          if (err.code === 'auth' && self.state.token) { self.reset(); if (self.onAuthLost) self.onAuthLost(); }
          throw err;
        });
      }, function (e) {
        throw apiError('network', navigator.onLine === false ? 'Нет интернета — карту можно вытянуть, когда связь вернётся'
          : 'Нет связи с сервером. Проверьте интернет и попробуйте ещё раз');
      }).finally(function () { if (timer) clearTimeout(timer); });
    },

    /* ---------- счётчик воронки (010_funnel.sql) ----------
       Сервер хранит только дневные суммы «событие × платформа», без токена, IP и id устройства.
       Каждое событие уходит не чаще раза в день с устройства: отметки в localStorage остаются здесь. */
    track: function (ev) {
      var day = todayKey(), sent;
      try { sent = JSON.parse(localStorage.getItem(FUNNEL_KEY)); } catch (e) { sent = null; }
      if (!sent || sent.day !== day || !Array.isArray(sent.e)) sent = { day: day, e: [] };
      if (sent.e.indexOf(ev) >= 0 || funnelQueue.indexOf(ev) >= 0) return;
      funnelQueue.push(ev);
      clearTimeout(funnelTimer);
      funnelTimer = setTimeout(flushFunnel, 1500);
    },

    applyMe: function (me) {
      var s = this.state;
      s.me = me;
      var u = me.user;
      s.user = { name: u.name, email: u.email || '', phone: u.phone || '', tg: !!u.tg, since: u.since, refCode: u.ref_code };
      s.profile = me.profile ? { birth: me.profile.birth, gender: me.profile.gender, country: me.profile.country, adult: true, at: me.profile.at } : null;
      if (me.onboarded) s.onboarded = true;
    },

    // Свежий профиль с сервера (попытки, серия, анкета). Параллельные вызовы склеиваются в один запрос.
    refresh: function () {
      var self = this;
      if (!this.state.token) return Promise.resolve(null);
      if (refreshing) return refreshing;
      refreshing = this.api('me', { tz: deviceTz() }).then(function (me) {
        self.applyMe(me); self.save(); return me;
      }).finally(function () { refreshing = null; });
      return refreshing;
    },

    /* ---------- вход ---------- */
    // Код входа на почту. Ответ: {email, resend_after (с), ttl_min}
    sendCode: function (email) {
      return this.api('send_code', { email: email });
    },

    login: function (name, email, code) {
      var self = this, guest = this.guestCard();
      return this.api('login', { name: name, email: email, code: code, agree: true, consent_version: CONSENT_VERSION,
        tz: deviceTz(), ref: this.state.pendingRef || undefined, guest_card: guest ? guest.cardId : undefined }).then(function (d) {
        self.state.token = d.token;
        self.state.pendingRef = null;
        self.applyMe(d.me);
        self.save();
        try { localStorage.removeItem(LEGACY_KEY); localStorage.removeItem(GUEST_KEY); } catch (e) {}
        self.legacy = null;
        if (d.guest_saved) self.setOnboarded();   // карту уже тянул — «Как играть» не показываем
        return { welcomed: d.welcomed, newUser: d.new_user, guestSaved: !!d.guest_saved, hadGuest: !!guest };
      });
    },

    /* ---------- гость (сайт без входа) ---------- */
    isGuest: function () { return !TG && !this.state.token; },
    // Гостевая карта за сегодня: {cardId, day, ts} или null
    guestCard: function () {
      if (TG) return null;
      try {
        var g = JSON.parse(localStorage.getItem(GUEST_KEY));
        return g && g.cardId && g.day === todayKey() ? g : null;
      } catch (e) { return null; }
    },
    // Запись для экрана (нужна загруженная колода)
    guestEntry: function () {
      var g = this.guestCard(), c = g && this.cards.filter(function (x) { return x.id === g.cardId; })[0];
      if (!c) return null;
      return { uid: 'guest', cardId: c.id, elementId: c.elementId, elementName: c.elementName, image: c.image,
        text: c.text, detail: c.detail, note: '', noteTs: null, ts: g.ts, source: 'guest', day: g.day, guest: true };
    },
    guestDraw: function () {
      var self = this;
      return (this.deckReady || Promise.reject(new Error('no deck'))).then(function () {
        var had = self.guestEntry();
        if (had) return had;   // одна карта в день
        if (!self.cards.length) throw new Error('empty deck');
        var a = new Uint32Array(1);
        if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(a); else a[0] = Math.floor(Math.random() * 4294967296);
        var c = self.cards[a[0] % self.cards.length];
        try { localStorage.setItem(GUEST_KEY, JSON.stringify({ cardId: c.id, day: todayKey(), ts: Date.now() })); } catch (e) {}
        return self.guestEntry() || { uid: 'guest', cardId: c.id, elementId: c.elementId, elementName: c.elementName, image: c.image,
          text: c.text, detail: c.detail, note: '', noteTs: null, ts: Date.now(), source: 'guest', day: todayKey(), guest: true };
      }).catch(function () {
        throw apiError('network', 'Колода не загрузилась. Проверьте интернет и попробуйте ещё раз');
      });
    },

    // Вход из Telegram. Без agree — «тихий» вход знакомого игрока (новому сервер ответит no_consent);
    // с agree — регистрация с именем и согласиями. Код приглашения: ?ref= из кнопки бота или start_param (его сервер берёт сам).
    tgLogin: function (name, agree) {
      var self = this;
      if (!TG) return Promise.reject(apiError('tg_bad', 'Игра открыта не из Telegram'));
      var args = { init_data: TG.initData, tz: deviceTz(), ref: this.state.pendingRef || undefined };
      if (agree) { args.agree = true; args.name = name; args.consent_version = CONSENT_VERSION; }
      return this.api('tg_login', args).then(function (d) {
        self.state.token = d.token;
        self.state.pendingRef = null;
        self.applyMe(d.me);
        self.save();
        return { welcomed: d.welcomed, newUser: d.new_user };
      });
    },
    // Привязка почты в Telegram (код из письма: сначала sendCode). Ответ result: attached — почта записана в этот аккаунт;
    // linked — Telegram подключён к аккаунту сайта; merged — дневник отсюда перенесён в аккаунт сайта; same — уже было.
    // agree — согласие v5 (обязательно, когда Telegram добавляется к аккаунту сайта: результат linked)
    tgLink: function (email, code, agree) {
      var self = this;
      if (!TG) return Promise.reject(apiError('tg_bad', 'Игра открыта не из Telegram'));
      var args = { init_data: TG.initData, email: email, code: code, tz: deviceTz() };
      if (agree) { args.agree = true; args.consent_version = CONSENT_VERSION; }
      return this.api('tg_link', args).then(function (d) {
        self.state.token = d.token;
        self.state.pendingRef = null;
        self.state.diary = []; self.state.diaryLoaded = false;   // аккаунт мог смениться — дневник загрузим заново
        self.applyMe(d.me);
        self.save();
        return d.result;
      });
    },

    logout: function () {
      var self = this, done = function () { self.reset(); };
      if (!this.state.token) { done(); return Promise.resolve(); }
      return this.api('logout').then(done, done);   // даже без связи выходим на этом устройстве
    },

    // Удаление аккаунта: код из письма (sendCode на почту аккаунта); аккаунт из Telegram без почты — данные запуска Telegram.
    // После успеха — как выход: всё локальное стирается.
    erase: function (code) {
      var self = this, u = this.state.user || {};
      var args = TG && !u.email ? { init_data: TG.initData } : { code: code };
      return this.api('erase', args).then(function () { self.reset(); });
    },

    setPendingRef: function (code) {
      code = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
      if (!code || (this.state.user && this.state.user.refCode === code)) return false;
      this.state.pendingRef = code;
      this.save();
      return true;
    },

    // В Telegram — ссылка t.me/<бот>?startapp=КОД: сразу открывает игру (Main Mini App), код приходит в start_param
    inviteLink: function () {
      var u = this.state.user, code = u && u.refCode ? u.refCode : '';
      if (!code) return TG ? 'https://t.me/' + TG.bot : SITE + '/app/';   // гость: ссылка без подарка
      return TG ? 'https://t.me/' + TG.bot + '?startapp=' + code : SITE + '/app/?ref=' + code;
    },

    /* ---------- попытки и серия (из снимка) ---------- */
    attempts: function () {
      var me = this.state.me, a = me && me.attempts;
      if (this.isGuest()) { var u = this.guestCard() ? 1 : 0; return { base: 1, extra: 0, total: 1, used: u, left: 1 - u, extraBought: false, bonus: 0, bonusReason: '', canBuyExtra: false, extraSize: 2 }; }
      if (!a) return { base: 3, extra: 0, total: 3, used: 0, left: 3, extraBought: false, bonus: 0, bonusReason: '', canBuyExtra: true, extraSize: 2 };
      if (a.day !== todayKey()) {   // наступил новый день, а снимок вчерашний: показываем свежий день и обновляемся
        this.refresh().catch(function () {});
        return { base: a.base, extra: 0, total: a.base, used: 0, left: a.base, extraBought: false, bonus: 0, bonusReason: '', canBuyExtra: true, extraSize: a.extra_size };
      }
      return { base: a.base, extra: a.extra, total: a.total, used: a.used, left: a.left, extraBought: a.extra_bought,
        bonus: a.bonus, bonusReason: a.bonus_reason || '', canBuyExtra: a.can_buy_extra, extraSize: a.extra_size };
    },

    canBuyExtra: function () { return this.attempts().canBuyExtra; },

    /* ---------- деньги: баланс, товары, подписка (из снимка профиля) ---------- */
    shop: function () {
      var me = this.state.me || {};
      return {
        balance: me.wallet ? Number(me.wallet.balance) || 0 : 0,
        sub: me.subscription || null,
        products: (me.products || []).slice().sort(function (a, b) { return a.sort - b.sort; }),
        pay: me.payments || { ready: false, test: true, topup_min: 5000, topup_max: 1500000 }
      };
    },
    product: function (code) { return this.shop().products.filter(function (p) { return p.code === code; })[0] || null; },

    // Кошелёк с историей операций
    loadWallet: function () {
      var self = this;
      return this.api('wallet').then(function (w) {
        self.state.wallet = w;
        if (self.state.me) {
          self.state.me.wallet = { balance: w.balance };
          self.state.me.subscription = w.subscription; self.state.me.products = w.products; self.state.me.payments = w.payments;
          self.save();
        }
        return w;
      });
    },

    // Покупка с баланса (денег хватает)
    buy: function (code) {
      var self = this;
      return this.api('buy', { product: code, idem: idem() }).then(function (d) { self.applyMe(d.me); self.save(); return d.me; });
    },

    // Оплата через Robokassa: {product} — товар (картой доплачивается то, чего нет на балансе) или {amount} — пополнение в рублях.
    // Сервер возвращает подписанные параметры; уходим на страницу оплаты. Номер счёта запоминаем, чтобы проверить его после возврата.
    startPay: function (args) {
      var self = this;
      return this.api('pay', Object.assign({ idem: idem() }, args)).then(function (d) {
        self.state.pendingPay = { inv: d.payment.inv, ts: Date.now(), purpose: d.payment.purpose, product: d.payment.product };
        self.save();
        if (window.VM) window.VM.goal('pay_redirect', { order_price: d.payment.amount / 100, currency: 'RUB', purpose: d.payment.purpose, product: d.payment.product || undefined });
        location.href = d.robokassa.url + '?' + new URLSearchParams(d.robokassa.params).toString();
        return new Promise(function () {});   // страница уходит на Robokassa
      });
    },

    // Статус счёта (после возврата с Robokassa): заодно обновляет профиль — попытки, баланс, подписку
    payStatus: function (inv) {
      var self = this;
      return this.api('pay_status', { inv: String(inv) }).then(function (d) { self.applyMe(d.me); self.save(); return d.payment; });
    },
    clearPendingPay: function () { this.state.pendingPay = null; this.save(); },

    // Напоминание от бота (только в Telegram): {on, hour, blocked} или null — ещё не настраивал
    remind: function () { return (this.state.me && this.state.me.remind) || null; },
    setRemind: function (on, hour) {
      var self = this, args = { on: !!on };
      if (hour !== undefined && hour !== null) args.hour = Number(hour);
      return this.api('remind', args).then(function (d) { self.applyMe(d.me); self.save(); return d.me.remind; });
    },

    setRenew: function (on) {
      var self = this;
      return this.api('sub_renew', { on: !!on }).then(function (d) { self.applyMe(d.me); self.save(); return d.me; });
    },

    streak: function () {
      var st = this.state.me && this.state.me.streak;
      if (!st) return { count: 0, playedToday: false, atRisk: false, best: 0 };
      var stale = this.state.me.today !== todayKey();
      if (stale) {   // снимок со вчера: если вчера играли — серия под угрозой, если нет — уже прервана
        var alive = st.played_today && st.count > 0;
        return { count: alive ? st.count : 0, playedToday: false, atRisk: alive, best: st.best };
      }
      return { count: st.count, playedToday: st.played_today, atRisk: st.at_risk, best: st.best };
    },

    /* ---------- карта ---------- */
    draw: function () {
      var self = this;
      if (this.isGuest()) return this.guestDraw();
      return this.api('draw').then(function (d) {
        var me = self.state.me;
        me.attempts = d.attempts;
        me.streak = d.streak;
        me.today = d.attempts.day;
        var entry = entryFrom(d.entry);
        entry.streak = d.streak.count;
        entry.milestone = d.milestone;
        if (self.state.diaryLoaded) { self.state.diary.unshift(entry); self.state.diaryTotal++; }
        self.save();
        return entry;
      });
    },

    /* ---------- дневник ---------- */
    loadDiary: function (more) {
      var self = this, list = this.state.diary, args = { limit: 30 };
      if (more && list.length) args.before = list[list.length - 1].ts;
      return this.api('diary', args).then(function (d) {
        var items = d.items.map(entryFrom);
        self.state.diary = more ? list.concat(items) : items;
        self.state.diaryMore = d.has_more;
        self.state.diaryTotal = d.total;
        self.state.diaryLoaded = true;
        return self.state.diary;
      });
    },

    findEntry: function (uid) {
      for (var i = 0; i < this.state.diary.length; i++) if (this.state.diary[i].uid === uid) return this.state.diary[i];
      return null;
    },

    removeEntry: function (uid) {
      var self = this;
      return this.api('delete', { uid: uid }).then(function (d) {
        self.state.diary = self.state.diary.filter(function (e) { return e.uid !== uid; });
        self.state.diaryTotal = d.total;
      });
    },

    clearDiary: function () {
      var self = this;
      return this.api('delete', { uid: 'all' }).then(function () { self.state.diary = []; self.state.diaryTotal = 0; self.state.diaryMore = false; });
    },

    // Заметка к карте: пустой текст удаляет заметку. Ответ — обновлённая запись.
    setNote: function (uid, text) {
      var self = this;
      text = String(text || '').trim().slice(0, NOTE_MAX);
      return this.api('note', { uid: uid, note: text }).then(function (x) {
        var e = self.findEntry(uid), fresh = entryFrom(x);
        if (e) { e.note = fresh.note; e.noteTs = fresh.noteTs; }
        return e || fresh;
      });
    },

    // Итоги 7 дней в формате для экрана и картинки «Поделиться»
    weekSummary: function () {
      return this.api('week').then(function (w) {
        var p = function (d) { var a = d.split('-'); return new Date(+a[0], +a[1] - 1, +a[2]).getTime(); };
        var elements = w.elements.map(function (el) {
          return { id: el.id, name: el.name, image: el.image, count: el.count, last: el.last ? entryFrom(el.last) : null };
        });
        var top = null;
        elements.forEach(function (el) { if (el.id === w.top) top = el; });
        return { from: p(w.from), to: Date.now(), total: w.total, activeDays: w.active_days, elements: elements, top: top,
          streak: { count: w.streak.count, playedToday: w.streak.played_today, atRisk: w.streak.at_risk, best: w.streak.best } };
      });
    },

    /* ---------- анкета 18+ и онбординг ---------- */
    saveProfile: function (birth, gender, country) {
      var self = this;
      return this.api('profile', { birth: birth, gender: gender, country: country }).then(function (d) {
        self.applyMe(d.me); self.save(); return d.adult;
      });
    },

    setOnboarded: function () {
      if (this.state.onboarded) return;
      this.state.onboarded = true;
      this.save();
      this.api('onboarded').catch(function () {});
    },

    /* ---------- колода из файла: только для демо-записей и картинок ---------- */
    loadDeck: function (url) {
      var self = this;
      return this.deckReady = fetch(url, { cache: 'no-cache' })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (data) {
          if (!data || !Array.isArray(data.elements)) throw new Error('Неверный формат predictions.json');
          self.deck = data;
          self.cards = [];
          data.elements.forEach(function (el) {
            (el.cards || []).forEach(function (c) {
              if (c && c.id && c.text) self.cards.push({ id: c.id, text: c.text, detail: c.detail || '', elementId: el.id, elementName: el.name, image: el.image });
            });
          });
          return data;
        });
    },

    msUntilMidnight: function () {
      var now = new Date(), next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      return next - now;
    }
  };

  window.Game = Game;
})();
