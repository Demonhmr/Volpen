// Сценарный тест процедуры mk_api прямо на БД (без n8n).
// Запуск: tools/apitest.sh  — тестовые адреса apitest-N@test.invalid (и старые номера +7999000000X), удаляются до и после.
const fs = require("fs");
const env = Object.fromEntries(fs.readFileSync(0, "utf8").split("\n").filter(l => l.includes("=") && !l.startsWith("#"))
  .map(l => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]));
const dir = "/usr/local/lib/node_modules/n8n/node_modules/.pnpm/";
const mysql = require(dir + fs.readdirSync(dir).find(d => d.startsWith("mysql2@")) + "/node_modules/mysql2/promise");

let pass = 0, fail = 0;
function check(name, cond, info) {
  if (cond) { pass++; console.log("  ✓ " + name); }
  else { fail++; console.log("  ✗ " + name + (info !== undefined ? "  →  " + JSON.stringify(info).slice(0, 300) : "")); }
}

(async () => {
  const c = await mysql.createConnection({ host: env.DB_HOST, user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME,
    charset: "utf8mb4_0900_ai_ci", supportBigNumbers: true });
  // как в n8n: сессия с настройками сервера по умолчанию (не строгий режим, пояс MSK)
  async function api(op, token, args, extra) {
    const req = Object.assign({ op, token, ip: "10.0.0.1", ua: "apitest", args: args || {} }, extra || {});
    const b64 = Buffer.from(JSON.stringify(req)).toString("base64");
    const [res] = await c.query("CALL mk_api(?)", [b64]);
    const row = res[0][0];
    const mail = typeof row.mail === "string" ? JSON.parse(row.mail) : row.mail;
    return { status: row.status, body: typeof row.body === "string" ? JSON.parse(row.body) : row.body, mail };
  }
  async function raw(b64) { const [res] = await c.query("CALL mk_api(?)", [b64]); return res[0][0]; }
  async function cleanup() {
    const who = "(phone LIKE '+7999000000%' OR email LIKE 'apitest-%')";
    const ids = `(SELECT id FROM (SELECT id FROM users WHERE ${who}) x)`;
    for (const t of ["draws", "deck_state", "attempt_days", "sessions", "audit_log"]) await c.query(`DELETE FROM ${t} WHERE user_id IN ${ids}`);
    await c.query(`DELETE FROM referrals WHERE invitee_id IN ${ids} OR inviter_id IN ${ids}`);
    await c.query(`UPDATE users SET invited_by = NULL WHERE ${who}`);
    await c.query(`DELETE FROM users WHERE ${who}`);
    await c.query(`DELETE FROM login_attempts WHERE phone LIKE '+7999000000%' OR email LIKE 'apitest-%' OR ip IN ('10.0.0.1','10.0.0.2')`);
    await c.query(`DELETE FROM login_codes WHERE email LIKE 'apitest-%'`);
    await c.query(`DELETE FROM funnel_daily WHERE platform = 'test'`);
  }
  await cleanup();
  const EM = n => "apitest-" + n + "@test.invalid";
  // код для тестового адреса — login_code (1234); кладём его в базу напрямую, минуя лимит «письмо раз в минуту»
  const prime = async email => c.query("INSERT INTO login_codes (email, code_hash, ip, expires_at) VALUES (?, mk_code_hash(?, ?), '10.0.0.9', UTC_TIMESTAMP(3) + INTERVAL 10 MINUTE)",
    [email, email, (await c.query("SELECT v FROM settings WHERE k='login_code'"))[0][0].v]);
  const L = (n, extra) => Object.assign({ email: EM(n), name: "Тест " + n, code: "1234", agree: true, tz: "Europe/Moscow" }, extra || {});
  const enter = async (n, extra, ex2) => { await prime((extra && extra.email ? extra.email : EM(n)).toLowerCase()); return api("login", null, L(n, extra), ex2); };

  console.log("Код на почту");
  let r = await api("send_code", null, { email: "не адрес" });
  check("плохой адрес → 400 bad_email", r.status === 400 && r.body.error.code === "bad_email", r);
  r = await api("send_code", null, { email: " ApiTest-Real@Example.com " });
  check("send_code → sent, адрес нормализован", r.status === 200 && r.body.data.sent === true && r.body.data.email === "apitest-real@example.com", r);
  check("код уходит только в письмо (mail), в ответе клиенту его нет", r.mail && /^\d{6}$/.test(r.mail.code) && r.mail.to === "apitest-real@example.com" && !JSON.stringify(r.body).includes(r.mail.code), { mail: r.mail, body: r.body });
  const realCode = r.mail && r.mail.code, realId = r.mail && r.mail.id;
  const [h] = await c.query("SELECT COUNT(*) n FROM login_codes WHERE email = 'apitest-real@example.com' AND code_hash = UNHEX(SHA2(CONCAT(email, ':', ?), 256))", [realCode]);
  check("в базе хранится только хэш кода", Number(h[0].n) === 1, h[0]);
  r = await api("send_code", null, { email: "apitest-real@example.com" });
  check("повтор раньше минуты → 429 code_wait, письма нет", r.status === 429 && r.body.error.code === "code_wait" && !r.mail, r);
  r = await api("send_code", null, { email: EM(9) });
  check("тестовый домен → без письма", r.status === 200 && !r.mail, r);
  r = await api("login", null, { email: "apitest-real@example.com", code: "000000", name: "Почта", agree: true });
  check("чужой код → bad_code", r.status === 400 && r.body.error.code === "bad_code", r);
  r = await api("login", null, { email: "APITEST-REAL@example.com", code: realCode, name: "Почта", agree: true });
  check("код из письма → вход (адрес без учёта регистра)", r.status === 200 && r.body.data.me.user.email === "apitest-real@example.com" && r.body.data.me.user.phone === null, r);
  r = await api("login", null, { email: "apitest-real@example.com", code: realCode, name: "Почта", agree: true });
  check("тот же код второй раз → code_expired", r.body.error && r.body.error.code === "code_expired", r);
  await c.query("CALL mk_mail_failed(?)", [realId]);
  // mk_mail_failed пишет в api_errors «письмо не отправлено» — это имитация, убираем, чтобы не путать с настоящими сбоями
  await c.query("DELETE FROM api_errors WHERE op = 'send_code' AND sql_state IS NULL AND created_at > UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE ORDER BY id DESC LIMIT 1");
  await prime("apitest-old@test.invalid");
  await c.query("UPDATE login_codes SET expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE email = 'apitest-old@test.invalid'");
  r = await api("login", null, { email: "apitest-old@test.invalid", code: "1234", name: "Старый код", agree: true });
  check("истёкший код → code_expired", r.body.error && r.body.error.code === "code_expired", r);
  const [pl] = await c.query("SELECT v FROM settings WHERE k = 'phone_login'");
  await c.query("UPDATE settings SET v = '0' WHERE k = 'phone_login'");
  r = await api("login", null, { phone: "+79990000001", code: "1234", name: "Телефон", agree: true });
  check("вход по телефону выключен → use_email", r.body.error && r.body.error.code === "use_email", r);
  await c.query("UPDATE settings SET v = '1' WHERE k = 'phone_login'");
  r = await api("login", null, { phone: "+7 (999) 000-00-01", code: "1234", name: "Телефон", agree: true });
  check("пока phone_login=1 — старый вход по телефону работает", r.status === 200 && r.body.data.me.user.phone === "+79990000001", r);
  await c.query("UPDATE settings SET v = ? WHERE k = 'phone_login'", [pl[0].v]);

  console.log("Вход");
  r = await enter(1, { agree: false });
  check("без согласия → no_consent", r.body.error && r.body.error.code === "no_consent", r);
  r = await enter(1, { name: "Я" });
  check("имя из 1 буквы → bad_name", r.body.error && r.body.error.code === "bad_name", r);
  r = await enter(1, { code: "0000" });
  check("неверный код → bad_code", r.status === 400 && r.body.error.code === "bad_code", r);
  r = await enter(1);
  check("вход A → новый игрок, токен 64 hex", r.status === 200 && r.body.data.new_user === true && /^[0-9a-f]{64}$/.test(r.body.data.token), r);
  const A = r.body.data.token, refA = r.body.data.me.user.ref_code;
  check("у A реф-код из 6 символов, 3 попытки", /^[A-Z2-9]{6}$/.test(refA) && r.body.data.me.attempts.left === 3, r.body.data.me);
  check("в профиле почта", r.body.data.me.user.email === EM(1), r.body.data.me.user);
  r = await enter(1, { email: EM(1).toUpperCase(), name: "Тест Один" });
  check("повторный вход A (адрес заглавными) → тот же игрок, не новый, имя обновлено", r.body.data.new_user === false && r.body.data.me.user.name === "Тест Один", r);
  const A2 = r.body.data.token;

  console.log("Приглашение");
  r = await enter(2, { ref: refA.toLowerCase() });
  check("B по ссылке A → welcomed, 4 попытки", r.body.data.welcomed === true && r.body.data.me.attempts.total === 4 && r.body.data.me.attempts.bonus_reason === "welcome", r.body.data);
  const B = r.body.data.token;
  r = await api("me", A);
  check("A получил +1 за друга (invite)", r.body.data.attempts.bonus === 1 && r.body.data.attempts.bonus_reason === "invite", r.body.data.attempts);
  r = await enter(3, { ref: refA });
  r = await api("me", A);
  check("второй друг в тот же день — у A всё ещё +1, не +2", r.body.data.attempts.bonus === 1, r.body.data.attempts);
  r = await enter(4, { ref: "ZZZZZZ" });
  check("несуществующий реф-код — вход проходит без подарка", r.status === 200 && r.body.data.welcomed === false, r.body);

  console.log("Игра");
  const uids = [];
  for (let i = 1; i <= 4; i++) {
    r = await api("draw", A);
    check(`карта ${i} → ok`, r.status === 200 && r.body.data.entry && r.body.data.entry.text, r);
    if (r.body.data) uids.push(r.body.data.entry.uid);
  }
  check("4-я карта взята из подарка (source=bonus)", r.body.data && r.body.data.entry.source === "bonus", r.body.data && r.body.data.entry);
  check("первая карта дня → серия 1", r.body.data && r.body.data.streak.count === 1, r.body.data && r.body.data.streak);
  r = await api("draw", A);
  check("5-я без попыток → 409 no_attempts", r.status === 409 && r.body.error.code === "no_attempts", r);
  // бесплатные «+2» (op extra) работают только при settings.test_purchases = 1 — на время проверки включаем и возвращаем как было
  const tpOld = (await c.query("SELECT v FROM settings WHERE k='test_purchases'"))[0][0].v;
  if (tpOld !== "1") {
    r = await api("extra", A);
    check("+2 без оплаты при test_purchases=0 → payments_soon", r.body.error && r.body.error.code === "payments_soon", r);
  }
  await c.query("UPDATE settings SET v='1' WHERE k='test_purchases'");
  try {
    r = await api("extra", A);
    check("+2 попытки (тест) → left 2", r.status === 200 && r.body.data.attempts.left === 2, r);
    r = await api("extra", A);
    check("второй раз за день → already_extended", r.body.error && r.body.error.code === "already_extended", r);
  } finally {
    await c.query("UPDATE settings SET v=? WHERE k='test_purchases'", [tpOld]);
  }
  r = await api("draw", A);
  check("карта из расширения (source=extra)", r.body.data && r.body.data.entry.source === "extra", r);
  uids.push(r.body.data.entry.uid);
  check("first_today=false для 5-й карты", r.body.data.first_today === false, r.body.data);

  console.log("Дневник");
  r = await api("diary", A, { limit: 2 });
  check("страница из 2, есть ещё, всего 5", r.body.data.items.length === 2 && r.body.data.has_more === true && r.body.data.total === 5, r.body.data);
  check("новые сверху", r.body.data.items[0].uid === uids[4], r.body.data.items.map(e => e.uid));
  const before = r.body.data.items[1].ts;
  r = await api("diary", A, { limit: 10, before });
  check("следующая страница — 3 записи без повторов", r.body.data.items.length === 3 && !r.body.data.items.some(e => e.uid === uids[4] || e.uid === uids[3]), r.body.data.items.map(e => e.uid));
  r = await api("note", A, { uid: uids[0], note: "  Сделала! 🔥 " });
  check("заметка с эмодзи сохраняется и обрезает пробелы", r.body.data && r.body.data.note === "Сделала! 🔥" && r.body.data.note_ts > 0, r);
  r = await api("note", A, { uid: uids[0], note: "" });
  check("пустая заметка удаляет её", r.body.data && r.body.data.note === null, r);
  r = await api("note", B, { uid: uids[0], note: "чужая" });
  check("чужую запись не изменить → not_found", r.status === 404, r);
  r = await api("delete", A, { uid: uids[1] });
  check("удаление → осталось 4", r.body.data && r.body.data.total === 4, r);
  r = await api("delete", A, { uid: "nope" });
  check("удаление несуществующей → 404", r.status === 404, r);
  r = await api("week", A);
  check("итоги недели: 4 карты, 1 активный день, есть лидер", r.body.data && r.body.data.total === 4 && r.body.data.active_days === 1 && !!r.body.data.top, r.body.data);
  r = await api("me", A);
  check("серия после удаления записи не сломалась (1)", r.body.data.streak.count === 1 && r.body.data.streak.played_today === true, r.body.data.streak);

  console.log("Профиль 18+ и онбординг");
  r = await api("profile", A, { birth: "2015-05-05", gender: "f", country: "Россия" });
  check("младше 18 → adult=false, профиль не сохранён", r.body.data && r.body.data.adult === false && r.body.data.me.profile === null, r);
  r = await api("profile", A, { birth: "1990-02-30", gender: "f", country: "Россия" });
  check("несуществующая дата → bad_birth", r.body.error && r.body.error.code === "bad_birth", r);
  r = await api("profile", A, { birth: "1990-02-03", gender: "x", country: "Россия" });
  check("пол не f/m → bad_gender", r.body.error && r.body.error.code === "bad_gender", r);
  r = await api("profile", A, { birth: "1990-02-03", gender: "f", country: "Россия" });
  check("18+ → профиль сохранён", r.body.data && r.body.data.adult === true && r.body.data.me.profile.birth === "1990-02-03", r);
  r = await api("onboarded", A); r = await api("me", A);
  check("онбординг отмечен", r.body.data.onboarded === true, r.body.data);

  console.log("Сессии и защита");
  r = await api("logout", A);
  check("выход → ok", r.status === 200, r);
  r = await api("me", A);
  check("старый токен после выхода → 401", r.status === 401, r);
  r = await api("me", A2);
  check("другой токен A (второе устройство) работает", r.status === 200, r);
  r = await api("me", "f".repeat(64));
  check("чужой токен → 401", r.status === 401, r);
  r = await api("me", "x".repeat(5000));
  check("мусорный длинный токен → 401, не 500", r.status === 401, r);
  r = await enter(5, { name: "Я".repeat(3000), tz: "Mars/Olympus".repeat(50) });
  check("очень длинное имя → bad_name, не 500", r.body.error && r.body.error.code === "bad_name", r);
  r = await enter(6, { tz: "Mars/Olympus" });
  check("неизвестный пояс → берём Europe/Moscow", r.status === 200 && r.body.data.me.user.tz === "Europe/Moscow", r.body.data && r.body.data.me.user);
  r = await api("hack", A2);
  check("неизвестный метод → 404", r.status === 404, r);
  let rr = await raw("!!!не base64!!!");
  check("мусор вместо base64 → 400", rr.status === 400, rr);
  await prime(EM(7));
  for (let i = 0; i < 5; i++) await api("login", null, L(7, { code: "9999" }), { ip: "10.0.0.2" });
  r = await api("login", null, L(7), { ip: "10.0.0.2" });
  check("5 неверных кодов → 6-й вход даже с верным кодом → 429", r.status === 429, r);

  console.log("Колода без повторов");
  r = await enter(8);
  const D = r.body.data.token;
  await c.query("INSERT INTO attempt_days (user_id, day, extra) SELECT id, DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', tz)), 40 FROM users WHERE email='apitest-8@test.invalid' ON DUPLICATE KEY UPDATE extra = 40");
  const cards = [];
  for (let i = 0; i < 27; i++) { r = await api("draw", D); if (r.status !== 200) { check("draw " + i, false, r); break; } cards.push(r.body.data.entry.card_id); }
  const first24 = new Set(cards.slice(0, 24));
  check("первые 24 карты — все разные", first24.size === 24, cards);
  const sorted = cards.slice(0, 24).slice().sort();
  check("порядок карт случайный, не по алфавиту", JSON.stringify(sorted) !== JSON.stringify(cards.slice(0, 24)), cards.slice(0, 6));
  check("дальше начинается новый цикл (25–27 разные между собой)", new Set(cards.slice(24)).size === cards.slice(24).length, cards.slice(24));
  r = await api("diary", D, { limit: 100 });
  check("дневник D: 27 записей", r.body.data.items.length === 27 && r.body.data.total === 27, r.body.data.total);

  console.log("Удаление аккаунта самим игроком");
  r = await enter(9);
  const E = r.body.data.token;
  await api("draw", E);
  r = await api("erase", E, {});
  check("без кода → code_expired (коды входа уже погашены)", r.status === 400 && r.body.error.code === "code_expired", r);
  await prime(EM(9));
  r = await api("erase", E, { code: "9999" });
  check("неверный код → bad_code", r.status === 400 && r.body.error.code === "bad_code", r);
  r = await api("erase", null, { code: "1234" });
  check("без входа → 401", r.status === 401, r);
  r = await api("erase", E, { code: "1234" });
  check("верный код → erased", r.status === 200 && r.body.data.erased === true, r);
  const [gone] = await c.query("SELECT (SELECT COUNT(*) FROM users WHERE email=?) u, (SELECT COUNT(*) FROM login_codes WHERE email=?) lc", [EM(9), EM(9)]);
  check("игрок и его коды стёрты", Number(gone[0].u) === 0 && Number(gone[0].lc) === 0, gone[0]);
  r = await api("me", E);
  check("старый токен больше не действует → 401", r.status === 401, r);
  const [au] = await c.query("SELECT actor, user_id FROM audit_log WHERE action='user_erase' ORDER BY id DESC LIMIT 1");
  check("в журнале: удалил сам (actor=user), без привязки к игроку", au[0] && au[0].actor === "user" && au[0].user_id === null, au[0]);

  console.log("Гостевая карта (009): вытянута до входа, сохраняется при входе");
  r = await enter(20, { guest_card: "earth-1" });
  check("новичок с гостевой картой → guest_saved", r.status === 200 && r.body.data.new_user === true && r.body.data.guest_saved === true, r.body);
  check("попытка потрачена: осталось 2 из 3", r.body.data.me.attempts.used === 1 && r.body.data.me.attempts.left === 2, r.body.data.me.attempts);
  const G1 = r.body.data.token;
  r = await api("diary", G1, { limit: 10 });
  check("в дневнике ровно эта карта (source=base)", r.body.data.total === 1 && r.body.data.items[0].card_id === "earth-1" && r.body.data.items[0].source === "base", r.body.data);
  const [gds] = await c.query("SELECT COUNT(*) n FROM deck_state d JOIN users u ON u.id = d.user_id WHERE u.email = ? AND d.card_id = 'earth-1'", [EM(20)]);
  check("карта отмечена в колоде (не выпадет повторно в цикле)", Number(gds[0].n) === 1, gds[0]);
  r = await api("me", G1);
  check("серия: 1 день, сыграно сегодня", r.body.data.streak.count === 1 && r.body.data.streak.played_today === true, r.body.data.streak);
  r = await enter(20, { guest_card: "water-1" });
  check("второй вход в тот же день с другой гостевой → не сохраняется", r.status === 200 && r.body.data.guest_saved === false && r.body.data.me.attempts.used === 1, r.body.data);
  r = await enter(21, { guest_card: "nope-1" });
  check("несуществующая карта → вход проходит, карта не сохраняется", r.status === 200 && r.body.data.guest_saved === false && r.body.data.me.attempts.left === 3, r.body.data);
  r = await enter(21, { guest_card: "earth-2'; DROP TABLE users; --" });
  check("мусор в id карты → вход проходит без сохранения", r.status === 200 && r.body.data.guest_saved === false, r.body.data);
  r = await enter(22);
  check("вход без гостевой карты — как раньше (guest_saved=false)", r.status === 200 && r.body.data.guest_saved === false && r.body.data.me.attempts.left === 3, r.body.data);
  r = await enter(22, { guest_card: "fire-3" });
  check("знакомый игрок без карт сегодня → гостевая сохраняется", r.body.data.guest_saved === true && r.body.data.new_user === false && r.body.data.me.attempts.left === 2, r.body.data);
  r = await enter(23, { ref: refA, guest_card: "air-2" });
  check("приглашённый + гостевая: подарок на месте, карта сохранена (осталось 3 из 4)", r.body.data.welcomed === true && r.body.data.guest_saved === true && r.body.data.me.attempts.left === 3 && r.body.data.me.attempts.total === 4, r.body.data);

  console.log("Счётчик воронки (010)");
  await c.query("DELETE FROM funnel_daily WHERE platform = 'test'");
  const fn = async () => { const [x] = await c.query("SELECT event, n FROM funnel_daily WHERE platform = 'test'"); return Object.fromEntries(x.map(y => [y.event, Number(y.n)])); };
  r = await api("track", null, { p: "test", e: ["open", "guest_card", "guest_card", "hack"] });
  check("track без токена → 200", r.status === 200 && r.body.data.counted === true, r.body);
  let f = await fn();
  check("посчитаны open и guest_card по разу, чужое событие отброшено", f.open === 1 && f.guest_card === 1 && Object.keys(f).length === 2, f);
  r = await api("track", null, { p: "test", e: ["open"] });
  f = await fn();
  check("повтор с другого устройства → open = 2", f.open === 2, f);
  r = await api("track", null, { p: "test", e: [] });
  check("пустой список → 400", r.status === 400, r.body);
  r = await api("track", null, { p: "test", e: "open" });
  check("не массив → 400", r.status === 400, r.body);
  r = await api("track", null, { p: "test", e: Array.from({ length: 11 }, () => "open") });
  check("больше 10 событий → 400", r.status === 400, r.body);
  r = await api("track", null, { p: "test", e: ["zzz"] });
  check("только неизвестные события → 200, counted=false", r.status === 200 && r.body.data.counted === false, r.body);
  r = await api("track", null, { p: "x'; DROP TABLE users; --", e: ["login"] });
  const [fw] = await c.query("SELECT COUNT(*) n FROM funnel_daily WHERE platform NOT IN ('web','android','tg','test')");
  check("мусор в платформе → считается как web, лишних платформ нет", r.status === 200 && Number(fw[0].n) === 0, fw[0]);
  await c.query("UPDATE funnel_daily SET n = n - 1 WHERE platform = 'web' AND event = 'login' AND day = DATE(UTC_TIMESTAMP() + INTERVAL 3 HOUR)");
  await c.query("DELETE FROM funnel_daily WHERE n = 0");

  const [errs] = await c.query("SELECT COUNT(*) n FROM api_errors WHERE sql_state IS NOT NULL AND created_at > UTC_TIMESTAMP(3) - INTERVAL 10 MINUTE");
  check("внутренних ошибок (500) за прогон нет", Number(errs[0].n) === 0, errs[0]);
  if (!process.env.KEEP) await cleanup();
  console.log(`\nИтого: ${pass} прошло, ${fail} упало`);
  await c.end();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log("СБОЙ ТЕСТА:", e.message); process.exit(2); });
