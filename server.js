// Mizan — সব সফটওয়্যারের জন্য একটাই লাইসেন্স API  (Windows প্রোগ্রাম + Android অ্যাপ)
// একই টেবিল: license_keys (সফটওয়্যারের মূল কী) + licenses (কোন ডিভাইস/কম্পিউটার সক্রিয়)।
// ক্লায়েন্ট কখনো ডাটাবেসে যায় না; পাসওয়ার্ড থাকে শুধু সার্ভারের ENV (DATABASE_URL)-এ।
const express = require("express");
const { Pool } = require("pg");

// ---- কোন প্রোডাক্টে কোন কী চলবে (ঐচ্ছিক সুরক্ষা) ----
// ক্লায়েন্ট "product" পাঠালে এবং সেটি এখানে থাকলে শুধু ওই তালিকার কী-ই চলবে (এক সফটওয়্যারের কী অন্যটিতে চলবে না)।
// এখানে নেই এমন product এলে license_keys-এ চালু (is_active) যেকোনো কী চলবে — তাই নতুন সফটওয়্যার যোগ করতে সার্ভার বদলানো লাগে না।
const PRODUCTS = {
  "voter-android": ["6641-719F-5C80-B0D0-C383"],
  "voter-pc":      ["97E0-EEFF-6A9E-7396-219B"],
  "photo-edit": ["A47F-D3FE-93DF-2841-71B4"],
  "easy-copy":  ["E202-2920-B246-E0E3-289C"],
  "doc-auto":   ["9BB2-64CB-1FE1-3409-0D74"],
  "i-copy":     ["7096-9856-67B4-D867-D3EB"],
  "dokan":      ["EA2A-D4A3-77E2-69EF-9428"],
};

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === "disable" ? false : { rejectUnauthorized: false },
  max: 4,
});

const NOW = "(now() at time zone 'utc')"; // timestamp (without tz) কলামের সাথে মেলানোর জন্য
const MS = (c) => `(extract(epoch from ${c}) * 1000)::bigint`;

const app = express();
app.use(express.json({ limit: "10kb" }));
app.set("trust proxy", 1);

// সাধারণ রেট-লিমিট: প্রতি IP-তে মিনিটে ৩০ অনুরোধ
const hits = new Map();
app.use((req, res, next) => {
  const k = req.ip,
    now = Date.now();
  const a = (hits.get(k) || []).filter((t) => now - t < 60000);
  a.push(now);
  hits.set(k, a);
  if (a.length > 30)
    return res
      .status(429)
      .json({ ok: false, message: "অনেক বেশি অনুরোধ, একটু পরে চেষ্টা করুন" });
  next();
});

const clean = (s, n = 120) => String(s || "").trim().slice(0, n);
const normKey = (s) => String(s || "").replace(/\s+/g, "").toUpperCase();
const send = (res, o) =>
  res.json(Object.assign({ ok: false, registered: false, trial: false }, o));
const fail = (res, message, extra) =>
  send(res, Object.assign({ ok: false, message }, extra));
const serverError = (res, e) => {
  console.error(e);
  res
    .status(500)
    .json({ ok: false, message: "সার্ভার ত্রুটি, একটু পরে চেষ্টা করুন" });
};

// এখন Windows ও Android উভয় ক্ষেত্রেই মূল পরিচয় = license_key + hardware_id
// contact শুধু তথ্য হিসেবে রাখা হয়, identity-র অংশ নয়।
// ফলে একই ডিভাইসে নাম/মোবাইল পাল্টে নতুন ট্রায়াল পাওয়া যায় না।
function identity(body) {
  const platform = clean(body.platform, 20).toLowerCase() || "windows";
  const hw = clean(body.deviceId || body.hardwareId, 128);
  const contact = clean(body.contact, 30);
  return {
    platform,
    hw,
    contact,
    label: platform === "android" ? "ফোনের" : "কম্পিউটারের",
  };
}

// সব জায়গায় শুধু key + hardware_id দিয়ে খোঁজা হয়
function where(id, key, from = 1) {
  return {
    sql: `license_key=$${from} and hardware_id=$${from + 1}`,
    args: [key, id.hw],
  };
}

// মূল কী ঠিক আছে কি না (license_keys + ঐচ্ছিক product-তালিকা)
async function checkKey(db, typed, product) {
  const k = normKey(typed);
  if (!k) return { err: "লাইসেন্স কী দিন" };

  const list = PRODUCTS[clean(product, 40).toLowerCase()];
  if (list && !list.map(normKey).includes(k))
    return { err: "এই লাইসেন্স কী এই সফটওয়্যারের জন্য নয়।" };

  let r;
  try {
    r = await db.query(
      `select license_key, is_active, max_activations, coalesce(first_days, 7) as first_days
       from license_keys
       where upper(replace(license_key,' ',''))=$1`,
      [k]
    );
  } catch (e) {
    // first_days কলাম এখনো নেই → ৭ দিন ধরে নিন
    if (e.code !== "42703") throw e;
    r = await db.query(
      `select license_key, is_active, max_activations, 7 as first_days
       from license_keys
       where upper(replace(license_key,' ',''))=$1`,
      [k]
    );
  }

  const kr = r.rows[0];
  if (!kr) return { err: "লাইসেন্স কি ভুল দিয়েছেন।" };
  if (!kr.is_active) return { err: "মূল লাইসেন্স কী টি বন্ধ করে দেওয়া হয়েছে" };
  return { kr };
}

const SEL = `is_active, ${MS("expiry_date")} as exp_ms, ${MS("last_check")} as chk_ms, expiry_date > ${NOW} as valid, is_trial`;
const reply = (row, key, message) => ({
  ok: true,
  registered: true,
  trial: !!row.is_trial,
  key,
  expiryMs: Number(row.exp_ms),
  lastCheckMs: Number(row.chk_ms),
  message,
});

// ---- সক্রিয় করা: আগে থাকলে বর্তমান অবস্থা, নইলে নতুন একটিভেশন ----
app.post("/v1/activate", async (req, res) => {
  const id = identity(req.body);
  if (id.hw.length < 8) return fail(res, "ডিভাইস আইডি ঠিক নেই");

  const name = clean(req.body.name || req.body.customerName);
  const contact = id.contact;
  if (!name || contact.length < 6)
    return fail(res, "নাম ও মোবাইল নম্বর দিন");

  const db = await pool.connect();
  try {
    const { kr, err } = await checkKey(db, req.body.key, req.body.product);
    if (err) return fail(res, err);
    const key = kr.license_key;

    await db.query("begin");
    // একই কী-তে একসাথে দুজন সক্রিয় করলে সীমা না ভাঙে
    await db.query("select pg_advisory_xact_lock(hashtext($1))", [key]);

    // ★ এখন শুধু key + hardware_id দিয়ে খোঁজা হয় (contact বাদ)
    const w = where(id, key);
    const ex = await db.query(
      `select ${SEL} from licenses where ${w.sql} limit 1`,
      w.args
    );

    if (ex.rows[0]) {
      const row = ex.rows[0];
      await db.query("commit");

      if (!row.is_active)
        return fail(
          res,
          `এই ${id.label} জন্য লাইসেন্স নিষ্ক্রিয়/বাতিল করা হয়েছে।`,
          { registered: true }
        );
      if (!row.valid)
        return fail(
          res,
          "লাইসেন্স আগেই ছিল কিন্তু এখন আর বৈধ নয়। মেয়াদ শেষ হয়ে গেছে।",
          { registered: true }
        );

      // আগে থেকে আছে → নতুন ট্রায়াল নয়, শুধু নাম/কন্টাক্ট আপডেট
      await pool.query(
        `update licenses
         set customer_name=$1, contact=$2, last_check=${NOW}
         where license_key=$3 and hardware_id=$4`,
        [name, contact, key, id.hw]
      );

      return send(res, reply(row, key, "লাইসেন্স সক্রিয় আছে"));
    }

    // নতুন অ্যাক্টিভেশন
    const cnt = await db.query(
      `select count(*)::int as n from licenses where license_key=$1`,
      [key]
    );
    if (cnt.rows[0].n >= kr.max_activations) {
      await db.query("commit");
      return fail(
        res,
        "লাইসেন্স মূল কী টি‘র সর্বোচ্চ একটিভেশন হয়ে গেছে।"
      );
    }

    const days = Math.max(1, Math.min(3650, Number(kr.first_days) || 7));
    const trial = req.body.trial === true;

    const ins = await db.query(
      `insert into licenses
         (hardware_id, license_key, customer_name, contact, issue_date, expiry_date, is_active, last_check, is_trial)
       values
         ($1, $2, $3, $4, ${NOW}, ${NOW} + make_interval(days => $5::int), true, ${NOW}, $6)
       returning ${SEL}`,
      [id.hw, key, name, contact, days, trial]
    );

    await db.query("commit");
    send(
      res,
      reply(ins.rows[0], key, `সক্রিয় হয়েছে — ${days} দিন চলবে`)
    );
  } catch (e) {
    try {
      await db.query("rollback");
    } catch (_) {}
    serverError(res, e);
  } finally {
    db.release();
  }
});

// ---- যাচাই: key চালু? এই ডিভাইসের রেকর্ড চালু ও মেয়াদ আছে? ----
app.post("/v1/check", async (req, res) => {
  try {
    const id = identity(req.body);
    if (id.hw.length < 8) return fail(res, "ডিভাইস আইডি ঠিক নেই");

    const { kr, err } = await checkKey(pool, req.body.key, req.body.product);
    if (err)
      return fail(
        res,
        err.replace(
          "লাইসেন্স কি ভুল দিয়েছেন।",
          "লাইসেন্স কী সার্ভারে খুঁজে পাওয়া যায়নি।"
        )
      );

    const w = where(id, kr.license_key);
    const r = await pool.query(
      `select ${SEL} from licenses where ${w.sql} limit 1`,
      w.args
    );
    const row = r.rows[0];

    if (!row)
      return fail(
        res,
        `এই ${id.label} লাইসেন্স সার্ভারে পাওয়া যায়নি।`,
        { registered: false }
      );
    if (!row.is_active)
      return fail(
        res,
        `এই ${id.label} জন্য লাইসেন্স নিষ্ক্রিয় করা হয়েছে।`,
        { registered: true }
      );
    if (!row.valid)
      return fail(res, "লাইসেন্সের মেয়াদ শেষ হয়ে গেছে।", {
        registered: true,
        expiryMs: Number(row.exp_ms),
      });

    if (req.body.readonly !== true) {
      await pool.query(
        `update licenses set last_check=${NOW} where ${w.sql}`,
        w.args
      );
      row.chk_ms = Date.now();
    }

    send(res, reply(row, kr.license_key, ""));
  } catch (e) {
    serverError(res, e);
  }
});

app.get("/", (_req, res) => res.send("Mizan license API OK (v2)"));

// লোকাল চালালে পোর্ট ধরবে; Vercel-এ শুধু app এক্সপোর্ট হয়
if (require.main === module)
  app.listen(process.env.PORT || 3000, () => console.log("license api up"));

module.exports = app;
