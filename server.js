// Mizan Voter Search — মোবাইল লাইসেন্স API
// অ্যাপ সরাসরি ডাটাবেসে যায় না; শুধু এই API-তে HTTPS কল করে। ডাটাবেস পাসওয়ার্ড থাকে শুধু সার্ভারের ENV-এ।
const express = require("express");
const { Pool } = require("pg");

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 4 });
const TRIAL_DAYS = 7;
const app = express();
app.use(express.json({ limit: "10kb" }));
app.set("trust proxy", 1);

// খুব সাধারণ রেট-লিমিট: প্রতি IP-তে মিনিটে ৩০ অনুরোধ
const hits = new Map();
app.use((req, res, next) => {
  const k = req.ip, now = Date.now();
  const a = (hits.get(k) || []).filter((t) => now - t < 60000);
  a.push(now); hits.set(k, a);
  if (a.length > 30) return res.status(429).json({ ok: false, message: "অনেক বেশি অনুরোধ, একটু পরে চেষ্টা করুন" });
  next();
});

const clean = (s, n = 120) => String(s || "").trim().slice(0, n);
const fail = (res, message, code = 200) => res.status(code).json({ ok: false, message });

async function bestLicense(deviceId) {
  const r = await pool.query(
    `select * from mobile_licenses where device_id=$1 and is_active and expiry_date > now() order by expiry_date desc limit 1`, [deviceId]);
  return r.rows[0] || null;
}

// ---- সক্রিয় করা / ট্রায়াল ----
app.post("/v1/activate", async (req, res) => {
  try {
    const deviceId = clean(req.body.deviceId, 64), name = clean(req.body.name), contact = clean(req.body.contact, 30);
    const key = clean(req.body.key, 60);
    if (deviceId.length < 16) return fail(res, "ডিভাইস আইডি ঠিক নেই");

    if (!key) { // ট্রায়াল: প্রতি ফোনে একবারই
      const ex = await pool.query(`select * from mobile_licenses where device_id=$1 and license_key='' limit 1`, [deviceId]);
      if (ex.rows[0]) {
        const row = ex.rows[0];
        if (new Date(row.expiry_date) < new Date()) return fail(res, "এই ফোনের ট্রায়াল শেষ। লাইসেন্স কী নিন।");
        return res.json({ ok: true, trial: true, expiryMs: new Date(row.expiry_date).getTime(), message: "ট্রায়াল চালু আছে" });
      }
      const ins = await pool.query(
        `insert into mobile_licenses (device_id, license_key, customer_name, contact, expiry_date, is_trial, last_check)
         values ($1,'',$2,$3, now() + ($4 || ' days')::interval, true, now()) returning expiry_date`, [deviceId, name, contact, String(TRIAL_DAYS)]);
      return res.json({ ok: true, trial: true, expiryMs: new Date(ins.rows[0].expiry_date).getTime(), message: `${TRIAL_DAYS} দিনের ট্রায়াল শুরু` });
    }

    const k = await pool.query(`select * from mobile_license_keys where license_key=$1`, [key]);
    const kr = k.rows[0];
    if (!kr || !kr.is_active) return fail(res, "লাইসেন্স কী সঠিক নয় বা বন্ধ");
    const used = await pool.query(
      `select count(distinct device_id)::int as n from mobile_licenses where license_key=$1 and is_active and device_id<>$2`, [key, deviceId]);
    if (used.rows[0].n >= kr.max_activations) return fail(res, "এই কী আর কোনো নতুন ফোনে চলবে না (সীমা শেষ)");

    const up = await pool.query(
      `insert into mobile_licenses (device_id, license_key, customer_name, contact, expiry_date, is_trial, last_check)
       values ($1,$2,$3,$4, now() + ($5 || ' days')::interval, false, now())
       on conflict (device_id, license_key) do update set customer_name=excluded.customer_name, contact=excluded.contact, last_check=now(), is_active=true
       returning expiry_date`, [deviceId, key, name, contact, String(kr.valid_days)]);
    const exp = new Date(up.rows[0].expiry_date);
    if (exp < new Date()) return fail(res, "এই কী-র মেয়াদ শেষ");
    res.json({ ok: true, trial: false, expiryMs: exp.getTime(), message: "লাইসেন্স সক্রিয় হয়েছে" });
  } catch (e) { console.error(e); fail(res, "সার্ভার ত্রুটি", 500); }
});

// ---- পুনরায় যাচাই ----
app.post("/v1/check", async (req, res) => {
  try {
    const deviceId = clean(req.body.deviceId, 64), key = clean(req.body.key, 60);
    if (deviceId.length < 16) return fail(res, "ডিভাইস আইডি ঠিক নেই");
    if (key) {
      const k = await pool.query(`select is_active from mobile_license_keys where license_key=$1`, [key]);
      if (!k.rows[0] || !k.rows[0].is_active) return fail(res, "লাইসেন্স কী বন্ধ করা হয়েছে");
    }
    const lic = await pool.query(
      `select * from mobile_licenses where device_id=$1 and license_key=$2 and is_active and expiry_date > now() limit 1`, [deviceId, key]);
    const row = lic.rows[0] || (key ? null : await bestLicense(deviceId));
    if (!row) return fail(res, "লাইসেন্স নেই বা মেয়াদ শেষ");
    await pool.query(`update mobile_licenses set last_check=now() where id=$1`, [row.id]);
    res.json({ ok: true, trial: row.is_trial, expiryMs: new Date(row.expiry_date).getTime() });
  } catch (e) { console.error(e); fail(res, "সার্ভার ত্রুটি", 500); }
});

app.get("/", (_req, res) => res.send("Mizan mobile license API OK"));
app.listen(process.env.PORT || 3000, () => console.log("license api up"));
