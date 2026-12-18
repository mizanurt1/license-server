# মোবাইল লাইসেন্স সার্ভার (ছোট API)

**কেন আলাদা সার্ভার?** PC প্রোগ্রামের exe-তে ডাটাবেসের পাসওয়ার্ড বসানো আছে; কেউ exe খুললেই সেটা পেয়ে যাবে। APK-তে সেটা বসালে আরও সহজে বের হবে। তাই মোবাইল অ্যাপ ডাটাবেসে যায় না — শুধু এই API-কে ডাকে।
(পরামর্শ: PC-র বর্তমান ডাটাবেস পাসওয়ার্ড এখনই বদলে ফেলুন এবং পরে PC প্রোগ্রামকেও এই ধরনের API-তে নিন।)

## সেটআপ (Render.com / Railway / যেকোনো Node হোস্টে ফ্রিতেই চলে)
1. `schema.sql` একবার ডাটাবেসে চালান (নতুন দুটি টেবিল; PC-র টেবিলে হাত পড়ে না)।
2. এই ফোল্ডারটি GitHub-এ দিয়ে Render-এ "Web Service" বানান: Build `npm install`, Start `npm start`।
3. Environment variable: `DATABASE_URL` = আপনার Postgres কানেকশন স্ট্রিং (এটি শুধু সার্ভারেই থাকবে)।
4. সার্ভারের ঠিকানা (যেমন `https://xxx.onrender.com`) + `/v1` নিয়ে Android প্রজেক্টের `gradle.properties`-এ বসান:
   `LICENSE_API_URL=https://xxx.onrender.com/v1` — তারপর APK বানান।

## নতুন লাইসেন্স কী দেওয়া
```sql
insert into mobile_license_keys (license_key, max_activations, valid_days, note)
values ('MZN-ANDR-0001', 1, 365, 'গ্রাহকের নাম');
```
- লাইসেন্স **ফোনের ডিভাইস আইডির সাথে** বাঁধা; একই মোবাইল নম্বর দিয়ে PC ও ফোন দুটোর আলাদা লাইসেন্স চলে।
- কী ছাড়া "ট্রায়াল" চাপলে প্রতি ফোনে একবার ৭ দিন।
- বন্ধ করতে: `update mobile_license_keys set is_active=false where license_key='…';`
- অ্যাপ প্রতি ২৪ ঘণ্টায় একবার (ইন্টারনেট থাকলে) যাচাই করে; অফলাইনে সর্বোচ্চ ৩০ দিন চলে।
