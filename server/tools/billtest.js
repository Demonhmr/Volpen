// Сценарный тест денег прямо на БД: счёт Robokassa, подпись, уведомление ResultURL, повторы и подделки,
// покупка с баланса, подписка, продление и окончание, корректировка, возврат, удаление аккаунта с платежами.
// Запуск: tools/billtest.sh — тестовые адреса billtest-N@test.invalid, все их данные удаляются до и после.
// Если паролей Robokassa в таблице secrets ещё нет — ставит временные и убирает их после прогона.
const fs = require("fs");
const crypto = require("crypto");
const env = Object.fromEntries(fs.readFileSync(0, "utf8").split("\n").filter(l => l.includes("=") && !l.startsWith("#"))
  .map(l => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]));
const dir = "/usr/local/lib/node_modules/n8n/node_modules/.pnpm/";
const mysql = require(dir + fs.readdirSync(dir).find(d => d.startsWith("mysql2@")) + "/node_modules/mysql2/promise");

let pass = 0, fail = 0;
function check(name, cond, info) {
  if (cond) { pass++; console.log("  ✓ " + name); }
  else { fail++; console.log("  ✗ " + name + (info !== undefined ? "  →  " + JSON.stringify(info).slice(0, 400) : "")); }
}
const PH = "+7999000001";            // старые тестовые номера — только для чистки
const EM = n => "billtest-" + n + "@test.invalid";

(async () => {
  const c = await mysql.createConnection({ host: env.DB_HOST, user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME,
    charset: "utf8mb4_0900_ai_ci", supportBigNumbers: true, bigNumberStrings: false });
  const q = async (sql, args) => (await c.query(sql, args))[0];
  async function api(op, token, args) {
    const b64 = Buffer.from(JSON.stringify({ op, token, ip: "10.0.0.3", ua: "billtest", args: args || {} })).toString("base64");
    const [res] = await c.query("CALL mk_api(?)", [b64]);
    const row = res[0][0];
    return { status: row.status, body: typeof row.body === "string" ? JSON.parse(row.body) : row.body };
  }
  // вход тестовым адресом: код (login_code) кладём в базу напрямую
  async function enter(n, name) {
    const code = (await q("SELECT v FROM settings WHERE k = 'login_code'"))[0].v;
    await q("INSERT INTO login_codes (email, code_hash, ip, expires_at) VALUES (?, mk_code_hash(?, ?), '10.0.0.3', UTC_TIMESTAMP(3) + INTERVAL 10 MINUTE)", [EM(n), EM(n), code]);
    return api("login", null, { email: EM(n), name, code, agree: true, tz: "Europe/Moscow" });
  }
  async function result(fields) {
    const b64 = Buffer.from(JSON.stringify(fields)).toString("base64");
    const [res] = await c.query("CALL mk_rk_result(?)", [b64]);
    return res[0][0];
  }
  const secret = async k => { const r = await q("SELECT v FROM secrets WHERE k = ?", [k]); return r.length ? r[0].v : null; };
  const hashAlg = (await q("SELECT v FROM settings WHERE k = 'rk_hash'"))[0].v === "md5" ? "md5" : "sha256";
  const H = s => crypto.createHash(hashAlg).update(s, "utf8").digest("hex");

  async function cleanup() {
    const ids = (await q(`SELECT id FROM users WHERE phone LIKE '${PH}%' OR email LIKE 'billtest-%' OR (phone LIKE 'erased-%' AND id IN (SELECT user_id FROM audit_log WHERE actor = 'billtest'))`)).map(r => r.id);
    const u = await q(`SELECT id FROM users WHERE phone LIKE '${PH}%' OR email LIKE 'billtest-%'`);
    const all = [...new Set([...ids, ...u.map(r => r.id), ...erasedIds])];
    if (all.length) {
      const L = all.join(",");
      await q(`DELETE e FROM ledger_entries e JOIN ledger_tx t ON t.id = e.tx_id WHERE t.user_id IN (${L})`);
      await q(`DELETE FROM ledger_tx WHERE user_id IN (${L})`);
      await q(`DELETE FROM accounts WHERE user_id IN (${L})`);
      for (const t of ["payments", "subscriptions", "draws", "deck_state", "attempt_days", "sessions", "audit_log"])
        await q(`DELETE FROM ${t} WHERE user_id IN (${L})`);
      await q(`DELETE FROM referrals WHERE invitee_id IN (${L}) OR inviter_id IN (${L})`);
      await q(`DELETE FROM users WHERE id IN (${L})`);
    }
    await q(`DELETE FROM login_attempts WHERE phone LIKE '${PH}%' OR email LIKE 'billtest-%' OR ip = '10.0.0.3'`);
    await q(`DELETE FROM login_codes WHERE email LIKE 'billtest-%'`);
    await q(`DELETE FROM audit_log WHERE actor = 'billtest' OR (action IN ('rk_result_rejected', 'billing_tick') AND user_id IS NULL AND id > ?)
                 OR (action = 'user_erase' AND reason = 'billtest')`, [auditStart]);
    // системные счета: баланс = сумма оставшихся проводок (тестовые проводки удалены)
    await q(`UPDATE accounts a SET balance = (SELECT COALESCE(SUM(e.amount), 0) FROM ledger_entries e WHERE e.account_id = a.id) WHERE a.user_id = 0`);
  }
  let erasedIds = [];
  const auditStart = (await q("SELECT COALESCE(MAX(id), 0) m FROM audit_log"))[0].m;
  await cleanup();

  // пароли: настоящие тестовые, если уже заведены; иначе временные
  const tempSecrets = [];
  for (const [k, v] of [["rk_login", "billtest-shop"], ["rk_test_pass1", "billtest-p1"], ["rk_test_pass2", "billtest-p2"]]) {
    if ((await secret(k)) === null) { await q("INSERT INTO secrets (k, v) VALUES (?, ?)", [k, v]); tempSecrets.push(k); }
  }
  const LOGIN = await secret("rk_login"), P1 = await secret("rk_test_pass1"), P2 = await secret("rk_test_pass2");
  const rkTest = (await q("SELECT v FROM settings WHERE k = 'rk_test'"))[0].v;
  const errBefore = (await q("SELECT COUNT(*) n FROM api_errors"))[0].n;
  const sign2 = (out, inv, uid, p2) => H(`${out}:${inv}:${p2 || P2}:Shp_uid=${uid}`);
  const okResult = (inv, uid, out) => result({ OutSum: out, InvId: String(inv), SignatureValue: sign2(out, inv, uid).toUpperCase(),
    Shp_uid: String(uid), IsTest: "1", Fee: "3.50", EMail: "test@example.com", PaymentMethod: "BankCard" });

  try {
    if (rkTest !== "1") { console.log("settings.rk_test ≠ 1 — тест рассчитан на тестовый режим, остановка"); fail++; return; }
    console.log("Вход и витрина");
    let r = await enter(1, "Плательщик");
    const T = r.body.data.token, uid = Number(r.body.data.me.user.id);
    const me0 = r.body.data.me;
    check("в профиле баланс 0, подписки нет, 3 попытки", me0.wallet.balance === 0 && me0.subscription === null && me0.attempts.base === 3, me0);
    check("в профиле 3 товара с ценами 99 / 299 / 1990 ₽", me0.products.length === 3 &&
      me0.products.map(p => p.price).sort((a, b) => a - b).join() === "9900,29900,199000", me0.products);
    check("оплата готова, тестовый режим", me0.payments.ready === true && me0.payments.test === true, me0.payments);
    r = await enter(2, "Чужой");
    const T2 = r.body.data.token;

    console.log("Счёт Robokassa");
    r = await api("pay", T, {});
    check("без товара и суммы → bad_amount", r.body.error && r.body.error.code === "bad_amount", r);
    r = await api("pay", T, { amount: "10" });
    check("пополнение 10 ₽ (меньше минимума) → bad_amount", r.body.error && r.body.error.code === "bad_amount", r);
    r = await api("pay", T, { amount: "1e5" });
    check("сумма не числом → bad_amount", r.body.error && r.body.error.code === "bad_amount", r);
    r = await api("pay", T, { product: "nope" });
    check("неизвестный товар → bad_product", r.body.error && r.body.error.code === "bad_product", r);
    r = await api("pay", T, { product: "extra2", idem: "k1" });
    const p1 = r.body.data && r.body.data.robokassa.params, inv1 = r.body.data && r.body.data.payment.inv;
    check("счёт на +2 попытки: 99.00 ₽, IsTest=1, ссылка Robokassa", r.status === 200 && p1.OutSum === "99.00" && p1.IsTest === "1" &&
      r.body.data.robokassa.url === "https://auth.robokassa.ru/Merchant/Index.aspx" && p1.MerchantLogin === LOGIN, r);
    check("подпись ссылки = хэш(Login:OutSum:InvId:Receipt:Пароль1:Shp_uid=…)", p1 && p1.Receipt && p1.SignatureValue === H(`${LOGIN}:99.00:${inv1}:${p1.Receipt}:${P1}:Shp_uid=${uid}`), p1);
    let rc = null; try { rc = JSON.parse(decodeURIComponent(p1.Receipt)); } catch (e) {}
    check("Receipt: одна позиция на 99.00, без НДС, услуга, имя без кавычек ≤128", rc && rc.items.length === 1 && rc.items[0].sum === 99 && rc.items[0].quantity === 1 &&
      rc.items[0].tax === "none" && rc.items[0].payment_object === "service" && rc.items[0].name.length <= 128 && !/["«»]/.test(rc.items[0].name), rc);
    check("в ответе нет паролей", !JSON.stringify(r.body).includes(P1) && !JSON.stringify(r.body).includes(P2));
    r = await api("pay", T, { product: "extra2", idem: "k1" });
    check("повторное нажатие с тем же ключом → тот же счёт", r.body.data && r.body.data.payment.inv === inv1, r);

    console.log("Уведомление ResultURL: подделки");
    let x = await result({ OutSum: "99.00", InvId: String(inv1), SignatureValue: "00", Shp_uid: String(uid), IsTest: "1" });
    check("неверная подпись → 400 bad_sign", x.status === 400 && /bad_sign/.test(x.body), x);
    x = await result({ OutSum: "1.00", InvId: String(inv1), SignatureValue: sign2("1.00", inv1, uid), Shp_uid: String(uid), IsTest: "1" });
    check("верная подпись, но другая сумма → 400 bad_sum", x.status === 400 && /bad_sum/.test(x.body), x);
    x = await result({ OutSum: "99.00", InvId: String(inv1), SignatureValue: sign2("99.00", inv1, uid + 1), Shp_uid: String(uid + 1), IsTest: "1" });
    check("чужой Shp_uid → 400 bad_uid", x.status === 400 && /bad_uid/.test(x.body), x);
    x = await result({ OutSum: "99.00", InvId: "999999999", SignatureValue: sign2("99.00", 999999999, uid), Shp_uid: String(uid), IsTest: "1" });
    check("несуществующий счёт → 400 unknown_inv", x.status === 400 && /unknown_inv/.test(x.body), x);
    x = await result({ InvId: String(inv1) });
    check("без суммы и подписи → 400 bad_request", x.status === 400 && /bad_request/.test(x.body), x);
    const st = (await q("SELECT status FROM payments WHERE id = ?", [inv1]))[0].status;
    check("после подделок счёт всё ещё не оплачен", st === "new", st);

    console.log("Оплата +2 попыток");
    x = await okResult(inv1, uid, "99.000000");
    check("верное уведомление (OutSum 99.000000, подпись заглавными) → 200 OK" + inv1, x.status === 200 && x.body === "OK" + inv1, x);
    r = await api("me", T);
    check("попытки: +2 расширение, баланс 0", r.body.data.attempts.extra === 2 && r.body.data.attempts.total === 5 && r.body.data.wallet.balance === 0, r.body.data.attempts);
    x = await okResult(inv1, uid, "99.000000");
    check("повтор уведомления → снова OK, без второго начисления", x.status === 200 && x.body === "OK" + inv1, x);
    let n = (await q("SELECT COUNT(*) n FROM ledger_tx WHERE payment_id = ?", [inv1]))[0].n;
    let pr = (await q("SELECT status, fee, result_count, raw_result FROM payments WHERE id = ?", [inv1]))[0];
    check("по счёту ровно 2 операции (пополнение + покупка), комиссия 350 коп., уведомлений 2", n === 2 && Number(pr.fee) === 350 && pr.result_count === 2, { n, pr });
    check("подпись и e-mail плательщика в сохранённом уведомлении не хранятся", pr.raw_result && !("SignatureValue" in pr.raw_result) && !("EMail" in pr.raw_result) && pr.raw_result.OutSum === "99.000000", pr.raw_result);
    r = await api("pay_status", T, { inv: inv1 });
    check("pay_status: paid, без пометок", r.body.data.payment.status === "paid" && r.body.data.payment.note === null, r.body.data.payment);
    r = await api("pay_status", T2, { inv: inv1 });
    check("чужой счёт → 404", r.status === 404, r);
    r = await api("pay", T, { product: "extra2" });
    check("второе «+2» за день → already_extended, счёт не создаётся", r.body.error && r.body.error.code === "already_extended", r);
    r = await api("pay", T, { product: "extra2", idem: "k1" });
    check("старый ключ оплаченного счёта → pay_used", r.body.error && r.body.error.code === "pay_used", r);

    console.log("Пополнение и покупки с баланса");
    r = await api("pay", T, { amount: "500" });
    const inv2 = r.body.data.payment.inv;
    check("счёт на пополнение 500.00 ₽", r.body.data.robokassa.params.OutSum === "500.00" && r.body.data.payment.purpose === "topup", r.body.data);
    x = await okResult(inv2, uid, "500.00");
    r = await api("me", T);
    check("после оплаты баланс 500 ₽", x.status === 200 && r.body.data.wallet.balance === 50000, r.body.data.wallet);
    r = await api("pay", T, { product: "sub_month" });
    check("подписку на месяц картой при достаточном балансе → use_balance", r.body.error && r.body.error.code === "use_balance", r);
    r = await api("buy", T, { product: "sub_month", idem: "b1" });
    check("покупка подписки с баланса: 6 попыток, баланс 201 ₽", r.status === 200 && r.body.data.me.subscription &&
      r.body.data.me.attempts.base === 6 && r.body.data.me.wallet.balance === 20100, r.body.data && r.body.data.me);
    const ends1 = r.body.data.me.subscription.ends;
    r = await api("buy", T, { product: "sub_month", idem: "b1" });
    check("повтор покупки с тем же ключом — без второго списания", r.body.data.me.wallet.balance === 20100 && r.body.data.me.subscription.ends === ends1, r.body.data.me.wallet);
    r = await api("buy", T, { product: "sub_year" });
    check("годовая с баланса при 201 ₽ → no_money", r.body.error && r.body.error.code === "no_money", r);
    r = await api("pay", T, { product: "sub_year" });
    const inv3 = r.body.data.payment.inv;
    check("годовая картой: к оплате 1990 − 201 = 1789 ₽", r.body.data.robokassa.params.OutSum === "1789.00", r.body.data.robokassa.params);
    x = await okResult(inv3, uid, "1789.00");
    r = await api("me", T);
    const days = (r.body.data.subscription.ends - ends1) / 864e5;
    check("год добавлен к концу месяца (+365 дней), баланс 0", Math.round(days) === 365 && r.body.data.wallet.balance === 0 && r.body.data.subscription.product === "sub_year", { days, w: r.body.data.wallet });

    console.log("Кошелёк и продление");
    r = await api("wallet", T);
    const h = r.body.data.history;
    check("история: 3 оплаты и 1 покупка с баланса, новые сверху", h.length === 4 && h.filter(i => i.kind === "payment").length === 3 &&
      h.some(i => i.kind === "purchase" && i.amount === -29900) && h[0].ts >= h[h.length - 1].ts, h);
    r = await api("sub_renew", T, { on: false });
    check("галочка продления выключается", r.body.data.me.subscription.renew === false, r.body.data.me.subscription);
    r = await api("sub_renew", T, { on: true });
    check("и включается", r.body.data.me.subscription.renew === true);
    r = await api("sub_renew", T2, { on: true });
    check("без подписки → no_subscription", r.body.error && r.body.error.code === "no_subscription", r);
    await q("UPDATE subscriptions SET ends_at = UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE WHERE user_id = ?", [uid]);
    await q("CALL mk_billing_tick()");
    r = await api("me", T);
    check("срок вышел, на балансе 0 → подписка закончилась, снова 3 попытки", r.body.data.subscription === null && r.body.data.attempts.base === 3, r.body.data.subscription);
    await q("CALL mk_adjust(?, 199000, 'billtest: проверка продления', 'billtest')", [EM(1)]);
    await q("UPDATE subscriptions SET status = 'active', ended_at = NULL, ends_at = UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE, renew_from_wallet = 1 WHERE user_id = ?", [uid]);
    await q("CALL mk_billing_tick()");
    r = await api("me", T);
    check("с деньгами на балансе продлилась на год, списано 1990 ₽", r.body.data.subscription && r.body.data.subscription.days_left >= 364 &&
      r.body.data.wallet.balance === 0, { s: r.body.data.subscription, w: r.body.data.wallet });
    await q("CALL mk_billing_tick()");
    n = (await q("SELECT COUNT(*) n FROM ledger_tx WHERE user_id = ? AND kind = 'renew'", [uid]))[0].n;
    check("повторный запуск задачи не продлевает второй раз", n === 1, n);

    console.log("Особые случаи");
    await q("INSERT INTO payments (user_id, amount, purpose, description, is_test, expires_at) VALUES (?, 9900, 'topup', 'боевой', 0, UTC_TIMESTAMP(3) + INTERVAL 1 DAY)", [uid]);
    const invReal = (await q("SELECT LAST_INSERT_ID() id"))[0].id;
    x = await okResult(invReal, uid, "99.00");
    check("тестовое уведомление по боевому счёту → 400 test_for_real", x.status === 400 && /test_for_real/.test(x.body), x);
    r = await api("pay", T, { amount: "100" });
    const inv4 = r.body.data.payment.inv;
    await q("UPDATE payments SET expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE WHERE id = ?", [inv4]);
    await q("CALL mk_billing_tick()");
    check("неоплаченный счёт после срока → expired", (await q("SELECT status FROM payments WHERE id = ?", [inv4]))[0].status === "expired");
    x = await okResult(inv4, uid, "100.00");
    r = await api("me", T);
    check("оплата пришла после срока — всё равно зачисляем (100 ₽)", x.status === 200 && r.body.data.wallet.balance === 10000, r.body.data.wallet);

    // «+2» оплачено картой, но к приходу денег уже есть (куплено с другого устройства) → деньги остаются на балансе
    r = await enter(3, "Два устройства");
    const T3 = r.body.data.token, uid3 = Number(r.body.data.me.user.id);
    r = await api("pay", T3, { product: "extra2" });
    const inv5 = r.body.data.payment.inv;
    await q("UPDATE attempt_days SET extra = 2 WHERE user_id = ?", [uid3]);
    await q("INSERT IGNORE INTO attempt_days (user_id, day, extra) VALUES (?, (SELECT mk_local_day(tz) FROM users WHERE id = ?), 2)", [uid3, uid3]);
    x = await okResult(inv5, uid3, "99.00");
    r = await api("pay_status", T3, { inv: inv5 });
    check("товар выдать нельзя → оплата принята, 99 ₽ на балансе, пометка product_unavailable",
      x.status === 200 && r.body.data.payment.note === "product_unavailable" && r.body.data.me.wallet.balance === 9900, r.body.data);

    console.log("Возврат и удаление");
    let e = null; try { await q("CALL mk_user_erase(?, 'billtest')", [EM(1)]); } catch (err) { e = err.message; }
    check("удаление при ненулевом балансе → wallet_not_empty", e === "wallet_not_empty", e);
    const rf = (await q("CALL mk_refund(?, NULL, 'billtest: возврат остатка', 'billtest')", [inv4]))[0][0];
    check("возврат остатка 100 ₽ по счёту", Number(rf.refunded) === 10000 && Number(rf.balance_after) === 0, rf);
    erasedIds.push(uid);
    await q("CALL mk_user_erase(?, 'billtest')", [EM(1)]);
    const ue = (await q("SELECT phone, email, name, status FROM users WHERE id = ?", [uid]))[0];
    const pays = (await q("SELECT COUNT(*) n FROM payments WHERE user_id = ? AND raw_result IS NULL", [uid]))[0].n;
    check("игрок с оплатами обезличен, платежи сохранены без уведомлений", ue && ue.phone === "erased-" + uid && ue.email === null && ue.status === "blocked" && pays >= 4, { ue, pays });
    r = await api("me", T);
    check("его токен больше не действует", r.status === 401, r.status);

    console.log("Сверка учёта");
    const bad = (await q("CALL mk_check_ledger()"))[0];
    check("балансы = сумма проводок, каждая операция сходится в 0", bad.length === 0, bad);
    const errAfter = (await q("SELECT COUNT(*) n FROM api_errors"))[0].n;
    check("внутренних ошибок (500) за прогон нет", errAfter === errBefore, await q("SELECT * FROM api_errors ORDER BY id DESC LIMIT 3"));
  } finally {
    if (!process.env.KEEP) await cleanup();
    for (const k of tempSecrets) await q("DELETE FROM secrets WHERE k = ?", [k]);
    console.log("\nИтого: " + pass + " прошло, " + fail + " упало" + (tempSecrets.length ? " (пароли были временные, убраны)" : ""));
    await c.end();
    process.exit(fail ? 1 : 0);
  }
})().catch(e => { console.log("СБОЙ:", e.message); process.exit(2); });
