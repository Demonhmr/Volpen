// Выполняет SQL на базе MK изнутри контейнера n8n (там есть драйвер mysql2).
// stdin: содержимое /root/mk-db.env, строка "---SQL---", затем SQL.
// Операторы разделяются строкой "-- ;;" (процедуры можно писать без DELIMITER).
// Режим сессии строгий и UTC: процедуры запоминают sql_mode на момент создания.
const fs = require("fs");
const input = fs.readFileSync(0, "utf8");
const [envText, sqlText = ""] = input.split("\n---SQL---\n");
const env = Object.fromEntries(envText.split("\n").filter(l => l.includes("=") && !l.startsWith("#"))
  .map(l => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]));
const glob = require("fs").readdirSync("/usr/local/lib/node_modules/n8n/node_modules/.pnpm").find(d => d.startsWith("mysql2@"));
const mysql = require("/usr/local/lib/node_modules/n8n/node_modules/.pnpm/" + glob + "/node_modules/mysql2/promise");
(async () => {
  const c = await mysql.createConnection({ host: env.DB_HOST, user: env.DB_USER, password: env.DB_PASSWORD,
    database: env.DB_NAME, charset: "utf8mb4_0900_ai_ci", dateStrings: true, supportBigNumbers: true, bigNumberStrings: true });
  await c.query("SET SESSION sql_mode='STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION', time_zone='+00:00'");
  const parts = sqlText.split(/^-- ;;\s*$/m).map(s => s.trim()).filter(s => s && !/^(--[^\n]*\n?)*$/.test(s));
  let fail = 0;
  for (const s of parts) {
    const head = s.replace(/^(--[^\n]*\n)+/, "").split("\n")[0].slice(0, 90);
    try {
      const [r] = await c.query(s);
      if (Array.isArray(r)) {
        const sets = Array.isArray(r[0]) ? r.filter(Array.isArray) : [r];
        for (const rows of sets) console.log(JSON.stringify(rows, null, 0));
      } else if (process.env.VERBOSE) console.log("ok:", head);
    } catch (e) { fail++; console.log("ОШИБКА в «" + head + "»: " + e.code + " " + e.message); if (!process.env.CONTINUE) break; }
  }
  await c.end();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log("ОШИБКА подключения:", e.code, e.message); process.exit(2); });
