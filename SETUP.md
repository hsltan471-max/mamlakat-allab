# 🎮 مملكة العب — دليل النشر الكامل
# App Store & Google Play

---

## 📁 هيكل الملفات

```
MamlakатAlLab/
├── src/
│   ├── App.jsx        ← الكود الكامل (6691 سطر)
│   └── main.jsx
├── public/
│   ├── manifest.json
│   ├── icon-192.png   ← أنشئها أنت
│   ├── icon-512.png
│   └── icon-1024.png
├── index.html
├── package.json
├── vite.config.js
└── capacitor.config.json
```

---

## ⚡ الإعداد (5 دقائق)

```bash
# 1. ثبّت Node.js من nodejs.org (LTS)

# 2. ضع الملفات في مجلد
cd MamlakатAlLab

# 3. ثبّت المكتبات
npm install

# 4. جرّب على المتصفح
npm run dev
# → افتح http://localhost:3000
```

---

## 📱 iOS — App Store

### المتطلبات
- Mac + Xcode 15+
- Apple Developer Account ($99/سنة)

```bash
npm run build
npx cap add ios
npx cap sync
npx cap open ios
```

### في Xcode:
1. اختر الـ Target → **Signing & Capabilities**
2. Bundle ID: `com.sultan.mamlakatallab`
3. أضف Apple ID
4. **Product → Run** للتجربة
5. **Product → Archive** للنشر

### رفع على App Store Connect:
1. appstoreconnect.apple.com
2. My Apps → New App
3. اختر الـ Build من Xcode Archive
4. **Submit for Review** (1-3 أيام)

---

## 🤖 Android — Google Play

### المتطلبات
- Android Studio
- Google Play Developer ($25 مرة واحدة)

```bash
npm run build
npx cap add android
npx cap sync
npx cap open android
```

### في Android Studio:
1. **Build → Generate Signed Bundle/APK**
2. أنشئ Keystore جديد:
   - Path: `mamlakat-allab.keystore`
   - Password: (احفظه!)
   - Alias: `mamlakatallab`
3. اختر **Release**
4. ملف `.aab` ينتج في `app/release/`

### رفع على Google Play:
1. play.google.com/console
2. Create app → Game → Free
3. Production → Create release
4. ارفع ملف `.aab`
5. **Start rollout** (بضع ساعات)

---

## 💎 الشراء داخل التطبيق (Duna Center)

### App Store (RevenueCat - مجاني حتى $2500/شهر):
```bash
npm install @revenuecat/purchases-capacitor
```

ثم في App Store Connect:
1. My Apps → التطبيق → In-App Purchases
2. أنشئ 6 منتجات:
   - `duna_50`   → $0.99
   - `duna_100`  → $1.99
   - `duna_250`  → $4.99
   - `duna_500`  → $9.99
   - `duna_1000` → $19.99
   - `duna_2000` → $39.99

### Google Play:
1. Monetization → Products → In-app products
2. نفس الـ IDs والأسعار

---

## ✅ قائمة قبل الرفع

### الأيقونات (مطلوبة!)
- [ ] أنشئ أيقونة 1024×1024 على canva.com
- [ ] حوّلها لأحجام مختلفة على appicon.co

### App Store
- [ ] 3 Screenshots من iPhone 6.7"
- [ ] وصف بالعربي (4000 حرف)
- [ ] Keywords: العاب، بلياردو، لودو، جاكارو
- [ ] Privacy Policy: pages.flycricket.com (مجاني)
- [ ] Age Rating: 4+

### Google Play
- [ ] Feature Graphic: 1024×500
- [ ] 2-8 Screenshots
- [ ] وصف مختصر (80 حرف)

---

## ⚠️ مهم جداً

احتفظ بملف **Keystore** لـ Android في مكان آمن!
بدونه لن تتمكن من رفع تحديثات أبداً.

