// Mizan Voter Search (Android) — লাইসেন্স API
// একটাই কী; প্রথমবার ৭ দিন; মেয়াদ বাড়াতে শুধু licenses.expiry_date বদলাতে হয়।
// PC-র একই টেবিল ব্যবহার করে: license_keys + licenses  (নতুন কোনো টেবিল লাগে না)
// অ্যাপ সরাসরি ডাটাবেসে যায় না; শুধু এই API-তে HTTPS কল করে। ডাটাবেস পাসওয়ার্ড থাকে শুধু Vercel-এর ENV-এ।
const express = require("express");
const { Pool } = require("pg");


// এই মোবাইল অ্যাপের একমাত্র লাইসেন্স কী (license_keys টেবিলে আগে থেকেই আছে)
const PRODUCT_KEY = "6641-719F-5C80-B0D0-C383";
const FIRST_DAYS = 7;   // প্রথমবার সক্রিয় করলে কতদিন চলবে। এরপর মেয়াদ বাড়াতে licenses টেবিলে শুধু expiry_date বদলান।

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 4 });
const NOW = "(now() at time zone 'utc')";                       // timestamp (without tz) কলামের সাথে মেলানোর জন্য
const EXP_MS = "(extract(epoch from expiry_date) * 1000)::bigint";

const app = express();
app.use(express.json({ limit: "10kb" }));
app.set("trust proxy", 1);

// সাধারণ রেট-লিমিট: প্রতি IP-তে মিনিটে ৩০ অনুরোধ
const hits = new Map();
app.use((req, res, next) => {
  const k = req.ip, now = Date.now();
  const a = (hits.get(k) || []).filter((t) => now - t < 60000);
  a.push(now); hits.set(k, a);
  if (a.length > 30) return res.status(429).json({ ok: false, message: "অনেক বেশি অনুরোধ, একটু পরে চেষ্টা করুন" });
  next();
});

const clean = (s, n = 120) => String(s || "").trim().slice(0, n);
const fail = (res, message) => res.json({ ok: false, message });
const serverError = (res, e) => { console.error(e); res.status(500).json({ ok: false, message: "সার্ভার ত্রুটি, একটু পরে চেষ্টা করুন" }); };

// কী ঠিক কিনা — PC-র মতোই: শুধু এই সফটওয়্যারের কী চলবে, আর license_keys-এ চালু (is_active) থাকতে হবে
async function checkKey(typed) {
  const k = String(typed || "").replace(/\s+/g, "").toUpperCase();
  if (!k) return { err: "লাইসেন্স কী দিন" };
  if (k !== PRODUCT_KEY.toUpperCase()) return { err: "লাইসেন্স কী ভুল দিয়েছেন।" };
  const r = await pool.query(`select license_key, is_active, max_activations from license_keys where license_key=$1`, [PRODUCT_KEY]);
  const kr = r.rows[0];
  if (!kr) return { err: "লাইসেন্স কী সার্ভারে খুঁজে পাওয়া যায়নি।" };
  if (!kr.is_active) return { err: "এই লাইসেন্স কী বর্তমানে বন্ধ আছে।" };
  return { kr };
}

// ---- সক্রিয় করা  (PC-র ProcessLicenseActivationAsync-এর মতো) ----
app.post("/v1/activate", async (req, res) => {
  try {
    const hw = clean(req.body.deviceId, 64);                 // licenses.hardware_id = ফোনের ডিভাইস আইডি
    const name = clean(req.body.name), contact = clean(req.body.contact, 30);
    if (hw.length < 16) return fail(res, "ডিভাইস আইডি ঠিক নেই");
    if (!name || contact.length < 6) return fail(res, "নাম ও মোবাইল নম্বর দিন");

    const { kr, err } = await checkKey(req.body.key);
    if (err) return fail(res, err);
    const key = kr.license_key;

    // ১) এই ফোন আগেই রেজিস্টার করা? (মেয়াদ বাড়ানোর পর আবার "সক্রিয় করুন" চাপলে এখানেই নতুন মেয়াদ পাবে)
    const ex = await pool.query(
      `select is_active, ${EXP_MS} as exp_ms, expiry_date > ${NOW} as valid from licenses where license_key=$1 and hardware_id=$2`, [key, hw]);
    if (ex.rows[0]) {
      const row = ex.rows[0];
      if (!row.is_active) return fail(res, "এই ফোনের লাইসেন্স বাতিল করা হয়েছে।");
      if (!row.valid) return fail(res, "লাইসেন্সের মেয়াদ শেষ হয়ে গেছে। বিক্রেতার সাথে যোগাযোগ করুন।");
      await pool.query(`update licenses set customer_name=$3, contact=$4, last_check=${NOW} where license_key=$1 and hardware_id=$2`, [key, hw, name, contact]);
      return res.json({ ok: true, trial: false, key, expiryMs: Number(row.exp_ms), message: "লাইসেন্স সক্রিয় আছে" });
    }

    // ২) নতুন ফোন — সর্বোচ্চ একটিভেশন বাকি আছে?
    const cnt = await pool.query(`select count(*)::int as n from licenses where license_key=$1`, [key]);
    if (cnt.rows[0].n >= kr.max_activations) return fail(res, "লাইসেন্স মূল কী টি'র সর্বোচ্চ একটিভেশন হয়ে গেছে।");

    // ৩) সার্ভারের সময়ে ইস্যু ও প্রথম মেয়াদ বসানো
    const ins = await pool.query(
      `insert into licenses (hardware_id, license_key, customer_name, contact, issue_date, expiry_date, is_active, last_check, is_trial)
       values ($1,$2,$3,$4, ${NOW}, ${NOW} + make_interval(days => $5::int), true, ${NOW}, false)
       returning ${EXP_MS} as exp_ms`, [hw, key, name, contact, FIRST_DAYS]);
    res.json({ ok: true, trial: false, key, expiryMs: Number(ins.rows[0].exp_ms), message: `সক্রিয় হয়েছে — ${FIRST_DAYS} দিন চলবে` });
  } catch (e) { serverError(res, e); }
});

// ---- পুনরায় যাচাই  (PC-র ValidateLicenseWithServerAsync-এর মতো) ----
app.post("/v1/check", async (req, res) => {
  try {
    const hw = clean(req.body.deviceId, 64);
    if (hw.length < 16) return fail(res, "ডিভাইস আইডি ঠিক নেই");

    const { kr, err } = await checkKey(req.body.key);
    if (err) return fail(res, err);

    const r = await pool.query(
      `select is_active, ${EXP_MS} as exp_ms, expiry_date > ${NOW} as valid from licenses where license_key=$1 and hardware_id=$2`, [kr.license_key, hw]);
    const row = r.rows[0];
    if (!row) return fail(res, "এই ফোনটির লাইসেন্স সার্ভারে পাওয়া যায়নি।");
    if (!row.is_active) return fail(res, "এই ফোনের জন্য লাইসেন্স নিষ্ক্রিয় করা হয়েছে।");
    if (!row.valid) return fail(res, "লাইসেন্সের মেয়াদ শেষ হয়ে গেছে।");

    await pool.query(`update licenses set last_check=${NOW} where license_key=$1 and hardware_id=$2`, [kr.license_key, hw]);
    res.json({ ok: true, trial: false, key: kr.license_key, expiryMs: Number(row.exp_ms) });
  } catch (e) { serverError(res, e); }
});

app.get("/", (_req, res) => res.send("Mizan mobile license API OK"));

// লোকাল চালালে পোর্ট ধরবে; Vercel-এ শুধু app এক্সপোর্ট হয়
if (require.main === module) app.listen(process.env.PORT || 3000, () => console.log("license api up"));
module.exports = app;
