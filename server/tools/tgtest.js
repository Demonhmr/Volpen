// Сценарный тест входа через Telegram Mini App (op tg_login, erase по init_data) прямо на БД, без n8n.
// Запуск: tools/tgtest.sh. Тестовые tg_id — 8999000000001…8999000000999 (настоящих таких нет) и почты tgtest-N@test.invalid,
// удаляются до и после. Привязка почты (op tg_link) — раздел «Привязка почты», напоминания бота (op remind, mk_tg_bot) — «Напоминания».
// Если ключа secrets.tg_webapp_key ещё нет — ставит временный (от поддельного токена) и убирает после прогона.
const fs = require("fs");
const crypto = require("crypto");
const env = Object.fromEntries(fs.readFileSync(0, "utf8").split("\n").filter(l => l.includes("=") && !l.startsWith("#"))
  .map(l => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]));
const dir = "/usr/local/lib/node_modules/n8n/node_modules/.pnpm/";
const mysql = require(dir + fs.readdirSync(dir).find(d => d.startsWith("mysql2@")) + "/node_modules/mysql2/promise");

let pass = 0, fail = 0;
function check(name, cond, info) {
  if (cond) { pass++; console.log("  ✓ " + name); }
  else { fail++; console.log("  ✗ " + name + (info !== undefined ? "  →  " + JSON.stringify(info).slice(0, 300) : "")); }
}
const TG0 = 8999000000000n;
const TGID = n => (TG0 + BigInt(n)).toString();

(async () => {
  const c = await mysql.createConnection({ host: env.DB_HOST, user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME,
    charset: "utf8mb4_0900_ai_ci", supportBigNumbers: true, bigNumberStrings: true });
  async function api(op, token, args) {
    const b64 = Buffer.from(JSON.stringify({ op, token, ip: "10.0.0.3", ua: "tgtest", args: args || {} })).toString("base64");
    const [res] = await c.query("CALL mk_api(?)", [b64]);
    const row = res[0][0];
    return { status: Number(row.status), body: typeof row.body === "string" ? JSON.parse(row.body) : row.body };
  }
  const who = `(tg_id BETWEEN ${TG0 + 1n} AND ${TG0 + 999n} OR email LIKE 'tgtest-%@test.invalid')`;
  async function cleanup() {
    const ids = `(SELECT id FROM (SELECT id FROM users WHERE ${who}) x)`;
    for (const t of ["draws", "deck_state", "attempt_days", "sessions", "audit_log", "subscriptions"]) await c.query(`DELETE FROM ${t} WHERE user_id IN ${ids}`);
    await c.query(`DELETE FROM accounts WHERE balance = 0 AND user_id IN ${ids}`);
    await c.query("DELETE FROM login_codes WHERE email LIKE 'tgtest-%@test.invalid'");
    await c.query("DELETE FROM login_attempts WHERE email LIKE 'tgtest-%@test.invalid'");    await c.query(`DELETE FROM referrals WHERE invitee_id IN ${ids} OR inviter_id IN ${ids}`);
    await c.query(`DELETE FROM tg_reminders WHERE tg_id BETWEEN ${TG0 + 1n} AND ${TG0 + 999n}`);
    await c.query(`UPDATE users SET invited_by = NULL WHERE ${who}`);
    await c.query(`DELETE FROM users WHERE ${who}`);
  }
  await cleanup();

  // ключ: настоящий (если бот уже подключён) или временный
  let tempKey = false;
  let [[k]] = await c.query("SELECT (SELECT v FROM secrets WHERE k = 'tg_webapp_key') AS v");
  if (!k.v) {
    const fake = crypto.createHmac("sha256", "WebAppData").update("123456:TGTEST-not-a-real-token-xxxxxxxxxxxxxxxx").digest("hex");
    await c.query("INSERT INTO secrets (k, v) VALUES ('tg_webapp_key', ?)", [fake]);
    tempKey = true; k = { v: fake };
  }
  const KEY = Buffer.from(k.v, "hex");
  // initData как у Telegram: URLSearchParams, подпись по отсортированным полям без hash
  function initData(n, opts) {
    const o = Object.assign({ auth: Math.floor(Date.now() / 1000), first: "Тест", start: null, extra: {} }, opts || {});
    const p = { query_id: "AAH" + n + "tgtest", user: JSON.stringify({ id: Number(TG0 + BigInt(n)), first_name: o.first, last_name: "", username: "tgtest" + n, language_code: "ru", allows_write_to_pm: true }),
                auth_date: String(o.auth), signature: "c2lnbmF0dXJlLWZvci10ZXN0cw", chat_type: "sender", chat_instance: "-123" + n };
    if (o.start) p.start_param = o.start;
    Object.assign(p, o.extra);
    const dcs = Object.keys(p).sort().map(x => x + "=" + p[x]).join("\n");
    const hash = crypto.createHmac("sha256", KEY).update(dcs).digest("hex");
    const sp = new URLSearchParams(Object.assign({}, p, { hash }));
    return sp.toString();
  }
  const T = (n, args, opts) => api("tg_login", null, Object.assign({ init_data: initData(n, opts), tz: "Europe/Moscow", consent_version: "v5" }, args || {}));

  try {
    console.log("Криптография в MySQL");
    let [[h]] = await c.query("SELECT LOWER(HEX(mk_hmac_sha256('Jefe', 'what do ya want for nothing?'))) a, LOWER(HEX(mk_hmac_sha256(UNHEX(REPEAT('aa', 131)), 'Test Using Larger Than Block-Size Key - Hash Key First'))) b");
    check("HMAC-SHA256: RFC 4231, случай 2", h.a === "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843", h.a);
    check("HMAC-SHA256: RFC 4231, ключ длиннее блока", h.b === "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54", h.b);
    [[h]] = await c.query("SELECT mk_url_decode('%D0%92%D0%BE%D0%BB+x%2B%26%3D%') d");
    check("url-раскодирование: кириллица, +, %2B, %26, %3D, хвост %", h.d === "Вол x+&=%", h.d);

    console.log("Вход");
    let r = await T(1);
    check("новый без согласия → no_consent", r.status === 400 && r.body.error.code === "no_consent", r);
    r = await T(1, { agree: true, name: "Я" });
    check("короткое имя → bad_name", r.body.error && r.body.error.code === "bad_name", r);
    r = await T(1, { agree: true, name: "Тест Телеграм" });
    check("согласие + имя → вход, новый игрок", r.status === 200 && r.body.data.new_user === true && /^[0-9a-f]{64}$/.test(r.body.data.token), r);
    const A = r.body.data.token, Aref = r.body.data.me && r.body.data.me.user.ref_code;
    check("в профиле tg=true, почты и телефона нет", r.body.data.me.user.tg === true && r.body.data.me.user.email === null && r.body.data.me.user.phone === null, r.body.data.me.user);
    let [[u]] = await c.query(`SELECT tg_id, name, consent_version FROM users WHERE tg_id = ?`, [TGID(1)]);
    check("в базе tg_id, имя и версия согласия", u && u.tg_id === TGID(1) && u.name === "Тест Телеграм" && u.consent_version === "v5", u);
    r = await T(1);
    check("знакомый игрок входит молча (без согласия и имени)", r.status === 200 && r.body.data.new_user === false, r);
    r = await api("draw", A);
    check("карта по токену из Telegram", r.status === 200, r);

    console.log("Подпись и срок");
    const good = initData(2);
    let bad = good.replace(encodeURIComponent('"id":' + TGID(2)), encodeURIComponent('"id":' + TGID(3)));
    r = await api("tg_login", null, { init_data: bad, agree: true, name: "Взлом" });
    check("подменён id без переподписи → tg_bad", r.body.error && r.body.error.code === "tg_bad" && bad !== good, r);
    r = await api("tg_login", null, { init_data: good.replace(/hash=[0-9a-f]{4}/, "hash=0000"), agree: true, name: "Взлом" });
    check("испорчен hash → tg_bad", r.body.error && r.body.error.code === "tg_bad", r);
    r = await api("tg_login", null, { init_data: good.replace(/&?hash=[0-9a-f]+/, ""), agree: true, name: "Взлом" });
    check("без hash → tg_bad", r.body.error && r.body.error.code === "tg_bad", r);
    r = await api("tg_login", null, { agree: true, name: "Взлом" });
    check("без init_data → tg_bad", r.body.error && r.body.error.code === "tg_bad", r);
    r = await T(2, { agree: true, name: "Старый запуск" }, { auth: Math.floor(Date.now() / 1000) - 2 * 86400 });
    check("auth_date двухдневной давности → tg_expired", r.body.error && r.body.error.code === "tg_expired", r);
    r = await T(2, { agree: true, name: "Будущее" }, { auth: Math.floor(Date.now() / 1000) + 3600 });
    check("auth_date из будущего → tg_bad", r.body.error && r.body.error.code === "tg_bad", r);
    r = await T(4, { agree: true, name: "Спец Символы" }, { first: "Аня & Co = 100% + «ёлка» 🎄" });
    check("имя Telegram с & = % + эмодзи — подпись сходится", r.status === 200, r);

    console.log("Приглашение через startapp");
    r = await T(5, { agree: true, name: "Друг По Ссылке" }, { start: Aref });
    check("start_param = код пригласившего → подарок новичку", r.status === 200 && r.body.data.welcomed === true, r);
    [[u]] = await c.query("SELECT r.inviter_id = a.id ok FROM referrals r JOIN users b ON b.id = r.invitee_id JOIN users a ON a.tg_id = ? WHERE b.tg_id = ?", [TGID(1), TGID(5)]);
    check("в referrals связка с пригласившим", u && Number(u.ok) === 1, u);

    console.log("Выключатель");
    const [[tl]] = await c.query("SELECT v FROM settings WHERE k = 'tg_login'");
    await c.query("UPDATE settings SET v = '0' WHERE k = 'tg_login'");
    r = await T(1);
    await c.query("UPDATE settings SET v = ? WHERE k = 'tg_login'", [tl.v]);
    check("tg_login=0 → 503 tg_off", r.status === 503 && r.body.error.code === "tg_off", r);

    console.log("Удаление аккаунта из Telegram");
    r = await api("erase", A, { init_data: initData(4) });
    check("данные запуска другого пользователя → tg_bad", r.body.error && r.body.error.code === "tg_bad", r);
    r = await api("erase", A, {});
    check("без init_data → tg_bad", r.body.error && r.body.error.code === "tg_bad", r);
    r = await api("erase", A, { init_data: initData(1) });
    check("свои данные запуска → erased", r.status === 200 && r.body.data.erased === true, r);
    [[u]] = await c.query("SELECT COUNT(*) n FROM users WHERE tg_id = ?", [TGID(1)]);
    check("игрок стёрт", Number(u.n) === 0, u);
    r = await api("me", A);
    check("старый токен → 401", r.status === 401, r);
    r = await T(1);
    check("после удаления тот же Telegram — снова как новый (no_consent)", r.body.error && r.body.error.code === "no_consent", r);

    console.log("Привязка почты (tg_link)");
    const EM = n => "tgtest-" + n + "@test.invalid";
    const [[lc]] = await c.query("SELECT v FROM settings WHERE k = 'login_code'");
    const prime = email => c.query("INSERT INTO login_codes (email, code_hash, ip, expires_at) VALUES (?, mk_code_hash(?, ?), '10.0.0.9', UTC_TIMESTAMP(3) + INTERVAL 10 MINUTE)", [email, email, lc.v]);
    const L = (n, email, code, extra) => api("tg_link", null, Object.assign({ init_data: initData(n), email, code: code || lc.v, tz: "Europe/Moscow" }, extra || {}));
    const AGREE = { agree: true, consent_version: "v5" };
    const consentOf = async id => { const [[x]] = await c.query("SELECT consent_version v FROM users WHERE id = ?", [id]); return x && x.v; };
    const site = async (n, name) => { await prime(EM(n)); return api("login", null, { email: EM(n), code: lc.v, name: name || "Сайт " + n, agree: true, tz: "Europe/Moscow", consent_version: "v4" }); };
    const uidOf = async q => { const [[x]] = await c.query("SELECT id FROM users WHERE " + q); return x ? String(x.id) : null; };

    // T есть, S нет → attached
    r = await T(10, { agree: true, name: "Только Телеграм" });
    const T10 = r.body.data.token, T10id = String(r.body.data.me.user.id);
    await prime(EM(10));
    r = await L(10, EM(10), "999999");
    check("неверный код → bad_code", r.body.error && r.body.error.code === "bad_code", r);
    r = await L(10, EM(10));
    check("Telegram без аккаунта на сайте → attached, почта записана", r.status === 200 && r.body.data.result === "attached" && r.body.data.me.user.email === EM(10) && r.body.data.me.user.tg === true, r);
    check("тот же игрок (id не меняется)", r.body.data.me && String(r.body.data.me.user.id) === T10id, r.body.data.me && r.body.data.me.user);
    r = await L(10, EM(10));
    check("код погашен — повтор с тем же кодом не проходит", r.body.error && /code/.test(r.body.error.code), r);
    r = await site(10);
    check("с этой почтой теперь входится и на сайте — тот же аккаунт", r.status === 200 && String(r.body.data.me.user.id) === T10id && r.body.data.new_user === false, r);

    // нет ни того, ни другого
    await prime(EM(11));
    r = await L(11, EM(11));
    check("ни Telegram, ни почты в базе → no_account", r.status === 400 && r.body.error.code === "no_account", r);

    // S есть, T нет → linked
    r = await site(12);
    const S12id = String(r.body.data.me.user.id);
    await prime(EM(12));
    r = await L(12, EM(12));
    check("вход в аккаунт сайта без согласия → no_consent, код не погашен", r.body.error && r.body.error.code === "no_consent", r);
    r = await L(12, EM(12), null, AGREE);
    check("согласие v5 записано в аккаунт сайта", await consentOf(S12id) === "v5", await consentOf(S12id));
    check("аккаунт сайта, Telegram новый → linked", r.status === 200 && r.body.data.result === "linked" && String(r.body.data.me.user.id) === S12id && r.body.data.me.user.tg === true, r);
    r = await T(12);
    check("дальше Telegram входит молча в аккаунт сайта", r.status === 200 && String(r.body.data.me.user.id) === S12id && r.body.data.new_user === false, r);
    await prime(EM(12));
    r = await L(13, EM(12));
    check("почта уже привязана к другому Telegram → tg_other (409)", r.status === 409 && r.body.error.code === "tg_other", r);

    // оба есть → merged
    r = await site(14, "Сайт Четырнадцать");
    const S14 = r.body.data.token, S14id = String(r.body.data.me.user.id);
    await api("draw", S14);
    r = await T(14, { agree: true, name: "Телеграм Четырнадцать" });
    const T14 = r.body.data.token, T14id = String(r.body.data.me.user.id), T14ref = r.body.data.me.user.ref_code;
    await api("draw", T14);
    r = await T(15, { agree: true, name: "Друг Четырнадцатого" }, { start: T14ref });
    const F15id = String(r.body.data.me.user.id);
    await c.query("UPDATE users SET best_streak = 7 WHERE id = ?", [T14id]);
    await prime(EM(14));
    r = await L(14, EM(14));
    check("оба аккаунта → merged, остаётся аккаунт сайта", r.status === 200 && r.body.data.result === "merged" && String(r.body.data.me.user.id) === S14id, r);
    const S14b = r.body.data.token;
    check("имя и почта — с сайта, tg=true", r.body.data.me && r.body.data.me.user.name === "Сайт Четырнадцать" && r.body.data.me.user.email === EM(14) && r.body.data.me.user.tg === true, r.body.data.me && r.body.data.me.user);
    check("попытки за сегодня сложились (1 + 1)", r.body.data.me && r.body.data.me.attempts.used === 2, r.body.data.me && r.body.data.me.attempts);
    check("лучшая серия — большая из двух", r.body.data.me && r.body.data.me.streak.best >= 7, r.body.data.me && r.body.data.me.streak);
    let [[m]] = await c.query("SELECT (SELECT COUNT(*) FROM users WHERE id = ?) t_left, (SELECT COUNT(*) FROM draws WHERE user_id = ?) draws, (SELECT tg_id FROM users WHERE id = ?) tg, (SELECT inviter_id FROM referrals WHERE invitee_id = ?) inv, (SELECT invited_by FROM users WHERE id = ?) inv2, (SELECT COUNT(*) FROM audit_log WHERE action = 'user_merge' AND user_id = ?) audit", [T14id, S14id, S14id, F15id, F15id, S14id]);
    check("аккаунт Telegram стёрт, дневник (2 карты) и Telegram — у аккаунта сайта", Number(m.t_left) === 0 && Number(m.draws) === 2 && m.tg === TGID(14), m);
    check("приглашённый друг теперь числится за аккаунтом сайта", String(m.inv) === S14id && String(m.inv2) === S14id, m);
    check("запись user_merge в audit_log", Number(m.audit) === 1, m);
    check("после объединения действует более свежее согласие (v5 из Telegram)", await consentOf(S14id) === "v5", await consentOf(S14id));
    r = await api("me", T14);
    check("старый токен Telegram-аккаунта → 401", r.status === 401, r);
    r = await api("me", S14);
    check("токен на сайте продолжает работать", r.status === 200, r);
    r = await T(14);
    check("Telegram теперь входит в аккаунт сайта", r.status === 200 && String(r.body.data.me.user.id) === S14id, r);
    await prime(EM(14));
    r = await L(14, EM(14));
    check("повторная привязка → same", r.status === 200 && r.body.data.result === "same", r);
    r = await api("diary", S14b, {});
    check("дневник после объединения открывается", r.status === 200, r);

    // у Telegram-аккаунта есть подписка/платежи → не объединяем
    await site(16);
    r = await T(16, { agree: true, name: "Платный Телеграм" });
    const T16id = String(r.body.data.me.user.id);
    await c.query("INSERT INTO subscriptions (user_id, product_code, starts_at, ends_at) VALUES (?, 'sub_month', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3) + INTERVAL 30 DAY)", [T16id]);
    await prime(EM(16));
    r = await L(16, EM(16));
    check("у Telegram-аккаунта подписка → merge_paid (409), ничего не изменилось", r.status === 409 && r.body.error.code === "merge_paid" && (await uidOf("tg_id = " + TGID(16))) === T16id, r);
    r = await L(16, EM(16));
    check("код после отказа не погашен (откат транзакции)", r.body.error && r.body.error.code === "merge_paid", r);

    // удаление привязанного (с почтой) — теперь по коду из письма
    r = await api("erase", T10, { init_data: initData(10) });
    check("аккаунт с почтой: удаление по данным Telegram не проходит — нужен код", r.body.error && /code/.test(r.body.error.code), r);

    console.log("Напоминания бота (remind, mk_tg_bot)");
    const BOT = async o => { const [res] = await c.query("CALL mk_tg_bot(?)", [Buffer.from(JSON.stringify(o)).toString("base64")]);
      const b = res[0][0].body; return typeof b === "string" ? JSON.parse(b) : b; };
    const TICK = () => BOT({ kind: "tick", only: [TGID(1), TGID(999)] });
    const dueOf = (t, n) => (t.due || []).find(d => String(d.chat) === TGID(n));
    const H = (new Date().getUTCHours() + 3) % 24;   // пояс тестовых игроков — Москва
    const meR = async tok => (await api("me", tok)).body.data.remind;
    r = await site(20);
    r = await api("remind", r.body.data.token, { on: true, hour: H });
    check("аккаунт без Telegram → no_tg (409)", r.status === 409 && r.body.error.code === "no_tg", r);
    r = await T(21, { agree: true, name: "Напомни Мне" });
    const R21 = r.body.data.token;
    check("новый игрок Telegram: remind = null (не настраивал)", r.body.data.me.remind === null, r.body.data.me.remind);
    r = await api("remind", R21, { on: true, hour: 24 });
    check("час 24 → bad_hour", r.body.error && r.body.error.code === "bad_hour", r);
    r = await api("remind", R21, { on: "да" });
    check("on не булево → bad_request", r.body.error && r.body.error.code === "bad_request", r);
    r = await api("remind", R21, { on: true, hour: H });
    check("включено на текущий час", r.status === 200 && JSON.stringify(r.body.data.me.remind) === JSON.stringify({ on: true, hour: H, blocked: false }), r);
    let t = await TICK();
    check("тик: игроку пора напомнить, серия 0", t.ok && dueOf(t, 21) && dueOf(t, 21).streak === 0, t);
    t = await TICK();
    check("второй тик в тот же день — уже не напоминаем", t.ok && !dueOf(t, 21), t);
    r = await T(22, { agree: true, name: "Уже Сыграл" });
    const R22 = r.body.data.token, R22id = String(r.body.data.me.user.id);
    await api("draw", R22);
    await api("remind", R22, { on: true, hour: H });
    t = await TICK();
    let [[ld]] = await c.query("SELECT last_day = DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', 'Europe/Moscow')) ok, sent_at FROM tg_reminders WHERE tg_id = ?", [TGID(22)]);
    check("сегодня уже тянул карту — не напоминаем, день отмечен", !dueOf(t, 22) && Number(ld.ok) === 1 && ld.sent_at === null, [t, ld]);
    r = await T(23, { agree: true, name: "Серия Три" });
    const R23 = r.body.data.token, R23id = String(r.body.data.me.user.id);
    await api("draw", R23);
    await c.query("INSERT INTO draws (uid, user_id, day, card_id, element_id, element_name, text, source) SELECT CONCAT(LEFT(uid, 14), 'y', n), user_id, day - INTERVAL n DAY, card_id, element_id, element_name, text, source FROM draws, (SELECT 1 n UNION SELECT 2) k WHERE user_id = ?", [R23id]);
    await c.query("DELETE FROM draws WHERE user_id = ? AND day = DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', 'Europe/Moscow'))", [R23id]);
    await api("remind", R23, { on: true, hour: H });
    t = await TICK();
    check("играл вчера и позавчера — в напоминании серия 2", dueOf(t, 23) && dueOf(t, 23).streak === 2, t);
    r = await T(24, { agree: true, name: "Вечерний" });
    const R24 = r.body.data.token;
    await api("remind", R24, { on: true, hour: (H + 12) % 24 });
    t = await TICK();
    check("выбранный час ещё не наступил (или давно прошёл) — не напоминаем", !dueOf(t, 24), t);
    await api("remind", R24, { on: true, hour: H });
    await BOT({ kind: "kicked", tg_id: TGID(24) });
    check("остановил бота → blocked=true", (await meR(R24)).blocked === true);
    t = await TICK();
    check("заблокировавшему не пишем", !dueOf(t, 24), t);
    await BOT({ kind: "seen", tg_id: TGID(24) });
    check("снова написал боту → blocked=false", (await meR(R24)).blocked === false);
    await BOT({ kind: "blocked", ids: [TGID(24), "мусор"] });
    check("опросчик сообщил 403 → blocked=true", (await meR(R24)).blocked === true);
    r = await api("remind", R24, { on: true });
    check("включил заново в игре → blocked снят, час сохранился", JSON.stringify(r.body.data.me.remind) === JSON.stringify({ on: true, hour: H, blocked: false }), r.body.data.me.remind);
    await BOT({ kind: "remind_off", tg_id: TGID(24) });
    check("кнопка «Не напоминать» → on=false", (await meR(R24)).on === false);
    t = await TICK();
    check("выключенному не пишем", !dueOf(t, 24), t);
    await c.query("UPDATE settings SET v = '0' WHERE k = 'tg_remind'");
    await c.query("UPDATE tg_reminders SET last_day = NULL WHERE tg_id = ?", [TGID(21)]);
    t = await TICK();
    await c.query("UPDATE settings SET v = '1' WHERE k = 'tg_remind'");
    check("выключатель tg_remind = 0 → рассылки нет", t.ok && t.due.length === 0, t);
    // объединение: настройка едет вместе с Telegram
    r = await site(25, "Сайт Двадцать Пять");
    r = await T(25, { agree: true, name: "Телеграм 25" });
    await api("remind", r.body.data.token, { on: true, hour: 7 });
    await prime(EM(25));
    r = await L(25, EM(25));
    check("после объединения у аккаунта сайта — напоминание из Telegram", r.body.data && r.body.data.result === "merged" && JSON.stringify(r.body.data.me.remind) === JSON.stringify({ on: true, hour: 7, blocked: false }), r.body.data);
    // удаление аккаунта удаляет и напоминание
    r = await T(26, { agree: true, name: "Удалюсь" });
    await api("remind", r.body.data.token, { on: true, hour: 9 });
    await api("erase", r.body.data.token, { init_data: initData(26) });
    let [[gone]] = await c.query("SELECT COUNT(*) n FROM tg_reminders WHERE tg_id = ?", [TGID(26)]);
    check("удаление аккаунта стирает и напоминание", Number(gone.n) === 0, gone);
    const unk = await BOT({ kind: "что-то" });
    check("неизвестное событие — без ошибки", unk.ok === true, unk);

    const [[errs]] = await c.query("SELECT COUNT(*) n FROM api_errors WHERE sql_state IS NOT NULL AND created_at > UTC_TIMESTAMP(3) - INTERVAL 10 MINUTE");
    check("внутренних ошибок (500) за прогон нет", Number(errs.n) === 0, errs);
  } finally {
    if (!process.env.KEEP) await cleanup();
    if (tempKey) await c.query("DELETE FROM secrets WHERE k = 'tg_webapp_key'");
  }
  console.log(`\nИтого: ${pass} прошло, ${fail} упало` + (tempKey ? " (ключ был временный)" : " (настоящий ключ бота)"));
  await c.end();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log("СБОЙ ТЕСТА:", e.message); process.exit(2); });
