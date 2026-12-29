/* Волпень — картинки для шаринга (canvas 1080×1920, формат сторис) */
(function () {
  'use strict';

  var W = 1080, H = 1920;
  var GOLD = '#e2c27a', GOLD2 = '#b8914a', GOLD3 = '#f6e2a8', INK = '#2b1d2f', MUTED = '#bdb2df';
  var ELEMENT_COLORS = { earth: '#9fcf6a', water: '#4fb8ef', air: '#b9d3ff', fire: '#ff8c4a' };
  var imgCache = {};

  function loadImg(src) {
    if (!imgCache[src]) {
      imgCache[src] = new Promise(function (res, rej) {
        var i = new Image(); i.onload = function () { res(i); }; i.onerror = function () { rej(new Error('img ' + src)); }; i.src = src;
      });
    }
    return imgCache[src];
  }

  function fontsReady() {
    if (!document.fonts || !document.fonts.load) return Promise.resolve();
    return Promise.all([
      document.fonts.load('600 80px "Cormorant Garamond"'), document.fonts.load('700 80px "Cormorant Garamond"'),
      document.fonts.load('800 40px "Manrope"'), document.fonts.load('600 40px "Manrope"')
    ]).catch(function () {});
  }

  var SERIF = '"Cormorant Garamond", Georgia, serif', SANS = '"Manrope", "Segoe UI", sans-serif';

  function spaced(s) { return s.split('').join(' '); }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }

  var noise = null;
  function noisePattern(ctx) {
    if (!noise) {
      noise = document.createElement('canvas'); noise.width = noise.height = 160;
      var n = noise.getContext('2d'), d = n.createImageData(160, 160);
      for (var i = 0; i < d.data.length; i += 4) {
        var v = 90 + Math.random() * 60;
        d.data[i] = v + 20; d.data[i + 1] = v; d.data[i + 2] = v - 10; d.data[i + 3] = Math.random() < 0.5 ? Math.random() * 26 : 0;
      }
      n.putImageData(d, 0, 0);
    }
    return ctx.createPattern(noise, 'repeat');
  }

  function wrap(ctx, text, maxW) {
    var words = text.split(/\s+/), lines = [], line = '';
    words.forEach(function (w) {
      var t = line ? line + ' ' + w : w;
      if (ctx.measureText(t).width > maxW && line) { lines.push(line); line = w; } else line = t;
    });
    if (line) lines.push(line);
    return lines;
  }

  // Фон: орнамент + затемнение + синяя полоса с фигурной кромкой и логотипом
  function drawBackground(ctx, img) {
    var orn = img.ornament, k = Math.max(W / orn.width, H / orn.height);
    ctx.drawImage(orn, (W - orn.width * k) / 2, (H - orn.height * k) / 2, orn.width * k, orn.height * k);
    var g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, 'rgba(20,11,51,.35)'); g.addColorStop(1, 'rgba(13,7,38,.9)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    var r = ctx.createRadialGradient(W / 2, H * 0.45, 50, W / 2, H * 0.45, W * 0.8);
    r.addColorStop(0, 'rgba(74,33,131,.45)'); r.addColorStop(1, 'rgba(74,33,131,0)');
    ctx.fillStyle = r; ctx.fillRect(0, 0, W, H);

    // полоса: кромка из лендинга (viewBox 1440×100), масштаб по ширине
    var sx = W / 1440, top = 230, sy = 0.9;
    var P = function (x, y) { return [x * sx, top + y * sy]; };
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(W, 0);
    var pts = [[1440, 84], [1290, 80, 1010, 14, 850, 12], [780, 11, 742, 36, 720, 72], [698, 36, 660, 11, 590, 12], [430, 14, 150, 80, 0, 84]];
    ctx.lineTo.apply(ctx, P(1440, 84));
    for (var i = 1; i < pts.length; i++) {
      var c = pts[i]; ctx.bezierCurveTo.apply(ctx, P(c[0], c[1]).concat(P(c[2], c[3]), P(c[4], c[5])));
    }
    ctx.closePath();
    var bg = ctx.createLinearGradient(0, 0, 0, top + 80);
    bg.addColorStop(0, '#0b57ad'); bg.addColorStop(1, '#1170cc');
    ctx.fillStyle = bg; ctx.fill();
    ctx.beginPath(); ctx.moveTo.apply(ctx, P(0, 84));
    var back = [[150, 80, 430, 14, 590, 12], [660, 11, 698, 36, 720, 72], [742, 36, 780, 11, 850, 12], [1010, 14, 1290, 80, 1440, 84]];
    back.forEach(function (c) { ctx.bezierCurveTo.apply(ctx, P(c[0], c[1]).concat(P(c[2], c[3]), P(c[4], c[5]))); });
    ctx.strokeStyle = '#06306f'; ctx.lineWidth = 7; ctx.stroke();

    var wm = img.wordmark, ww = 520, wh = ww * wm.height / wm.width;
    ctx.save(); ctx.shadowColor = 'rgba(6,48,111,.6)'; ctx.shadowOffsetY = 6;
    ctx.drawImage(wm, (W - ww) / 2, 70, ww, wh); ctx.restore();
  }

  // Бумажная карта с подписью, фразой и (необязательно) пояснением снизу
  var paperImg = null;
  function drawPaper(ctx, x, y, w, h, label, text, maxFont, detail) {
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = 60; ctx.shadowOffsetY = 30;
    roundRect(ctx, x, y, w, h, 34);
    var g = ctx.createLinearGradient(0, y, 0, y + h);
    g.addColorStop(0, '#f6f0ea'); g.addColorStop(0.55, '#f0e6e6'); g.addColorStop(1, '#e6d3e2');
    ctx.fillStyle = g; ctx.fill();
    ctx.restore();
    ctx.save(); roundRect(ctx, x, y, w, h, 34); ctx.clip();
    if (paperImg) {   // текстура бумаги из макета поверх градиента
      var pk = Math.max(w / paperImg.width, h / paperImg.height);
      ctx.globalCompositeOperation = 'multiply';
      ctx.drawImage(paperImg, x + (w - paperImg.width * pk) / 2, y + (h - paperImg.height * pk) / 2, paperImg.width * pk, paperImg.height * pk);
    } else { ctx.fillStyle = noisePattern(ctx); ctx.fillRect(x, y, w, h); }
    ctx.restore();
    ctx.strokeStyle = 'rgba(184,145,74,.45)'; ctx.lineWidth = 2; roundRect(ctx, x + 20, y + 20, w - 40, h - 40, 22); ctx.stroke();

    ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
    // подбираем кегль так, чтобы подпись и текст поместились внутри рамки с полями
    var size = (maxFont || 74) + 2, lines, lh, maxW = w - 120, labelH = Math.min(70, h * 0.2);
    var dLines = [], dSize = 0, dlh = 0, gap = 0, blockH;
    do {
      size -= 2;
      ctx.font = '600 ' + size + 'px ' + SERIF;
      lines = wrap(ctx, text, maxW); lh = size * 1.16;
      blockH = labelH + lines.length * lh;
      if (detail) {
        dSize = Math.max(22, Math.round(size * 0.48));
        ctx.font = '500 ' + dSize + 'px ' + SANS;
        dLines = wrap(ctx, detail, maxW - 20); dlh = dSize * 1.42; gap = dSize * 2.2;
        blockH += gap + dLines.length * dlh;
      }
    } while ((blockH > h - Math.max(80, h * 0.14)) && size > 24);
    var cx = x + w / 2, cy = y + (h - blockH) / 2;
    ctx.font = '800 ' + Math.round(labelH * 0.4) + 'px ' + SANS; ctx.fillStyle = '#8a6a8e';
    ctx.fillText(spaced('✦  ' + label.toUpperCase() + '  ✦'), cx, cy + 20);
    ctx.font = '600 ' + size + 'px ' + SERIF; ctx.fillStyle = INK;
    lines.forEach(function (l, i) { ctx.fillText(l, cx, cy + labelH + (i + 0.8) * lh); });
    if (detail) {
      var y0 = cy + labelH + lines.length * lh;
      ctx.font = '600 ' + Math.round(dSize * 0.9) + 'px ' + SANS; ctx.fillStyle = GOLD2;
      ctx.fillText('✦', cx, y0 + gap * 0.62);
      ctx.font = '500 ' + dSize + 'px ' + SANS; ctx.fillStyle = '#5b4560';
      dLines.forEach(function (l, i) { ctx.fillText(l, cx, y0 + gap + (i + 0.8) * dlh); });
    }
  }

  function drawCardImage(ctx, im, cx, cy, w, angle) {
    var h = w * im.height / im.width;
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(angle * Math.PI / 180);
    ctx.shadowColor = 'rgba(0,0,0,.5)'; ctx.shadowBlur = 40; ctx.shadowOffsetY = 20;
    roundRect(ctx, -w / 2, -h / 2, w, h, 26); ctx.fillStyle = '#000'; ctx.fill();
    ctx.shadowColor = 'transparent'; ctx.clip();
    ctx.drawImage(im, -w / 2, -h / 2, w, h);
    ctx.restore();
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(angle * Math.PI / 180);
    ctx.strokeStyle = 'rgba(226,194,122,.8)'; ctx.lineWidth = 3; roundRect(ctx, -w / 2, -h / 2, w, h, 26); ctx.stroke();
    ctx.restore();
  }

  function drawFooter(ctx, line1, line2) {
    ctx.textAlign = 'center';
    ctx.font = '700 64px ' + SERIF; ctx.fillStyle = '#fff'; ctx.fillText(line1, W / 2, 1612);
    ctx.font = '600 32px ' + SANS; ctx.fillStyle = MUTED; ctx.fillText(line2, W / 2, 1666);
    // плашка с адресом
    var label = window.Game.SITE.replace(/^https?:\/\//, ''), pw = 520, ph = 92, px = (W - pw) / 2, py = 1720;
    ctx.save(); ctx.shadowColor = 'rgba(56,211,255,.55)'; ctx.shadowBlur = 30;
    roundRect(ctx, px, py, pw, ph, 24);
    var b = ctx.createLinearGradient(px, 0, px + pw, 0); b.addColorStop(0, '#38d3ff'); b.addColorStop(1, '#d24dff');
    ctx.fillStyle = b; ctx.fill(); ctx.restore();
    roundRect(ctx, px + 4, py + 4, pw - 8, ph - 8, 20); ctx.fillStyle = '#122a6e'; ctx.fill();
    ctx.font = '800 38px ' + SANS; ctx.fillStyle = '#fff'; ctx.fillText(label, W / 2, py + 60);
  }

  function setup() {
    var c = document.createElement('canvas'); c.width = W; c.height = H;
    var paper = loadImg('assets/paper.webp').catch(function () { return null; });   // без текстуры — запасной шум
    return Promise.all([fontsReady(), loadImg('assets/ornament-blur.jpg'), loadImg('assets/volpen-wordmark.png'), paper])
      .then(function (r) { paperImg = r[3]; return { canvas: c, ctx: c.getContext('2d'), img: { ornament: r[1], wordmark: r[2] } }; });
  }

  function toBlob(canvas) {
    return new Promise(function (res) { canvas.toBlob(function (b) { res(b); }, 'image/jpeg', 0.9); });
  }

  function fmtDay(ts) { return new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }); }

  var Share = {
    ELEMENT_COLORS: ELEMENT_COLORS,

    // Картинка одной карты
    renderCard: function (entry) {
      return Promise.all([setup(), loadImg(entry.image)]).then(function (r) {
        var s = r[0], ctx = s.ctx, card = r[1];
        drawBackground(ctx, s.img);
        drawCardImage(ctx, card, 300, 860, 440, -13);
        drawPaper(ctx, 360, 480, 580, 800, entry.elementName, entry.text, 72, entry.detail);
        drawFooter(ctx, 'Моя карта дня', fmtDay(entry.ts));
        return toBlob(s.canvas);
      });
    },

    // Картинка итогов недели
    renderWeek: function (sum) {
      var imgs = sum.top ? [loadImg(sum.top.image)] : [];
      return Promise.all([setup()].concat(imgs)).then(function (r) {
        var s = r[0], ctx = s.ctx;
        drawBackground(ctx, s.img);
        ctx.textAlign = 'center';
        ctx.font = '800 30px ' + SANS; ctx.fillStyle = '#38d3ff'; ctx.fillText(spaced('ИТОГИ НЕДЕЛИ'), W / 2, 420);
        var from = new Date(sum.from), to = new Date(sum.to);
        var range = from.getMonth() === to.getMonth()
          ? from.getDate() + '–' + to.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })
          : from.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' }) + ' – ' + to.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
        ctx.font = '700 84px ' + SERIF; ctx.fillStyle = '#fff'; ctx.fillText(range, W / 2, 510);

        // три плитки
        var tiles = [[sum.total, 'карт'], [sum.activeDays, 'дней с картой'], [sum.streak.count, 'дней подряд']];
        tiles.forEach(function (t, i) {
          var tw = 290, th = 200, tx = 75 + i * (tw + 20), ty = 570;
          roundRect(ctx, tx, ty, tw, th, 26); ctx.fillStyle = 'rgba(46,24,96,.9)'; ctx.fill();
          ctx.strokeStyle = 'rgba(226,194,122,.7)'; ctx.lineWidth = 2; ctx.stroke();
          ctx.font = '700 104px ' + SERIF; ctx.fillStyle = GOLD3; ctx.fillText(String(t[0]), tx + tw / 2, ty + 98);
          ctx.font = '600 30px ' + SANS; ctx.fillStyle = MUTED; ctx.fillText(t[1], tx + tw / 2, ty + 172);
        });

        // полоски по стихиям
        var max = Math.max.apply(null, sum.elements.map(function (e) { return e.count; }).concat([1]));
        sum.elements.forEach(function (el, i) {
          var y = 860 + i * 78;
          ctx.textAlign = 'left'; ctx.font = '700 40px ' + SERIF; ctx.fillStyle = '#fff'; ctx.fillText(el.name, 110, y + 30);
          roundRect(ctx, 330, y, 560, 36, 18); ctx.fillStyle = 'rgba(189,178,223,.15)'; ctx.fill();
          if (el.count) { roundRect(ctx, 330, y, Math.max(36, 560 * el.count / max), 36, 18); ctx.fillStyle = ELEMENT_COLORS[el.id] || GOLD; ctx.fill(); }
          ctx.textAlign = 'right'; ctx.font = '800 36px ' + SANS; ctx.fillStyle = GOLD3; ctx.fillText(String(el.count), 970, y + 31);
        });

        if (sum.top) {
          ctx.textAlign = 'center'; ctx.font = '600 34px ' + SANS; ctx.fillStyle = MUTED;
          ctx.fillText('Стихия недели — ' + sum.top.name, W / 2, 1218);
          drawCardImage(ctx, r[1], 270, 1395, 200, -8);
          drawPaper(ctx, 400, 1252, 560, 290, sum.top.name, sum.top.last.text, 38);
        }
        drawFooter(ctx, 'Моя неделя с картами', 'Игра-антидепрессант «Волпень»');
        return toBlob(s.canvas);
      });
    }
  };

  window.Share = Share;
})();
