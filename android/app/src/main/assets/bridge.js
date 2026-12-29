/* Встраивается в страницу игры приложением Android (MainActivity).
   В WebView нет системного «Поделиться» и скачивания blob-файлов — подменяем их нативным мостом window.MKAndroid.
   Код сайта при этом не меняется: app.js сам выбирает navigator.share, если он есть. */
(function () {
  var A = window.MKAndroid;
  if (!A || window.__mkAndroid) return;
  window.__mkAndroid = true;
  document.documentElement.classList.add('in-android');

  function def(obj, name, fn) {
    try { Object.defineProperty(obj, name, { value: fn, configurable: true, writable: true }); } catch (e) { obj[name] = fn; }
  }

  def(navigator, 'canShare', function (data) { return !!data; });
  def(navigator, 'share', function (data) {
    data = data || {};
    var text = [data.text, data.url].filter(Boolean).join(' ');
    return new Promise(function (resolve, reject) {
      var f = data.files && data.files[0];
      if (!f) { A.shareText(text, data.title || ''); resolve(); return; }
      var r = new FileReader();
      r.onload = function () {
        var s = String(r.result), b64 = s.slice(s.indexOf(',') + 1);
        if (A.shareFile(b64, f.type || 'image/jpeg', f.name || 'card.jpg', text)) resolve();
        else reject(new Error('share failed'));
      };
      r.onerror = function () { reject(r.error || new Error('read failed')); };
      r.readAsDataURL(f);
    });
  });

  // буфер обмена в WebView может требовать разрешения — пишем через систему
  var clip = navigator.clipboard || {};
  def(clip, 'writeText', function (t) { return A.copyText(String(t)) ? Promise.resolve() : Promise.reject(new Error('copy failed')); });
  if (!navigator.clipboard) def(navigator, 'clipboard', clip);

  // установка PWA в приложении не нужна
  var st = document.createElement('style');
  st.textContent =
    '#install-banner{display:none!important}' +
    '.install-card #install-text,.install-card #btn-install,.install-card #ios-steps{display:none!important}' +
    '.install-card::before{content:"\\2713  Игра установлена как приложение для Android \\00B7  версия %%VER%%";display:block;color:#7fe3b0;font-weight:700}';
  (document.head || document.documentElement).appendChild(st);
})();
