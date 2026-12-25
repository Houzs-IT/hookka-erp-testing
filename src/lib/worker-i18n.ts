// ============================================================
// Worker Portal i18n
//
// Four supported languages for the shop-floor worker portal:
//   en — English
//   ms — Bahasa Melayu (Malay)
//   zh — 简体中文
//   my — မြန်မာ (Burmese)
//
// This is intentionally a tiny hand-rolled dictionary — no i18next,
// no ICU. The portal has ~60 strings total and needs zero formatting
// features, so the added dependency weight isn't worth it.
//
// To add a new string: pick an ID in dot.case, add one line to every
// dictionary, then call t("my.new.string") anywhere.
// ============================================================
import { useEffect, useState, useCallback, useSyncExternalStore } from 'react';

export type WorkerLang = 'en' | 'ms' | 'zh' | 'my';

const STORAGE_KEY = 'hookka.worker.lang';

// Subscribers so every <WorkerLayout /> re-renders when language changes.
const listeners = new Set<() => void>();
function emit() {
  for (const fn of listeners) fn();
}

function readStoredLang(): WorkerLang {
  try {
    const v = localStorage.getItem(STORAGE_KEY) as WorkerLang | null;
    if (v === 'en' || v === 'ms' || v === 'zh' || v === 'my') return v;
  } catch { /* ignore */ }
  return 'en';
}

export function setWorkerLang(lang: WorkerLang) {
  try { localStorage.setItem(STORAGE_KEY, lang); } catch { /* ignore */ }
  emit();
}

export function useWorkerLang(): WorkerLang {
  return useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    readStoredLang,
    () => 'en',
  );
}

// Dictionary shape: each key → {en, ms, zh, my}. Kept flat for
// easy grep-ability; nested translation namespaces aren't worth the
// complexity at this scale.
type Dict = Record<string, Record<WorkerLang, string>>;

const dict: Dict = {
  // ---- Brand / nav ----
  'brand.title': {
    en: 'Worker Portal',
    ms: 'Portal Pekerja',
    zh: '员工入口',
    my: 'ဝန်ထမ်းပေါ်တယ်',
  },
  'nav.home': { en: 'Home', ms: 'Utama', zh: '主页', my: 'ပင်မ' },
  'nav.history': { en: 'History', ms: 'Sejarah', zh: '记录', my: 'မှတ်တမ်း' },
  'nav.scan': { en: 'Scan', ms: 'Imbas', zh: '扫码', my: 'စကင်န်' },
  'nav.team': { en: 'Team', ms: 'Pasukan', zh: '团队', my: 'အသင်း' },
  'nav.pay': { en: 'Pay', ms: 'Gaji', zh: '薪水', my: 'လစာ' },
  'nav.me': { en: 'Me', ms: 'Saya', zh: '我', my: 'ကျွန်ုပ်' },

  // ---- Login ----
  'login.title': {
    en: 'Sign in',
    ms: 'Log masuk',
    zh: '登录',
    my: 'ဝင်ရန်',
  },
  'login.empNo': {
    en: 'Employee No',
    ms: 'No. Pekerja',
    zh: '工号',
    my: 'ဝန်ထမ်းနံပါတ်',
  },
  'login.pin': { en: 'PIN', ms: 'PIN', zh: 'PIN 密码', my: 'PIN' },
  'login.submit': {
    en: 'Sign in',
    ms: 'Log masuk',
    zh: '登录',
    my: 'ဝင်ရန်',
  },
  'login.setupTitle': {
    en: 'First-time setup',
    ms: 'Persediaan kali pertama',
    zh: '首次登录',
    my: 'ပထမဆုံးအကြိမ် ပြင်ဆင်ခြင်း',
  },
  'login.signInDesc': {
    en: 'Enter your employee number and your 6-digit PIN.',
    ms: 'Masukkan nombor pekerja dan PIN 6 digit anda.',
    zh: '请输入您的工号和 6 位 PIN 密码。',
    my: 'သင့်ဝန်ထမ်းနံပါတ်နှင့် ၆လုံးပါ PIN ကို ထည့်ပါ။',
  },
  'login.setupDesc': {
    en: 'Create a 6-digit PIN for this employee number. You\'ll use it every time.',
    ms: 'Buat PIN 6 digit untuk nombor pekerja ini. Anda akan gunakannya setiap kali.',
    zh: '为此工号创建一个 6 位 PIN 密码，以后每次登录都会用到。',
    my: 'ဤဝန်ထမ်းနံပါတ်အတွက် ၆လုံးပါ PIN တစ်ခု ဖန်တီးပါ။ အဆင်အမြဲ သုံးပါမည်။',
  },
  'login.newPin': { en: 'New PIN', ms: 'PIN Baru', zh: '新 PIN', my: 'PIN အသစ်' },
  'login.confirmPin': {
    en: 'Confirm PIN',
    ms: 'Sahkan PIN',
    zh: '确认 PIN',
    my: 'PIN အတည်ပြုပါ',
  },
  'login.forgotPin': {
    en: 'Forgot PIN?',
    ms: 'Lupa PIN?',
    zh: '忘记 PIN？',
    my: 'PIN မေ့နေပါသလား?',
  },
  'login.resetTitle': {
    en: 'Reset PIN',
    ms: 'Set Semula PIN',
    zh: '重置 PIN',
    my: 'PIN ပြန်သတ်မှတ်',
  },
  'login.phoneLast4': {
    en: 'Last 4 digits of your phone',
    ms: '4 digit terakhir nombor telefon',
    zh: '手机号后 4 位',
    my: 'ဖုန်းနံပါတ် နောက်ဆုံး ၄လုံး',
  },
  'login.phoneLast4Required': {
    en: 'Enter the last 4 digits of your phone number',
    ms: 'Masukkan 4 digit terakhir nombor telefon anda',
    zh: '请输入手机号后 4 位',
    my: 'ဖုန်းနံပါတ် နောက်ဆုံး ၄လုံး ထည့်ပါ',
  },
  'login.resetSubmit': {
    en: 'Set new PIN',
    ms: 'Tetapkan PIN Baru',
    zh: '设置新 PIN',
    my: 'PIN အသစ်ထည့်ပါ',
  },
  'login.pinChanged': {
    en: 'Your PIN is changed. Sign in with the new PIN.',
    ms: 'PIN anda telah ditukar. Log masuk dengan PIN baru.',
    zh: 'PIN 已更改，请用新 PIN 登录。',
    my: 'သင့် PIN ပြောင်းပြီးပါပြီ။ PIN အသစ်ဖြင့် ဝင်ပါ။',
  },
  'login.resetNeeded': {
    en: 'Your old PIN must be replaced. Choose a new 6-digit PIN below, then sign in with it.',
    ms: 'PIN lama anda perlu diganti. Pilih PIN 6 digit baru di bawah, kemudian log masuk dengannya.',
    zh: '旧 PIN 需要更换。请在下面设置一个新的 6 位 PIN，然后用它登录。',
    my: 'သင့် PIN အဟောင်းကို လဲရပါမည်။ အောက်တွင် ၆လုံးပါ PIN အသစ် ရွေးပြီး ထို PIN ဖြင့် ဝင်ပါ။',
  },
  'login.noPinHint': {
    en: 'No PIN yet? Type your employee number and any 6 digits to create one, or ask your supervisor.',
    ms: 'Belum ada PIN? Taip nombor pekerja dan mana-mana 6 digit untuk membuatnya, atau tanya penyelia anda.',
    zh: '还没有 PIN？输入工号和任意 6 个数字即可创建，或向主管索取。',
    my: 'PIN မရှိသေးဘူးလား? ဝန်ထမ်းနံပါတ်နှင့် ဂဏန်း ၆လုံး တစ်ခုခု ရိုက်ထည့်ပြီး ဖန်တီးပါ၊ သို့မဟုတ် သင့်ကြီးကြပ်သူကို မေးပါ။',
  },
  'login.phoneMismatch': {
    en: 'These 4 digits do not match your phone number on file. Ask your supervisor to set a new PIN for you.',
    ms: '4 digit ini tidak sama dengan nombor telefon dalam rekod. Minta penyelia anda tetapkan PIN baru.',
    zh: '这 4 位数字与记录中的手机号不符。请让主管为您设置新 PIN。',
    my: 'ဤ ၄လုံးသည် မှတ်တမ်းရှိ ဖုန်းနံပါတ်နှင့် မကိုက်ညီပါ။ သင့်ကြီးကြပ်သူကို PIN အသစ် သတ်မှတ်ပေးရန် ပြောပါ။',
  },
  'login.tooMany': {
    en: 'Too many tries. Wait 15 minutes, or ask your supervisor to set a new PIN for you.',
    ms: 'Terlalu banyak percubaan. Tunggu 15 minit, atau minta penyelia anda tetapkan PIN baru.',
    zh: '尝试次数过多。请等 15 分钟，或请主管为您设置新 PIN。',
    my: 'ကြိုးစားမှု များလွန်းပါသည်။ ၁၅ မိနစ် စောင့်ပါ၊ သို့မဟုတ် သင့်ကြီးကြပ်သူကို PIN အသစ် သတ်မှတ်ပေးရန် ပြောပါ။',
  },
  'login.pinMismatch': {
    en: 'PINs do not match',
    ms: 'PIN tidak sepadan',
    zh: '两次输入的 PIN 不一致',
    my: 'PIN နှစ်ခုမတူညီပါ',
  },

  // ---- Home ----
  'home.hello': { en: 'Hello', ms: 'Hai', zh: '你好', my: 'မင်္ဂလာပါ' },
  'home.clockIn': {
    en: 'Clock in',
    ms: 'Daftar masuk',
    zh: '上班打卡',
    my: 'အလုပ်ဝင်',
  },
  'home.clockOut': {
    en: 'Clock out',
    ms: 'Daftar keluar',
    zh: '下班打卡',
    my: 'အလုပ်ထွက်',
  },
  'home.clockedInAt': {
    en: 'Clocked in at',
    ms: 'Daftar masuk pada',
    zh: '打卡时间',
    my: 'အလုပ်ဝင်ချိန်',
  },
  'home.clockedOutAt': {
    en: 'Clocked out at',
    ms: 'Daftar keluar pada',
    zh: '下班时间',
    my: 'အလုပ်ထွက်ချိန်',
  },
  'home.workedHours': {
    en: 'Hours worked today',
    ms: 'Jam bekerja hari ini',
    zh: '今日工时',
    my: 'ယနေ့ အလုပ်နာရီ',
  },
  'home.photoRequired': {
    en: 'Please take a photo to punch',
    ms: 'Sila ambil foto untuk daftar',
    zh: '请拍照后才能打卡',
    my: 'ဓာတ်ပုံ ဦးစွာရိုက်ပါ',
  },
  'home.punchFailed': {
    en: 'Punch NOT recorded — network problem. Please tap again.',
    ms: 'Daftar TIDAK direkodkan — masalah rangkaian. Sila tekan sekali lagi.',
    zh: '打卡没有成功——网络问题，请再打一次。',
    my: 'ပန်ချ် မမှတ်တမ်းတင်ရပါ — ကွန်ရက်ပြဿနာ။ ထပ်နှိပ်ပါ။',
  },
  'home.punchUnclear': {
    en: 'No answer. Check above whether your punch is there before you tap again.',
    ms: 'Tiada jawapan. Semak di atas sama ada daftar anda sudah ada sebelum tekan sekali lagi.',
    zh: '没有收到回复。请先看上面有没有打卡记录，没有再打。',
    my: 'အဖြေ မရပါ။ ထပ်မနှိပ်မီ သင့်ပန်ချ် ရှိမရှိ အပေါ်တွင် စစ်ပါ။',
  },
  'home.lateBy': {
    en: 'Late',
    ms: 'Lewat',
    zh: '迟到',
    my: 'နောက်ကျ',
  },
  'home.cameraBlockedHint': {
    en: "Camera didn't open? Allow Camera for your browser in the phone's Settings (Apps → browser → Permissions → Camera), then tap the button again.",
    ms: 'Kamera tidak terbuka? Benarkan Kamera untuk pelayar dalam Tetapan telefon (Apl → pelayar → Kebenaran → Kamera), kemudian tekan butang sekali lagi.',
    zh: '相机没有打开？请到手机 设置 → 应用 → 浏览器 → 权限 → 相机 选择允许，然后再点一次按钮。',
    my: 'ကင်မရာ မပွင့်ပါသလား? ဖုန်း Settings → Apps → browser → Permissions → Camera တွင် ခွင့်ပြုပြီး ခလုတ်ကို ထပ်နှိပ်ပါ။',
  },
  'home.openingCamera': {
    en: 'Opening camera…',
    ms: 'Membuka kamera…',
    zh: '正在打开相机…',
    my: 'ကင်မရာ ဖွင့်နေသည်…',
  },
  'home.piecesDone': {
    en: 'Pieces done today',
    ms: 'Siap hari ini',
    zh: '今日完成',
    my: 'ယနေ့ပြီးသမျှ',
  },
  'home.estimatedEarnings': {
    en: 'Estimated earnings today',
    ms: 'Anggaran pendapatan hari ini',
    zh: '今日估算收入',
    my: 'ယနေ့ ခန့်မှန်းဝင်ငွေ',
  },
  'home.pending': { en: 'Pending', ms: 'Belum', zh: '待做', my: 'စောင့်ဆိုင်းနေ' },
  'home.inProgress': {
    en: 'In Progress',
    ms: 'Sedang Dibuat',
    zh: '进行中',
    my: 'လုပ်နေဆဲ',
  },
  'home.scanBig': {
    en: 'SCAN JOB CARD',
    ms: 'IMBAS KAD KERJA',
    zh: '扫描工单',
    my: 'ဝန်ဆောင်မှုကတ် စကင်န်ရန်',
  },
  'home.reportIssue': {
    en: 'Report Problem',
    ms: 'Lapor Masalah',
    zh: '报告问题',
    my: 'ပြဿနာတင်ပြရန်',
  },
  'home.qualityCheck': {
    en: 'Quality Check',
    ms: 'Pemeriksaan Kualiti',
    zh: '质量检查',
    my: 'အရည်အသွေး စစ်ဆေးမှု',
  },
  'home.qualityCheckDue': {
    en: 'due today',
    ms: 'perlu hari ini',
    zh: '今天要做',
    my: 'ယနေ့ လုပ်ရန်',
  },

  // ---- Scan ----
  'scan.title': {
    en: 'Scan Job Card',
    ms: 'Imbas Kad Kerja',
    zh: '扫描工单',
    my: 'ဝန်ဆောင်မှုကတ် စကင်န်',
  },
  'scan.manual': {
    en: 'Manual entry',
    ms: 'Masuk manual',
    zh: '手动输入',
    my: 'လက်ဖြင့်ဖြည့်ရန်',
  },
  'scan.manualHint': {
    en: 'Scan not working? Type the number printed under the barcode.',
    ms: 'Tak boleh imbas? Taip nombor di bawah kod bar.',
    zh: '扫不到?直接输入条形码下面那串号码。',
    my: 'စကင်ဖတ်၍မရပါက ဘားကုဒ်အောက်ရှိ နံပါတ်ကို ရိုက်ထည့်ပါ။',
  },
  'scan.manualPlaceholder': {
    en: 'Number under the barcode · PO · Job card',
    ms: 'Nombor bawah kod bar · PO · Kad kerja',
    zh: '条形码下的号码 · PO · 工卡',
    my: 'ဘားကုဒ်အောက်နံပါတ် · PO · Job card',
  },
  'scan.scanNext': {
    en: 'Scan next',
    ms: 'Imbas seterusnya',
    zh: '扫下一个',
    my: 'နောက်တစ်ခု စကင်ဖတ်ရန်',
  },
  'scan.many': {
    en: 'Scan many',
    ms: 'Imbas banyak',
    zh: '连续扫多个',
    my: 'အများကြီး စကင်ဖတ်ရန်',
  },
  'scan.oneByOne': {
    en: 'One at a time',
    ms: 'Satu demi satu',
    zh: '一次扫一个',
    my: 'တစ်ခုချင်း',
  },
  'scan.typeNumber': {
    en: 'Type the sticker number',
    ms: 'Taip nombor pelekat',
    zh: '输入贴纸号码',
    my: 'စတစ်ကာနံပါတ် ရိုက်ထည့်ရန်',
  },
  'scan.batchAlready': {
    en: 'Already in the list',
    ms: 'Sudah ada dalam senarai',
    zh: '已经在清单里',
    my: 'စာရင်းထဲတွင် ရှိပြီးသားဖြစ်သည်',
  },
  'scan.batchSingleOnly': {
    en: 'Scan this one by itself (One at a time)',
    ms: 'Imbas yang ini secara berasingan (Satu demi satu)',
    zh: '这一张请单独扫(一次扫一个)',
    my: 'ဤတစ်ခုကို သီးသန့် စကင်ဖတ်ပါ (တစ်ခုချင်း)',
  },
  'scan.batchSaving': {
    en: 'Saving…',
    ms: 'Menyimpan…',
    zh: '保存中…',
    my: 'သိမ်းနေသည်…',
  },
  'scan.batchResult': {
    en: 'Saved: {ok} · Not saved: {no}',
    ms: 'Disimpan: {ok} · Tidak disimpan: {no}',
    zh: '已保存:{ok} · 没保存:{no}',
    my: 'သိမ်းပြီး: {ok} · မသိမ်းရသေး: {no}',
  },
  'scan.batchNotSent': {
    en: 'Saved on this phone - sending when the line is back',
    ms: 'Disimpan dalam telefon ini - dihantar apabila talian pulih',
    zh: '已存在这部手机,网络恢复后发送',
    my: 'ဤဖုန်းတွင် သိမ်းထားသည် - လိုင်းပြန်ရလျှင် ပို့ပါမည်',
  },
  'scan.batchClear': {
    en: 'Clear list',
    ms: 'Kosongkan senarai',
    zh: '清空清单',
    my: 'စာရင်း ရှင်းရန်',
  },
  'scan.takePhoto': {
    en: 'Take photo',
    ms: 'Ambil gambar',
    zh: '拍照',
    my: 'ဓာတ်ပုံရိုက်ရန်',
  },
  'scan.uploadPhoto': {
    en: 'Upload photo',
    ms: 'Muat naik',
    zh: '上传照片',
    my: 'ဓာတ်ပုံတင်ရန်',
  },
  'scan.liveScan': {
    en: 'Scan QR / Barcode',
    ms: 'Imbas QR / Barkod',
    zh: '扫描二维码 / 条形码',
    my: 'QR / ဘားကုဒ် စကင်န်',
  },
  'scan.aimHint': {
    en: 'Point at the QR — it reads automatically, or tap the QR to scan it.',
    ms: 'Halakan ke QR — ia diimbas automatik, atau ketik QR untuk imbas.',
    zh: '对准二维码会自动识别；识别不到就点一下二维码来扫描。',
    my: 'QR ပေါ်ချိန်ပါ — အလိုအလျောက်ဖတ်သည်၊ မဖတ်ပါက QR ကို တို့၍ ဖတ်ပါ။',
  },
  'scan.aimHintBarcode': {
    en: 'Aim at the barcode you want, then tap it to scan. On a stacked list, tap the exact row.',
    ms: 'Halakan ke barkod yang anda mahu, kemudian ketik untuk imbas. Untuk senarai bertindih, ketik baris yang tepat.',
    zh: '对准你要的条形码，点一下扫描；若多条叠在一起，点你要的那一行。',
    my: 'လိုချင်သော ဘားကုဒ်ကို ချိန်ပြီး တို့၍ ဖတ်ပါ။ စာရင်းထပ်နေပါက မှန်ကန်သောလိုင်းကို တို့ပါ။',
  },
  'scan.tapHintBarcode': {
    en: 'Tap to scan',
    ms: 'Ketik untuk imbas',
    zh: '点一下扫描',
    my: 'တို့၍ ဖတ်ပါ',
  },
  'scan.tapHintBarcodeReady': {
    en: 'Detected — tap to scan',
    ms: 'Dikesan — ketik untuk imbas',
    zh: '已检测到 — 点一下扫描',
    my: 'တွေ့ရှိ — တို့၍ ဖတ်ပါ',
  },
  'scan.modeQr': {
    en: 'QR mode',
    ms: 'Mod QR',
    zh: '二维码模式',
    my: 'QR မုဒ်',
  },
  'scan.modeBarcode': {
    en: 'Barcode mode',
    ms: 'Mod Barkod',
    zh: '条形码模式',
    my: 'ဘားကုဒ် မုဒ်',
  },
  'scan.switchToBarcode': {
    en: 'Barcode',
    ms: 'Barkod',
    zh: '切换条形码',
    my: 'ဘားကုဒ်',
  },
  'scan.switchToQr': {
    en: 'QR',
    ms: 'QR',
    zh: '切换二维码',
    my: 'QR',
  },
  'scan.cancel': {
    en: 'Cancel',
    ms: 'Batal',
    zh: '取消',
    my: 'ပယ်ဖျက်',
  },
  'scan.cameraFail': {
    en: 'Cannot access camera. Use Upload photos instead, or reload over HTTPS.',
    ms: 'Kamera tidak boleh diakses. Guna Muat naik gambar, atau muat semula guna HTTPS.',
    zh: '无法开启摄像头，请改用上传照片，或改用 HTTPS 访问。',
    my: 'ကင်မရာဖွင့်၍မရပါ။ ဓာတ်ပုံတင်ရန်ကို အသုံးပြုပါ၊ သို့ HTTPS ဖြင့် ပြန်ဖွင့်ပါ။',
  },
  'scan.cameraDenied': {
    en: 'Camera permission is blocked. Tap the lock icon next to the web address, allow Camera, then try again — or use Take photo / Upload photo below.',
    ms: 'Kebenaran kamera disekat. Tekan ikon mangga di sebelah alamat web, benarkan Kamera, kemudian cuba lagi — atau guna Ambil gambar / Muat naik di bawah.',
    zh: '摄像头权限被拒绝。请点网址旁的锁头图标，允许“相机”，再试一次；或改用下方的 拍照 / 上传照片。',
    my: 'ကင်မရာခွင့်ပြုချက် ပိတ်ထားသည်။ ဝက်ဘ်လိပ်စာဘေးရှိ သော့ပုံကိုနှိပ်ပြီး Camera ကို ခွင့်ပြုပါ၊ ထို့နောက် ထပ်စမ်းပါ — သို့ အောက်ရှိ ဓာတ်ပုံရိုက်ရန်/တင်ရန် ကိုသုံးပါ။',
  },
  'scan.deptScanOk': {
    en: 'Now working in',
    ms: 'Sekarang bekerja di',
    zh: '现在开始计入部门',
    my: 'ယခု အလုပ်လုပ်နေသည့်ဌာန',
  },
  'scan.woHowMany': {
    en: 'How many are finished?',
    ms: 'Berapa yang sudah siap?',
    zh: '做好了几件？',
    my: 'ဘယ်နှစ်ခု ပြီးပြီလဲ။',
  },
  'scan.woMax': {
    en: 'At most {n} left on this line',
    ms: 'Paling banyak {n} lagi pada baris ini',
    zh: '这一行最多还剩 {n} 件',
    my: 'ဤစာကြောင်းတွင် အများဆုံး {n} ခု ကျန်သည်',
  },
  'scan.woDone': {
    en: '{n} completed',
    ms: '{n} siap',
    zh: '完成 {n} 件',
    my: '{n} ခု ပြီးပါပြီ',
  },
  'scan.woNotDone': {
    en: '{n} not completed',
    ms: '{n} belum siap',
    zh: '{n} 件没有完成',
    my: '{n} ခု မပြီးသေးပါ',
  },
  'scan.woAllDone': {
    en: 'This line is already finished',
    ms: 'Baris ini sudah siap',
    zh: '这一行已经全部完成',
    my: 'ဤစာကြောင်း ပြီးပြီးသားဖြစ်သည်',
  },
  'scan.woFillAll': {
    en: 'Fill all',
    ms: 'Isi semua',
    zh: '全部填上',
    my: 'အားလုံးဖြည့်ပါ',
  },
  'scan.woSecond': {
    en: 'Second person',
    ms: 'Orang kedua',
    zh: '第二个人',
    my: 'ဒုတိယလူ',
  },
  'scan.woAlone': {
    en: 'None, I did it alone',
    ms: 'Tiada, saya buat sendiri',
    zh: '没有，我一个人做',
    my: 'မရှိပါ၊ ကျွန်ုပ်တစ်ယောက်တည်း လုပ်ခဲ့သည်',
  },
  'scan.deptScanHint': {
    en: 'Your hours count here from now. Scan again when you switch line or department; punching out ends it.',
    ms: 'Jam kerja anda dikira di sini mulai sekarang. Imbas semula bila bertukar barisan atau jabatan; daftar keluar menamatkannya.',
    zh: '从现在起你的工时算在这里。换线或换部门时再扫一次；打卡下班自动结束。',
    my: 'ယခုမှစ၍ သင့်အလုပ်ချိန်ကို ဤနေရာသို့ တွက်သည်။ လိုင်း သို့ ဌာနပြောင်းလျှင် ထပ်စကင်န်ပါ၊ အလုပ်ထွက်ကတ်နှိပ်လျှင် ပြီးဆုံးသည်။',
  },
  'dept.todayTitle': {
    en: "Today's departments",
    ms: 'Jabatan hari ini',
    zh: '今日部门',
    my: 'ယနေ့ ဌာနများ',
  },
  'dept.youAreIn': {
    en: 'You are in',
    ms: 'Anda di',
    zh: '你现在在',
    my: 'သင်ရှိနေသည့်ဌာန',
  },
  'dept.since': {
    en: 'since',
    ms: 'sejak',
    zh: '开始于',
    my: 'စတင်ချိန်',
  },
  'dept.scanned': {
    en: 'scanned',
    ms: 'diimbas',
    zh: '已扫码',
    my: 'စကင်န်ပြီး',
  },
  'dept.homeDefault': {
    en: 'your home department',
    ms: 'jabatan asal anda',
    zh: '你的原部门',
    my: 'သင့်မူလဌာန',
  },
  'dept.soFar': {
    en: 'Today so far',
    ms: 'Setakat ini hari ini',
    zh: '今日至今',
    my: 'ယနေ့ ယခုထိ',
  },
  'dept.liveNote': {
    en: 'Your hours are saved by department when you punch out.',
    ms: 'Jam anda disimpan mengikut jabatan bila anda daftar keluar.',
    zh: '打卡下班时，工时会按部门保存。',
    my: 'အလုပ်ထွက်ကတ်နှိပ်သောအခါ သင့်နာရီများကို ဌာနအလိုက် သိမ်းမည်။',
  },
  // Department completed today — Scan screen (owner 2026-11-12).
  'deptDone.title': {
    en: 'Department completed today',
    ms: 'Siap jabatan hari ini',
    zh: '部门今日完成',
    my: 'ယနေ့ ဌာန ပြီးစီးမှု',
  },
  'deptDone.lastWorkDay': {
    en: 'Last working day',
    ms: 'Hari bekerja terakhir',
    zh: '上一个工作日',
    my: 'နောက်ဆုံး အလုပ်ရက်',
  },
  'deptDone.history': {
    en: 'History',
    ms: 'Sejarah',
    zh: '历史',
    my: 'မှတ်တမ်း',
  },
  'deptDone.historyTitle': {
    en: 'Department history',
    ms: 'Sejarah jabatan',
    zh: '部门历史记录',
    my: 'ဌာန မှတ်တမ်း',
  },
  'deptDone.bedframe': {
    en: 'Bedframe',
    ms: 'Katil',
    zh: '床架',
    my: 'ကုတင်ဘောင်',
  },
  'deptDone.sofa': {
    en: 'Sofa',
    ms: 'Sofa',
    zh: '沙发',
    my: 'ဆိုဖာ',
  },
  'deptDone.bedShort': {
    en: 'Bed',
    ms: 'Katil',
    zh: '床',
    my: 'ကုတင်',
  },
  'deptDone.sofaShort': {
    en: 'Sofa',
    ms: 'Sofa',
    zh: '沙发',
    my: 'ဆိုဖာ',
  },
  'deptDone.now': {
    en: 'NOW',
    ms: 'KINI',
    zh: '现在',
    my: 'ယခု',
  },
  'deptDone.bedMonth': {
    en: 'Bedframe · month',
    ms: 'Katil · bulan',
    zh: '床架 · 本月',
    my: 'ကုတင်ဘောင် · လ',
  },
  'deptDone.sofaMonth': {
    en: 'Sofa · month',
    ms: 'Sofa · bulan',
    zh: '沙发 · 本月',
    my: 'ဆိုဖာ · လ',
  },
  'deptDone.usual': {
    en: '12-day average',
    ms: 'purata 12 hari',
    zh: '12天平均',
    my: '၁၂ ရက် ပျမ်းမျှ',
  },
  'deptDone.day': {
    en: 'Day',
    ms: 'Hari',
    zh: '日期',
    my: 'ရက်',
  },
  'deptDone.today': {
    en: 'today',
    ms: 'hari ini',
    zh: '今天',
    my: 'ယနေ့',
  },
  'deptDone.prevMonth': {
    en: 'Previous month',
    ms: 'Bulan sebelum',
    zh: '上个月',
    my: 'ယခင်လ',
  },
  'deptDone.nextMonth': {
    en: 'Next month',
    ms: 'Bulan seterusnya',
    zh: '下个月',
    my: 'နောက်လ',
  },
  'deptDone.nothing': {
    en: 'Nothing completed in this month.',
    ms: 'Tiada yang siap bulan ini.',
    zh: '这个月没有完成记录。',
    my: 'ဤလတွင် ပြီးစီးမှု မရှိပါ။',
  },
  'deptDone.note': {
    en: 'The department’s count, not yours alone. “/ 26” = its average over the last 12 working days.',
    ms: 'Kiraan jabatan, bukan anda seorang. “/ 26” = purata 12 hari bekerja terakhir.',
    zh: '这是部门的数量，不是你个人的。“/ 26” = 最近12个工作天的平均。',
    my: 'ဤသည်မှာ ဌာန၏ အရေအတွက်ဖြစ်ပြီး သင်တစ်ဦးတည်း၏ မဟုတ်ပါ။ “/ 26” = နောက်ဆုံး အလုပ်ရက် ၁၂ ရက် ပျမ်းမျှ။',
  },
  'dept.savedTitle': {
    en: 'Hours by department (saved)',
    ms: 'Jam mengikut jabatan (disimpan)',
    zh: '各部门工时（已保存）',
    my: 'ဌာနအလိုက် နာရီ (သိမ်းပြီး)',
  },
  'dept.scanHint': {
    en: 'Scan the department QR when you start work there.',
    ms: 'Imbas kod QR jabatan bila anda mula bekerja di sana.',
    zh: '到新部门开工时，请扫该部门的二维码。',
    my: 'ဌာနတစ်ခုတွင် အလုပ်စလုပ်သောအခါ ထိုဌာန၏ QR ကို စကင်န်ပါ။',
  },
  'scan.deptNeedPunchIn': {
    en: 'Please punch in first, then scan the department code.',
    ms: 'Sila daftar masuk dahulu, kemudian imbas kod jabatan.',
    zh: '请先打卡上班，再扫部门码。',
    my: 'ကျေးဇူးပြု၍ အရင် punch in လုပ်ပြီးမှ ဌာနကုဒ်ကို စကင်န်ပါ။',
  },
  'scan.notIssuedToYou': {
    en: 'This item was not issued to you. Ask the office to issue it first.',
    ms: 'Item ini tidak dikeluarkan kepada anda. Minta pejabat mengeluarkannya dahulu.',
    zh: '这件物品没有发给你。请先让办公室发出。',
    my: 'This item was not issued to you. Ask the office to issue it first.',
  },
  'scan.issuedToOther': {
    en: 'This item is issued to another worker.',
    ms: 'Item ini dikeluarkan kepada pekerja lain.',
    zh: '这件物品已发给其他工人。',
    my: 'This item is issued to another worker.',
  },
  'scan.stepFromStock': {
    en: 'This step was filled from stock. There is nothing to scan here. Go on with the next step.',
    ms: 'Langkah ini telah dipenuhi daripada stok. Tiada apa-apa untuk diimbas di sini. Teruskan ke langkah seterusnya.',
    zh: '这个工序已经用库存补上了。这里不需要扫描。请继续下一个工序。',
    my: 'ဤအဆင့်ကို စတော့ခ်ဖြင့် ဖြည့်ပြီးသားဖြစ်ပါသည်။ ဤနေရာတွင် စကင်ဖတ်ရန် မလိုပါ။ နောက်အဆင့်ကို ဆက်လုပ်ပါ။',
  },
  'scan.nothingToScan': {
    en: 'Nothing to scan here',
    ms: 'Tiada apa-apa untuk diimbas di sini',
    zh: '这里不需要扫描',
    my: 'ဤနေရာတွင် စကင်ဖတ်ရန် မလိုပါ',
  },
  'scan.sentForApproval': {
    en: 'Sent to the office',
    ms: 'Dihantar ke pejabat',
    zh: '已提交给办公室',
    my: 'Sent to the office',
  },
  'scan.waitingApproval': {
    en: 'Bring the item back. It is completed once the office receives and approves it.',
    ms: 'Bawa balik item ini. Ia siap selepas pejabat menerima dan meluluskannya.',
    zh: '请把物品带回。办公室收到并批准后才算完成。',
    my: 'Bring the item back. It is completed once the office receives and approves it.',
  },
  'scan.batchProgress': {
    en: 'Photo {i} of {n}',
    ms: 'Gambar {i} dari {n}',
    zh: '第 {i} / {n} 张',
    my: 'ဓာတ်ပုံ {i} / {n}',
  },
  'scan.batchDone': {
    en: 'All {n} photos scanned',
    ms: 'Semua {n} gambar diimbas',
    zh: '全部 {n} 张已扫描',
    my: 'ဓာတ်ပုံ {n} ပြီးစီးပါပြီ',
  },
  'scan.decoding': {
    en: 'Reading QR…',
    ms: 'Mengimbas QR…',
    zh: '正在识别二维码…',
    my: 'QR ကုဒ် ဖတ်နေသည်…',
  },
  'scan.decodeFail': {
    en: 'No QR code found in the image. Try again or use manual entry.',
    ms: 'Tiada kod QR dijumpai dalam gambar. Cuba lagi atau guna input manual.',
    zh: '图片中未识别到二维码，请重试或手动输入。',
    my: 'ဓာတ်ပုံတွင် QR ကုဒ် မတွေ့ပါ။ ထပ်မံကြိုးစားပါ သို့မဟုတ် လက်ဖြင့်ဖြည့်ပါ။',
  },
  'scan.pickOneWip': {
    en: 'This PO has multiple pieces — pick one',
    ms: 'PO ini ada beberapa keping — pilih satu',
    zh: '该订单有多个部件，请选择',
    my: 'ဤ PO တွင် အပိုင်းများစွာရှိသည် — တစ်ခုရွေးပါ',
  },
  // Shown as a pill on the lookup card when the scanned sticker carries
  // p=N&t=M in the QR — e.g. "Piece 2 of 3". Gives the worker a clear
  // signal that qty=3 job cards need 3 separate scans.
  'scan.pieceOf': {
    en: 'Piece {i} of {n}',
    ms: 'Keping {i} dari {n}',
    zh: '第 {i} / {n} 件',
    my: 'အပိုင်း {i} / {n}',
  },
  // Shown when the current worker already occupies pic1 or pic2 on the
  // scanned job card — stops them from tapping Complete twice on the
  // same piece.
  'scan.alreadyDone': {
    en: 'You already scanned this — it is already done.',
    ms: 'Anda sudah imbas ini — ia sudah siap.',
    zh: '你已经扫过这件 —— 已经完成了。',
    my: 'သင် ဤအပိုင်းကို စကင်န်ပြီးဖြစ်သည်။',
  },
  // Shown when the job card is already fully signed off by two other
  // workers (both PIC slots filled) — the Complete button is disabled.
  'scan.bothSlotsFilled': {
    en: 'Limit reached — this piece is already complete (both PICs done).',
    ms: 'Had dicapai — keping ini sudah siap (kedua-dua PIC selesai).',
    zh: '已达上限 —— 这件已经完成(两个 PIC 都做了)。',
    my: 'ဤကတ်တွင် PIC နှစ်နေရာလုံး ပြည့်နေပြီ။',
  },
  // By-whom line on the ✓ / already-full card — names of the 1 or 2 people on
  // the PIC slots (Wei Siang 2026-06-15: a shared scan must say BY WHOM).
  'scan.completedBy': {
    en: 'By: {who}',
    ms: 'Oleh: {who}',
    zh: '完成人:{who}',
    my: 'ပြီးစီးသူ — {who}',
  },
  // Both places of the worker's section are taken by 2 OTHER people.
  'scan.sectionFull': {
    en: '{dept} already has 2 people.',
    ms: '{dept} sudah ada 2 orang.',
    zh: '{dept} 已经满了(2 人)。',
    my: '{dept} တွင် လူ ၂ ဦး ပြည့်နေပြီ။',
  },
  'scan.start': { en: 'Start', ms: 'Mula', zh: '开始', my: 'စတင်ရန်' },
  'scan.pause': { en: 'Pause', ms: 'Jeda', zh: '暂停', my: 'ခဏရပ်ရန်' },
  'scan.complete': { en: 'Complete', ms: 'Siap', zh: '完成', my: 'ပြီးပါပြီ' },
  // 2026-10-09 — strings that were hardcoded English on the worker pages.
  // The Burmese lines were drafted without a native reader's review.
  'scan.notFound': {
    en: 'Not found: {x}',
    ms: 'Tidak dijumpai: {x}',
    zh: '未找到：{x}',
    my: 'မတွေ့ပါ - {x}',
  },
  'scan.manualNeedsRack': {
    en: 'Manual item: {name}. Scan a rack QR first to stock it in.',
    ms: 'Item manual: {name}. Imbas QR rak dahulu untuk memasukkan stok.',
    zh: '手动项目：{name}。请先扫描货架二维码再入库。',
    my: 'လက်ဖြင့်ထည့်သောပစ္စည်း - {name}။ စတော့ထည့်ရန် စင် QR ကို အရင်စကင်ဖတ်ပါ။',
  },
  'scan.nothingScanned': {
    en: 'Nothing scanned yet.',
    ms: 'Belum ada yang diimbas.',
    zh: '尚未扫描任何物品。',
    my: 'ဘာမှ မစကင်ရသေးပါ။',
  },
  'scan.status': { en: 'Status', ms: 'Status', zh: '状态', my: 'အခြေအနေ' },
  'scan.rackNumber': { en: 'Rack number', ms: 'Nombor rak', zh: '货架编号', my: 'စင်နံပါတ်' },
  'scan.prodTime': { en: 'Production Time', ms: 'Masa Pengeluaran', zh: '生产时间', my: 'ထုတ်လုပ်ချိန်' },
  'scan.colProduct': { en: 'Product', ms: 'Produk', zh: '产品', my: 'ထုတ်ကုန်' },
  'scan.blockedTitle': {
    en: 'Not this step yet',
    ms: 'Belum sampai langkah ini',
    zh: '还没到这一步',
    my: 'ဤအဆင့် မရောက်သေးပါ',
  },
  'scan.blockedFinishFirst': {
    en: 'Finish first:',
    ms: 'Siapkan dahulu:',
    zh: '请先完成：',
    my: 'အရင်ပြီးအောင်လုပ်ပါ -',
  },
  'scan.unlockConfirm': {
    en: 'Tap again to unlock and complete. This will be recorded.',
    ms: 'Tekan sekali lagi untuk buka kunci dan siapkan. Ini akan direkodkan.',
    zh: '再按一次即解锁并完成，此操作会被记录。',
    my: 'သော့ဖွင့်ပြီး ပြီးစီးရန် ထပ်နှိပ်ပါ။ ဤအရာကို မှတ်တမ်းတင်ပါမည်။',
  },
  'scan.unlockAndComplete': {
    en: 'Unlock and complete',
    ms: 'Buka kunci dan siapkan',
    zh: '解锁并完成',
    my: 'သော့ဖွင့်ပြီး ပြီးစီးပါ',
  },
  'scan.blockedAskSupervisor': {
    en: 'Ask a supervisor or the office if the earlier step is already done.',
    ms: 'Minta penyelia atau pejabat jika langkah sebelumnya sudah siap.',
    zh: '如果上一步其实已经做好，请找主管或办公室处理。',
    my: 'အရင်အဆင့် ပြီးပြီဆိုလျှင် ကြီးကြပ်ရေးမှူး သို့မဟုတ် ရုံးကို ပြောပါ။',
  },
  'scan.unlockWhy': { en: 'Why?', ms: 'Kenapa?', zh: '原因？', my: 'ဘာကြောင့်လဲ။' },
  'scan.unlockReasonNotRecorded': {
    en: 'Earlier step was finished but not recorded',
    ms: 'Langkah sebelumnya sudah siap tetapi tidak direkodkan',
    zh: '上一步已做好，但没有扫码记录',
    my: 'အရင်အဆင့် ပြီးပြီ၊ သို့သော် မှတ်တမ်းမတင်ရသေးပါ',
  },
  'scan.unlockReasonNotApplicable': {
    en: 'Earlier step does not apply to this order',
    ms: 'Langkah sebelumnya tidak berkaitan dengan pesanan ini',
    zh: '这张单不需要上一步',
    my: 'ဤအော်ဒါအတွက် အရင်အဆင့် မလိုအပ်ပါ',
  },
  'scan.unlockReasonUrgent': {
    en: 'Urgent — will record the earlier step later',
    ms: 'Segera — langkah sebelumnya akan direkodkan kemudian',
    zh: '赶货，之后补扫上一步',
    my: 'အရေးပေါ် — အရင်အဆင့်ကို နောက်မှ မှတ်တမ်းတင်မည်',
  },
  'scan.unlockReasonOther': { en: 'Other', ms: 'Lain-lain', zh: '其他', my: 'အခြား' },
  'scan.unlockSayWhat': {
    en: 'Say what happened',
    ms: 'Nyatakan apa yang berlaku',
    zh: '请写明原因',
    my: 'ဘာဖြစ်ခဲ့သလဲ ရေးပါ',
  },
  'scan.wrongDeptTitle': {
    en: 'Wrong department',
    ms: 'Jabatan salah',
    zh: '部门不对',
    my: 'ဌာန မှားနေသည်',
  },
  'scan.wrongDeptBody': {
    en: 'You are in {current}. This sticker is for {sticker}.',
    ms: 'Anda berada di {current}. Pelekat ini untuk {sticker}.',
    zh: '您当前在 {current}。此标签属于 {sticker}。',
    my: 'သင်သည် {current} တွင် ရှိနေသည်။ ဤစတစ်ကာသည် {sticker} အတွက်ဖြစ်သည်။',
  },
  'scan.wrongDeptHowTo': {
    en: 'Scan the {sticker} department QR first to switch, then scan this sticker again.',
    ms: 'Imbas QR jabatan {sticker} dahulu untuk bertukar, kemudian imbas pelekat ini sekali lagi.',
    zh: '请先扫描 {sticker} 部门的二维码进行切换，然后再扫描此标签。',
    my: 'ပြောင်းရန် {sticker} ဌာန QR ကို အရင်စကင်ဖတ်ပြီးမှ ဤစတစ်ကာကို ထပ်စကင်ဖတ်ပါ။',
  },
  'issue.tapToCapture': {
    en: 'Tap to capture',
    ms: 'Ketik untuk tangkap gambar',
    zh: '点击拍照',
    my: 'ဓာတ်ပုံရိုက်ရန် နှိပ်ပါ',
  },
  'leave.type.ANNUAL': { en: 'Annual', ms: 'Tahunan', zh: '年假', my: 'နှစ်ပတ်လည်ခွင့်' },
  'leave.type.MEDICAL': { en: 'Medical', ms: 'Perubatan', zh: '病假', my: 'ဆေးခွင့်' },
  'leave.type.UNPAID': { en: 'Unpaid', ms: 'Tanpa gaji', zh: '无薪假', my: 'လစာမဲ့ခွင့်' },
  'leave.type.EMERGENCY': { en: 'Emergency', ms: 'Kecemasan', zh: '紧急事假', my: 'အရေးပေါ်ခွင့်' },
  'me.standardTimes': { en: 'Standard Times', ms: 'Masa Standard', zh: '标准工时', my: 'စံချိန်များ' },
  'me.stdSearch': {
    en: 'Search product / WIP…',
    ms: 'Cari produk / WIP…',
    zh: '搜索产品 / WIP…',
    my: 'ထုတ်ကုန် / WIP ရှာရန်…',
  },
  'me.stdNone': {
    en: 'No standard times found for your department.',
    ms: 'Tiada masa standard dijumpai untuk jabatan anda.',
    zh: '未找到您部门的标准工时。',
    my: 'သင့်ဌာနအတွက် စံချိန် မတွေ့ပါ။',
  },
  'me.stdNoMatch': { en: 'No match.', ms: 'Tiada padanan.', zh: '没有匹配项。', my: 'ကိုက်ညီမှု မရှိပါ။' },
  'pay.allowPopups': {
    en: 'Please allow pop-ups to save your payslip.',
    ms: 'Sila benarkan pop-up untuk menyimpan slip gaji anda.',
    zh: '请允许弹出窗口以保存您的工资单。',
    my: 'လစာစလစ် သိမ်းရန် pop-up များကို ခွင့်ပြုပါ။',
  },
  'common.serverUnreachable': {
    en: 'Could not reach the server.',
    ms: 'Tidak dapat menghubungi pelayan.',
    zh: '无法连接服务器。',
    my: 'ဆာဗာသို့ ချိတ်ဆက်၍ မရပါ။',
  },
  'media.imageFailed': {
    en: 'This image could not be displayed.',
    ms: 'Imej ini tidak dapat dipaparkan.',
    zh: '无法显示此图片。',
    my: 'ဤပုံကို ပြသ၍ မရပါ။',
  },
  'media.openOriginal': { en: 'Open original', ms: 'Buka asal', zh: '打开原图', my: 'မူရင်းဖွင့်ရန်' },
  'media.imageUnavailable': {
    en: 'Image unavailable',
    ms: 'Imej tidak tersedia',
    zh: '图片不可用',
    my: 'ပုံ မရရှိနိုင်ပါ',
  },
  'media.video': { en: 'Video', ms: 'Video', zh: '视频', my: 'ဗီဒီယို' },
  'common.save': { en: 'Save', ms: 'Simpan', zh: '保存', my: 'သိမ်းမည်' },
  'common.open': { en: 'Open', ms: 'Buka', zh: '打开', my: 'ဖွင့်ရန်' },
  'common.exit': { en: 'Exit', ms: 'Keluar', zh: '退出', my: 'ထွက်ရန်' },
  'issue.photo': { en: 'Photo', ms: 'Gambar', zh: '照片', my: 'ဓာတ်ပုံ' },
  'me.stdDescPick': {
    en: 'Standard minutes per WIP. Pick a department to view.',
    ms: 'Minit standard bagi setiap WIP. Pilih jabatan untuk dilihat.',
    zh: '每个 WIP 的标准分钟数。请选择部门查看。',
    my: 'WIP တစ်ခုစီအတွက် စံမိနစ်များ။ ကြည့်ရန် ဌာနတစ်ခု ရွေးပါ။',
  },
  'me.stdDescOwn': {
    en: 'Standard minutes per WIP for your department.',
    ms: 'Minit standard bagi setiap WIP untuk jabatan anda.',
    zh: '您部门每个 WIP 的标准分钟数。',
    my: 'သင့်ဌာနအတွက် WIP တစ်ခုစီ၏ စံမိနစ်များ။',
  },
  'pay.opening': { en: 'Opening…', ms: 'Membuka…', zh: '正在打开…', my: 'ဖွင့်နေသည်…' },
  'pay.savePdf': {
    en: 'Save payslip as PDF',
    ms: 'Simpan slip gaji sebagai PDF',
    zh: '将工资单保存为 PDF',
    my: 'လစာစလစ်ကို PDF အဖြစ် သိမ်းရန်',
  },

  // ---- Issue ----
  'issue.title': {
    en: 'Report a Problem',
    ms: 'Lapor Masalah',
    zh: '报告问题',
    my: 'ပြဿနာ တင်ပြ',
  },
  'issue.category': {
    en: 'What is the problem?',
    ms: 'Apakah masalahnya?',
    zh: '发生什么问题？',
    my: 'ဘာပြဿနာလဲ?',
  },
  'issue.cat.material': {
    en: 'Material shortage',
    ms: 'Kekurangan bahan',
    zh: '材料短缺',
    my: 'ပစ္စည်း မလုံလောက်',
  },
  'issue.cat.machine': {
    en: 'Machine problem',
    ms: 'Masalah mesin',
    zh: '机器故障',
    my: 'စက်ပြင်ရန်ရှိ',
  },
  'issue.cat.quality': {
    en: 'Quality defect',
    ms: 'Kecacatan kualiti',
    zh: '质量问题',
    my: 'အရည်အသွေး ချို့ယွင်း',
  },
  'issue.cat.injury': {
    en: 'Injury / Safety',
    ms: 'Kecederaan / Keselamatan',
    zh: '受伤/安全',
    my: 'ထိခိုက်ဒဏ်ရာ / ဘေးကင်း',
  },
  'issue.cat.other': { en: 'Other', ms: 'Lain-lain', zh: '其他', my: 'အခြား' },
  'issue.description': {
    en: 'Describe the problem',
    ms: 'Terangkan masalah',
    zh: '描述问题',
    my: 'ပြဿနာကို ဖော်ပြပါ',
  },
  'issue.submit': { en: 'Send', ms: 'Hantar', zh: '发送', my: 'ပို့ပါ' },

  // ---- QC (IPQC on the phone) ----
  'qc.title': {
    en: 'Quality Check',
    ms: 'Pemeriksaan Kualiti',
    zh: '质量检查',
    my: 'အရည်အသွေး စစ်ဆေးမှု',
  },
  'qc.todayFor': {
    en: "Today's checks for",
    ms: 'Pemeriksaan hari ini untuk',
    zh: '今天的检查：',
    my: 'ယနေ့ စစ်ဆေးမှု —',
  },
  'qc.none': {
    en: 'No quality check due for your department today.',
    ms: 'Tiada pemeriksaan kualiti untuk jabatan anda hari ini.',
    zh: '今天你的部门没有需要做的质量检查。',
    my: 'ယနေ့ သင့်ဌာနအတွက် စစ်ဆေးမှု မရှိပါ။',
  },
  'qc.subject': {
    en: 'Which job card did you check?',
    ms: 'Kad kerja yang mana anda periksa?',
    zh: '你检查的是哪一张工卡？',
    my: 'ဘယ် job card ကို စစ်ခဲ့သလဲ?',
  },
  'qc.subjectNone': {
    en: 'No live job card in your department to check.',
    ms: 'Tiada kad kerja aktif di jabatan anda.',
    zh: '你的部门现在没有可检查的工卡。',
    my: 'သင့်ဌာနတွင် စစ်ရန် job card မရှိပါ။',
  },
  'qc.pass': { en: 'PASS', ms: 'LULUS', zh: '合格', my: 'အောင်' },
  'qc.fail': { en: 'FAIL', ms: 'GAGAL', zh: '不合格', my: 'ကျ' },
  'qc.na': { en: 'N/A', ms: 'T/B', zh: '不适用', my: 'မသက်ဆိုင်' },
  'qc.failReason': {
    en: 'What went wrong? (required)',
    ms: 'Apa yang tidak kena? (wajib)',
    zh: '哪里不合格？（必填）',
    my: 'ဘာမှားသလဲ? (ဖြည့်ရန်လို)',
  },
  'qc.failReasonMissing': {
    en: 'Every FAIL needs one line saying what was wrong.',
    ms: 'Setiap GAGAL perlu satu baris sebab.',
    zh: '每个不合格都要写一行原因。',
    my: 'ကျတိုင်း အကြောင်းပြချက် တစ်ကြောင်း ရေးရပါမည်။',
  },
  'qc.answerAll': {
    en: 'Answer every required item.',
    ms: 'Jawab setiap item wajib.',
    zh: '每个必填项都要作答。',
    my: 'လိုအပ်သော အချက်တိုင်း ဖြေပါ။',
  },
  'qc.submit': { en: 'Submit check', ms: 'Hantar', zh: '提交检查', my: 'တင်သွင်းရန်' },
  'qc.sent': {
    en: 'Check submitted. Thank you.',
    ms: 'Pemeriksaan dihantar. Terima kasih.',
    zh: '检查已提交，谢谢。',
    my: 'တင်သွင်းပြီးပါပြီ။ ကျေးဇူးတင်ပါသည်။',
  },
  'qc.required': { en: 'required', ms: 'wajib', zh: '必填', my: 'လိုအပ်' },
  // Photo. Required on FAIL, optional on PASS — the backend enforces the same
  // rule, so these strings describe it rather than create it.
  'qc.photoTake': { en: 'Take photo', ms: 'Ambil gambar', zh: '拍照', my: 'ဓာတ်ပုံရိုက်' },
  'qc.photoRetake': { en: 'Retake', ms: 'Ambil semula', zh: '重拍', my: 'ပြန်ရိုက်' },
  'qc.photoRemove': { en: 'Remove photo', ms: 'Buang gambar', zh: '删除照片', my: 'ဓာတ်ပုံဖျက်' },
  'qc.photoRequired': {
    en: 'Photo required',
    ms: 'Gambar wajib',
    zh: '必须拍照',
    my: 'ဓာတ်ပုံ လိုအပ်သည်',
  },
  'qc.photoOptional': {
    en: 'Photo (optional)',
    ms: 'Gambar (pilihan)',
    zh: '照片（选填）',
    my: 'ဓာတ်ပုံ (ရွေးချယ်)',
  },
  'qc.photoMissing': {
    en: 'Every FAIL needs a photo of what failed.',
    ms: 'Setiap GAGAL perlu gambar kerosakan itu.',
    zh: '每个不合格都要拍一张照片。',
    my: 'ကျတိုင်း ချို့ယွင်းချက်ဓာတ်ပုံ တစ်ပုံ လိုအပ်သည်။',
  },
  'qc.photoFailed': {
    en: 'Could not read that photo. Try again.',
    ms: 'Gambar tidak dapat dibaca. Cuba lagi.',
    zh: '照片读取失败，请重试。',
    my: 'ဓာတ်ပုံ မဖတ်နိုင်ပါ။ ထပ်ကြိုးစားပါ။',
  },

  'issue.sent': {
    en: 'Problem reported',
    ms: 'Masalah dilaporkan',
    zh: '问题已报告',
    my: 'ပြဿနာ တင်ပြပြီးပါပြီ',
  },

  // ---- Pay ----
  'pay.title': {
    en: 'My Pay',
    ms: 'Gaji Saya',
    zh: '我的薪水',
    my: 'ကျွန်ုပ်၏လစာ',
  },
  'pay.thisMonth': {
    en: 'This month (estimated)',
    ms: 'Bulan ini (anggaran)',
    zh: '本月（估算）',
    my: 'ယခုလ (ခန့်မှန်း)',
  },
  'pay.basicEarned': { en: 'Basic', ms: 'Asas', zh: '底薪', my: 'အခြေခံလစာ' },
  'pay.ot': { en: 'Overtime', ms: 'Kerja Lebih Masa', zh: '加班', my: 'OT အချိန်' },
  'pay.pieceBonus': {
    en: 'Piece bonus',
    ms: 'Bonus Kepingan',
    zh: '计件奖金',
    my: 'တစ်ပိုင်းလျှင် ဘောနပ်စ်',
  },
  'pay.gross': { en: 'Gross', ms: 'Kasar', zh: '总额', my: 'စုစုပေါင်း' },
  'pay.history': {
    en: 'Past payslips',
    ms: 'Slip gaji lama',
    zh: '历史工资单',
    my: 'ပြီးခဲ့သော လစာစာရွက်များ',
  },
  'pay.viewPayslip': {
    en: 'View payslip',
    ms: 'Lihat slip',
    zh: '查看工资单',
    my: 'လစာစာရွက် ကြည့်ရှုရန်',
  },
  'pay.estimate': { en: 'Estimate', ms: 'Anggaran', zh: '估算', my: 'ခန့်မှန်း' },
  'pay.basicFullMonth': {
    en: 'Basic',
    ms: 'Asas',
    zh: '底薪',
    my: 'အခြေခံလစာ',
  },
  'pay.basicAbsent': {
    en: 'Basic · {n}d absent',
    ms: 'Asas · {n}h tidak hadir',
    zh: '底薪 · 缺勤 {n} 天',
    my: 'အခြေခံလစာ · {n}ရက် မလာ',
  },
  'pay.fullSalary': {
    en: 'Full salary',
    ms: 'Gaji penuh',
    zh: '全月薪水',
    my: 'လစာအပြည့်',
  },
  'pay.absentDeduction': {
    en: 'Absent · {n}d',
    ms: 'Tidak hadir · {n}h',
    zh: '缺勤 · {n} 天',
    my: 'မလာ · {n}ရက်',
  },
  // Payslip label — the bare noun, without the "· {n}d" the in-app row adds.
  'pay.absence': { en: 'Absence', ms: 'Tidak hadir', zh: '缺勤', my: 'မလာခြင်း' },
  'pay.efficiencyAllowance': {
    en: 'Efficiency allowance',
    ms: 'Elaun kecekapan',
    zh: '效率津贴',
    my: 'ထိရောက်မှုကြေး',
  },
  // Leadership allowance (migration 0233, DEV-06) — flat bonus, no threshold.
  'pay.leadershipAllowance': {
    en: 'Leadership allowance',
    ms: 'Elaun kepimpinan',
    zh: '领导津贴',
    my: 'ခေါင်းဆောင်မှုကြေး',
  },
  // Generic label for the combined allowance bucket on a FINALISED payslip
  // (efficiency + leadership summed into one allowancesSen figure) — see
  // generate-payslip-pdf.ts's matching generic "Allowance" fallback.
  'pay.allowance': { en: 'Allowance', ms: 'Elaun', zh: '津贴', my: 'ကြေး' },
  // The settled KPI payout, its own payslip line (2026-12-01).
  'pay.kpiAllowance': { en: 'KPI allowance', ms: 'Elaun KPI', zh: 'KPI 津贴', my: 'KPI ကြေး' },
  // Outsource workers paid per finished order (HK-0162).
  'pay.pieceWages': { en: 'Piece wages', ms: 'Upah kerja sepotong', zh: '计件工资', my: 'အပိုင်းလိုက်လုပ်ခ' },
  'pay.rateNotSet': {
    en: 'Rate not set, not paid yet',
    ms: 'Kadar belum ditetapkan, belum dibayar',
    zh: '未设定单价，暂未计入',
    my: 'နှုန်းထား မသတ်မှတ်ရသေးပါ',
  },
  // Late clock-in (>10 min) + owner-flagged short/under-recorded hours docked
  // this month. Shown as a deduction line so the worker sees why Basic dropped.
  'pay.lateShortDeduction': {
    en: 'Late / short hours',
    ms: 'Lewat / kurang jam',
    zh: '迟到 / 工时不足',
    my: 'နောက်ကျ / နာရီမပြည့်',
  },
  // Cash the worker already collected during the month, taken off Net pay.
  'pay.salaryAdvance': {
    en: 'Salary advance',
    ms: 'Pendahuluan gaji',
    zh: '预支薪水',
    my: 'လစာကြိုတင်ငွေ',
  },
  // My Pay card (pay-card.tsx), every worker. Per-day (outsourced) workers
  // have no monthly basic, so their card names the day rate instead.
  'pay.netPay': { en: 'Net pay', ms: 'Gaji bersih', zh: '实发薪水', my: 'အသားတင်လစာ' },
  'pay.monthlySalary': {
    en: 'Monthly salary',
    ms: 'Gaji bulanan',
    zh: '月薪',
    my: 'လစဉ်လစာ',
  },
  'pay.final': { en: 'Final', ms: 'Muktamad', zh: '已确认', my: 'အတည်ပြုပြီး' },
  'pay.earnings': { en: 'Earnings', ms: 'Pendapatan', zh: '收入', my: 'ဝင်ငွေ' },
  'pay.deductions': { en: 'Deductions', ms: 'Potongan', zh: '扣除', my: 'နုတ်ယူငွေ' },
  'pay.totalDeductions': {
    en: 'Total deductions',
    ms: 'Jumlah potongan',
    zh: '扣除总额',
    my: 'နုတ်ယူငွေ စုစုပေါင်း',
  },
  'pay.noDeductions': {
    en: 'No deductions this month.',
    ms: 'Tiada potongan bulan ini.',
    zh: '本月没有扣除。',
    my: 'ဤလအတွက် နုတ်ယူငွေ မရှိပါ။',
  },
  'pay.dailyRateNote': {
    en: 'Paid daily at {rate} / day · no fixed monthly basic',
    ms: 'Dibayar harian {rate} / hari · tiada gaji asas bulanan',
    zh: '按日计薪 {rate} / 天 · 没有固定月底薪',
    my: 'နေ့စား {rate} / ရက် · လစဉ် အခြေခံလစာ မရှိပါ',
  },
  'pay.dailyRateEarnings': {
    en: 'Daily rate earnings ({n} days @ {rate}/day)',
    ms: 'Pendapatan kadar harian ({n} hari @ {rate}/hari)',
    zh: '日薪收入（{n} 天 × {rate}/天）',
    my: 'နေ့စားဝင်ငွေ ({n} ရက် @ {rate}/ရက်)',
  },
  'pay.attendanceOt': {
    en: 'Attendance & OT',
    ms: 'Kehadiran & OT',
    zh: '出勤 & OT',
    my: 'အလုပ်ဆင်းမှု & OT',
  },
  'pay.from': { en: 'From', ms: 'Dari', zh: '从', my: 'မှ' },
  'pay.to': { en: 'To', ms: 'Hingga', zh: '到', my: 'အထိ' },
  'pay.thisMonthChip': {
    en: 'This month',
    ms: 'Bulan ini',
    zh: '本月',
    my: 'ယခုလ',
  },
  'pay.lastMonth': {
    en: 'Last month',
    ms: 'Bulan lepas',
    zh: '上月',
    my: 'ပြီးခဲ့သောလ',
  },
  'pay.last30d': {
    en: 'Last 30d',
    ms: '30 hari terakhir',
    zh: '近 30 天',
    my: '၃၀ ရက်',
  },
  'pay.days': { en: 'Days', ms: 'Hari', zh: '天数', my: 'ရက်ပေါင်း' },
  'pay.hours': { en: 'Hours', ms: 'Jam', zh: '小时', my: 'နာရီ' },
  'pay.otHrs': { en: 'OT hrs', ms: 'Jam OT', zh: 'OT 小时', my: 'OT နာရီ' },
  'pay.dailyAttendance': {
    en: 'Daily Attendance',
    ms: 'Kehadiran Harian',
    zh: '每日出勤',
    my: 'နေ့စဉ် အလုပ်ဆင်းမှု',
  },
  'pay.colDate': { en: 'Date', ms: 'Tarikh', zh: '日期', my: 'ရက်စွဲ' },
  'pay.colWorkHrs': {
    en: 'Working hrs',
    ms: 'Jam kerja',
    zh: '工时',
    my: 'အလုပ်နာရီ',
  },
  'pay.colOvertimeHrs': {
    en: 'Overtime hrs',
    ms: 'Jam OT',
    zh: '加班',
    my: 'OT နာရီ',
  },
  // DEV-22 worker penalties on My Pay.
  'pay.penalties': { en: 'Penalties', ms: 'Penalti', zh: '罚款', my: 'ဒဏ်ကြေး' },
  'pay.penaltyOrder': { en: 'Order', ms: 'Pesanan', zh: '订单', my: 'အော်ဒါ' },
  'pay.penaltyReason': { en: 'Reason', ms: 'Sebab', zh: '原因', my: 'အကြောင်းရင်း' },
  'pay.penaltyAmount': { en: 'Penalty', ms: 'Penalti', zh: '罚款金额', my: 'ဒဏ်ကြေးငွေ' },
  'pay.penaltyPayrollMonth': { en: 'Payroll month', ms: 'Bulan gaji', zh: '扣薪月份', my: 'လစာလ' },
  'pay.penaltyDeducted': { en: 'Deducted', ms: 'Dipotong', zh: '已扣除', my: 'နုတ်ပြီး' },
  'pay.penaltyApproved': { en: 'Approved · to be deducted', ms: 'Diluluskan · akan dipotong', zh: '已批准 · 待扣除', my: 'အတည်ပြုပြီး · နုတ်ရန်' },
  'pay.penaltyNone': { en: 'No penalty this month.', ms: 'Tiada penalti bulan ini.', zh: '本月没有罚款。', my: 'ဤလတွင် ဒဏ်ကြေးမရှိပါ။' },

  // ---- Home (Employee Detail Dashboard) ----
  'home.dashboardTitle': {
    en: 'Employee Detail Dashboard',
    ms: 'Papan Pemuka Pekerja',
    zh: '员工明细仪表板',
    my: 'ဝန်ထမ်း အသေးစိတ် ဒက်ရှ်ဘုတ်',
  },
  'home.workingHours': {
    en: 'Working Hours',
    ms: 'Jam Kerja',
    zh: '工作时数',
    my: 'အလုပ်နာရီ',
  },
  'home.inclOt': {
    en: 'incl. OT {h}h',
    ms: 'termasuk OT {h}j',
    zh: '含加班 {h} 小时',
    my: 'OT {h} နာရီ အပါအဝင်',
  },
  'history.sunday': { en: 'Sunday', ms: 'Ahad', zh: '星期日', my: 'တနင်္ဂနွေ' },
  'history.publicHoliday': {
    en: 'Public holiday',
    ms: 'Cuti umum',
    zh: '公共假期',
    my: 'အများပြည်သူ အားလပ်ရက်',
  },
  'home.productionHours': {
    en: 'Production Hours',
    ms: 'Jam Pengeluaran',
    zh: '生产工时',
    my: 'ထုတ်လုပ်နာရီ',
  },
  'home.stdProductionDuration': {
    en: 'Standard Production Duration',
    ms: 'Tempoh Pengeluaran Standard',
    zh: '标准生产时长',
    my: 'စံထုတ်လုပ်ချိန်',
  },
  'home.colStdDuration': {
    en: 'Std prod duration',
    ms: 'Tempoh std',
    zh: '标准时长',
    my: 'စံချိန်',
  },
  'home.efficiencyPct': {
    en: 'Efficiency %',
    ms: 'Kecekapan %',
    zh: '效率 %',
    my: 'ထိရောက်မှု %',
  },
  'home.todayChip': { en: 'Today', ms: 'Hari ini', zh: '今天', my: 'ယနေ့' },
  'home.last7d': { en: '7d', ms: '7h', zh: '7天', my: '၇ရက်' },
  'home.last30d': { en: '30d', ms: '30h', zh: '30天', my: '၃၀ရက်' },
  'home.colWorkingHrs': {
    en: 'Working hrs',
    ms: 'Jam kerja',
    zh: '工时',
    my: 'အလုပ်နာရီ',
  },
  'home.colProductionHrs': {
    en: 'Production hrs',
    ms: 'Jam pengeluaran',
    zh: '生产工时',
    my: 'ထုတ်လုပ်နာရီ',
  },
  'home.completedProducts': {
    en: 'Completed products',
    ms: 'Produk siap',
    zh: '已完成产品',
    my: 'ပြီးစီးထုတ်ကုန်',
  },
  'home.colMins': { en: 'Mins', ms: 'Min', zh: '分钟', my: 'မိနစ်' },
  'home.colDateDept': {
    en: 'Date · Dept',
    ms: 'Tarikh · Jab',
    zh: '日期 · 部门',
    my: 'ရက်စွဲ · ဌာန',
  },
  'home.shareWith': {
    en: 'Shared with',
    ms: 'Dikongsi dengan',
    zh: '分享给',
    my: 'ဝေမျှသူ',
  },
  // ---- Team page (Operator Leader's Department Performance view) ----
  'team.title': {
    en: 'Department Performance',
    ms: 'Prestasi Jabatan',
    zh: '部门表现',
    my: 'ဌာန၏ စွမ်းဆောင်ရည်',
  },
  'team.allDepts': {
    en: 'All my departments',
    ms: 'Semua jabatan saya',
    zh: '我所有部门',
    my: 'ကျွန်ုပ်၏ ဌာန အားလုံး',
  },
  'team.allCats': {
    en: 'All categories',
    ms: 'Semua kategori',
    zh: '全部类别',
    my: 'အမျိုးအစား အားလုံး',
  },
  'team.dept': {
    en: 'Department',
    ms: 'Jabatan',
    zh: '部门',
    my: 'ဌာန',
  },
  'team.category': {
    en: 'Category',
    ms: 'Kategori',
    zh: '类别',
    my: 'အမျိုးအစား',
  },
  'team.from': { en: 'From', ms: 'Dari', zh: '从', my: 'မှ' },
  'team.to': { en: 'To', ms: 'Hingga', zh: '到', my: 'အထိ' },
  'team.workers': { en: 'Workers', ms: 'Pekerja', zh: '员工数', my: 'ဝန်ထမ်း' },
  'team.totalWorkingHrs': {
    en: 'Working Hrs',
    ms: 'Jam Kerja',
    zh: '工作时长',
    my: 'အလုပ်ချိန်',
  },
  'team.totalProductionHrs': {
    en: 'Production Hrs',
    ms: 'Jam Pengeluaran',
    zh: '生产时长',
    my: 'ထုတ်လုပ်ချိန်',
  },
  'team.avgEfficiency': {
    en: 'Avg Efficiency',
    ms: 'Kecekapan Purata',
    zh: '平均效率',
    my: 'ပျမ်းမျှ စွမ်းဆောင်ရည်',
  },
  'team.dailyBreakdown': {
    en: 'Daily Breakdown',
    ms: 'Pecahan Harian',
    zh: '每日明细',
    my: 'နေ့စဉ် အသေးစိတ်',
  },
  'team.colDate': { en: 'Date', ms: 'Tarikh', zh: '日期', my: 'ရက်စွဲ' },
  'team.colWorkingHrs': {
    en: 'Working',
    ms: 'Kerja',
    zh: '工时',
    my: 'အလုပ်',
  },
  'team.colProductionHrs': {
    en: 'Production',
    ms: 'Pengeluaran',
    zh: '生产',
    my: 'ထုတ်လုပ်',
  },
  'team.colEfficiency': {
    en: 'Efficiency',
    ms: 'Kecekapan',
    zh: '效率',
    my: 'စွမ်းဆောင်ရည်',
  },
  'team.empty': {
    en: 'No data in this range',
    ms: 'Tiada data dalam tempoh ini',
    zh: '此区间无数据',
    my: 'ဤကာလအတွင်း ဒေတာ မရှိပါ',
  },
  'team.loading': {
    en: 'Loading…',
    ms: 'Memuatkan…',
    zh: '加载中…',
    my: 'ဖွင့်နေသည်…',
  },
  'team.notLeader': {
    en: 'Operator Leader access only',
    ms: 'Akses Ketua Operator sahaja',
    zh: '仅限操作组长查看',
    my: 'အော်ပရေတာ ခေါင်းဆောင်သာ ကြည့်နိုင်သည်',
  },
  'team.workerProductionShare': {
    en: 'Per-worker share',
    ms: 'Bahagian setiap pekerja',
    zh: '每位员工占比',
    my: 'ဝန်ထမ်းတစ်ဦးစီ၏ ဝေစု',
  },
  'team.jobs': {
    en: 'Job cards',
    ms: 'Kad kerja',
    zh: '工作单',
    my: 'အလုပ်ကတ်များ',
  },

  // ---- Me ----
  'me.title': { en: 'Me', ms: 'Saya', zh: '我的', my: 'ကျွန်ုပ်' },
  'me.language': { en: 'Language', ms: 'Bahasa', zh: '语言', my: 'ဘာသာစကား' },
  'me.changePin': {
    en: 'Change PIN',
    ms: 'Tukar PIN',
    zh: '修改 PIN',
    my: 'PIN ပြောင်းရန်',
  },
  'me.phone': { en: 'Phone', ms: 'Telefon', zh: '电话', my: 'ဖုန်းနံပါတ်' },
  'me.dept': {
    en: 'Department',
    ms: 'Jabatan',
    zh: '部门',
    my: 'ဌာန',
  },
  'me.empNo': {
    en: 'Employee No',
    ms: 'No. Pekerja',
    zh: '工号',
    my: 'ဝန်ထမ်းနံပါတ်',
  },
  'me.leaves': {
    en: 'My Leaves',
    ms: 'Cuti Saya',
    zh: '我的假期',
    my: 'ခွင့်ရက်များ',
  },
  'me.logout': {
    en: 'Log out',
    ms: 'Log keluar',
    zh: '退出登录',
    my: 'ထွက်ရန်',
  },

  // ---- Non-production hours ----
  'nonprod.title': {
    en: 'Non-production hours',
    ms: 'Jam bukan pengeluaran',
    zh: '非生产工时',
    my: 'ထုတ်လုပ်မှုမဟုတ်သော အချိန်',
  },
  'nonprod.intro': {
    en: 'Did some hours of non-production work today (e.g. helping R&D)? Apply here so it counts as non-production and your efficiency stays fair.',
    ms: 'Ada buat kerja bukan pengeluaran hari ini (cth. bantu R&D)? Mohon di sini supaya ia dikira sebagai bukan pengeluaran dan kecekapan anda kekal adil.',
    zh: '今天做了非生产工作（例如协助研发）？在这里申请，让它计为非生产工时，效率才公平。',
    my: 'ဒီနေ့ ထုတ်လုပ်မှုမဟုတ်သော အလုပ် (ဥပမာ R&D ကူညီ) လုပ်ခဲ့ပါသလား? ဤနေရာတွင် လျှောက်ထားပါ။',
  },
  'nonprod.apply': {
    en: 'Apply hours',
    ms: 'Mohon jam',
    zh: '申请工时',
    my: 'အချိန်လျှောက်ရန်',
  },
  'nonprod.department': {
    en: 'Department',
    ms: 'Jabatan',
    zh: '部门',
    my: 'ဌာန',
  },
  'nonprod.date': {
    en: 'Date',
    ms: 'Tarikh',
    zh: '日期',
    my: 'ရက်စွဲ',
  },
  'nonprod.hours': {
    en: 'Hours',
    ms: 'Jam',
    zh: '小时',
    my: 'နာရီ',
  },
  'nonprod.note': {
    en: 'Note (optional)',
    ms: 'Nota (pilihan)',
    zh: '备注（可选）',
    my: 'မှတ်ချက် (မဖြစ်မနေမဟုတ်)',
  },
  'nonprod.submit': {
    en: 'Submit request',
    ms: 'Hantar permohonan',
    zh: '提交申请',
    my: 'တောင်းဆိုချက်တင်ရန်',
  },
  'nonprod.myRequests': {
    en: 'My requests',
    ms: 'Permohonan saya',
    zh: '我的申请',
    my: 'ကျွန်ုပ်၏တောင်းဆိုချက်များ',
  },
  'nonprod.noRequests': {
    en: 'No requests yet.',
    ms: 'Belum ada permohonan.',
    zh: '暂无申请。',
    my: 'တောင်းဆိုချက်မရှိသေးပါ။',
  },
  'nonprod.olderKept': {
    en: 'Older requests are kept on file.',
    ms: 'Permohonan lama disimpan dalam rekod.',
    zh: '较早的申请已存档保留。',
    my: 'အဟောင်းတောင်းဆိုချက်များကို မှတ်တမ်းတွင်သိမ်းထားသည်။',
  },
  'nonprod.pickDept': {
    en: 'Pick a department',
    ms: 'Pilih jabatan',
    zh: '选择部门',
    my: 'ဌာနရွေးပါ',
  },
  'jc.status.WAITING': {
    en: 'Waiting',
    ms: 'Menunggu',
    zh: '等待中',
    my: 'စောင့်ဆိုင်းဆဲ',
  },
  'jc.status.IN_PROGRESS': {
    en: 'In progress',
    ms: 'Sedang dibuat',
    zh: '进行中',
    my: 'လုပ်ဆောင်နေဆဲ',
  },
  'jc.status.PAUSED': {
    en: 'Paused',
    ms: 'Dijeda',
    zh: '已暂停',
    my: 'ခေတ္တရပ်ထား',
  },
  'jc.status.BLOCKED': {
    en: 'Blocked',
    ms: 'Disekat',
    zh: '受阻',
    my: 'ပိတ်ဆို့နေ',
  },
  'jc.status.COMPLETED': {
    en: 'Completed',
    ms: 'Selesai',
    zh: '已完成',
    my: 'ပြီးစီး',
  },
  'jc.status.TRANSFERRED': {
    en: 'Transferred',
    ms: 'Dipindahkan',
    zh: '已转下一站',
    my: 'လွှဲပြောင်းပြီး',
  },
  'jc.status.CANCELLED': {
    en: 'Cancelled',
    ms: 'Dibatalkan',
    zh: '已取消',
    my: 'ပယ်ဖျက်ပြီး',
  },
  'nonprod.status.PENDING': {
    en: 'Pending',
    ms: 'Menunggu',
    zh: '待批',
    my: 'စောင့်ဆိုင်းဆဲ',
  },
  'nonprod.status.APPROVED': {
    en: 'Approved',
    ms: 'Diluluskan',
    zh: '已批准',
    my: 'အတည်ပြုပြီး',
  },
  'nonprod.status.REJECTED': {
    en: 'Rejected',
    ms: 'Ditolak',
    zh: '已拒绝',
    my: 'ငြင်းပယ်ပြီး',
  },

  // ---- Time adjustment (extends non-production hours, owner 2026-06-26) ----
  'timeadj.title': {
    en: 'Time adjustment',
    ms: 'Pelarasan masa',
    zh: '工时调整',
    my: 'အချိန်ချိန်ညှိခြင်း',
  },
  'timeadj.type': {
    en: 'Type',
    ms: 'Jenis',
    zh: '类型',
    my: 'အမျိုးအစား',
  },
  'timeadj.typeNonprod': {
    en: 'Non-production',
    ms: 'Bukan pengeluaran',
    zh: '非生产',
    my: 'ထုတ်လုပ်မှုမဟုတ်',
  },
  'timeadj.typeAddProd': {
    en: 'Extra production time',
    ms: 'Masa pengeluaran tambahan',
    zh: '额外生产工时',
    my: 'ထပ်ဆောင်းထုတ်လုပ်ချိန်',
  },
  'timeadj.introAddProd': {
    en: 'A production job took longer than its standard time? Claim the extra production hours here. Once approved, it counts as production output so your efficiency stays fair.',
    ms: 'Kerja pengeluaran ambil masa lebih daripada masa standard? Mohon jam pengeluaran tambahan di sini. Setelah diluluskan, ia dikira sebagai pengeluaran supaya kecekapan anda kekal adil.',
    zh: '某项生产工作超出了标准工时？在此申报额外的生产工时。批准后将计为生产产出，让你的效率保持公平。',
    my: 'ထုတ်လုပ်မှုအလုပ်တစ်ခု စံအချိန်ထက်ကြာခဲ့ပါသလား? ဤနေရာတွင် ထပ်ဆောင်းထုတ်လုပ်ချိန်ကို တောင်းဆိုပါ။',
  },
  'timeadj.minutesLabel': {
    en: 'Minutes',
    ms: 'Minit',
    zh: '分钟',
    my: 'မိနစ်',
  },
  'timeadj.minSuffix': {
    en: 'min',
    ms: 'min',
    zh: '分钟',
    my: 'မိနစ်',
  },
  'timeadj.jobRef': {
    en: 'Job / WIP reference (optional)',
    ms: 'Rujukan kerja / WIP (pilihan)',
    zh: '工单 / WIP 参考（可选）',
    my: 'အလုပ် / WIP ကိုးကား (မဖြစ်မနေမဟုတ်)',
  },
  'timeadj.jobRefPlaceholder': {
    en: 'e.g. PO number or job card',
    ms: 'cth. nombor PO atau kad kerja',
    zh: '例如 PO 编号或工卡',
    my: 'ဥပမာ PO နံပါတ် သို့မဟုတ် အလုပ်ကတ်',
  },
  'timeadj.reason': {
    en: 'Reason',
    ms: 'Sebab',
    zh: '原因',
    my: 'အကြောင်းပြချက်',
  },
  'timeadj.extraApproved': {
    en: 'approved (extra time)',
    ms: 'diluluskan (masa tambahan)',
    zh: '已批准（额外工时）',
    my: 'အတည်ပြုပြီး (ထပ်ဆောင်းအချိန်)',
  },
  'timeadj.rejectedReason': {
    en: 'Office reason',
    ms: 'Sebab pejabat',
    zh: '办公室理由',
    my: 'ရုံးအကြောင်းပြချက်',
  },
  'timeadj.approvedAmount': {
    en: 'Approved',
    ms: 'Diluluskan',
    zh: '已批准',
    my: 'အတည်ပြုပြီး',
  },
  'timeadj.ofRequested': {
    en: 'of',
    ms: 'daripada',
    zh: '/',
    my: '/',
  },

  // ---- Leaves ----
  'leave.title': {
    en: 'Leave',
    ms: 'Cuti',
    zh: '请假',
    my: 'ခွင့်',
  },
  'leave.annualLeft': {
    en: 'Annual leave left',
    ms: 'Cuti tahunan tinggal',
    zh: '剩余年假',
    my: 'ကျန်နေသော နှစ်စဉ်ခွင့်',
  },
  'leave.medicalLeft': {
    en: 'Medical leave left',
    ms: 'Cuti sakit tinggal',
    zh: '剩余病假',
    my: 'ကျန်နေသော ဆေးခွင့်',
  },
  'leave.apply': {
    en: 'Apply for leave',
    ms: 'Mohon cuti',
    zh: '申请请假',
    my: 'ခွင့်လျှောက်ရန်',
  },
  'leave.type': { en: 'Type', ms: 'Jenis', zh: '类型', my: 'အမျိုးအစား' },
  'leave.from': { en: 'From', ms: 'Dari', zh: '从', my: 'မှ' },
  'leave.to': { en: 'To', ms: 'Hingga', zh: '至', my: 'အထိ' },
  'leave.reason': { en: 'Reason', ms: 'Sebab', zh: '原因', my: 'အကြောင်းရင်း' },
  'leave.history': {
    en: 'Leave history',
    ms: 'Sejarah cuti',
    zh: '请假记录',
    my: 'ခွင့်ယူမှုမှတ်တမ်း',
  },
  'leave.submit': { en: 'Submit', ms: 'Hantar', zh: '提交', my: 'တင်ရန်' },
  'leave.status.PENDING': {
    en: 'Pending',
    ms: 'Menunggu',
    zh: '待批准',
    my: 'စောင့်ဆိုင်းဆဲ',
  },
  'leave.status.APPROVED': {
    en: 'Approved',
    ms: 'Diluluskan',
    zh: '已批准',
    my: 'ခွင့်ပြုပြီး',
  },
  'leave.status.REJECTED': {
    en: 'Rejected',
    ms: 'Ditolak',
    zh: '已拒绝',
    my: 'ငြင်းပယ်ခံရ',
  },

  // ---- Common ----
  'common.days': { en: 'days', ms: 'hari', zh: '天', my: 'ရက်' },
  'common.hours': { en: 'hrs', ms: 'jam', zh: '小时', my: 'နာရီ' },
  'common.cancel': {
    en: 'Cancel',
    ms: 'Batal',
    zh: '取消',
    my: 'ပယ်ဖျက်ရန်',
  },
  'common.confirm': {
    en: 'Please confirm',
    ms: 'Sila sahkan',
    zh: '请确认',
    my: 'ကျေးဇူးပြု၍ အတည်ပြုပါ',
  },
  'common.continue': {
    en: 'Continue',
    ms: 'Teruskan',
    zh: '继续',
    my: 'ဆက်သွားရန်',
  },
  'common.back': {
    en: 'Back',
    ms: 'Kembali',
    zh: '返回',
    my: 'ပြန်သွား',
  },
  'common.loading': {
    en: 'Loading…',
    ms: 'Memuatkan…',
    zh: '加载中…',
    my: 'တင်နေသည်…',
  },
  // ---- What a server code or short refusal says (workerError below) ----
  'err.signIn': {
    en: 'Please sign in again.',
    ms: 'Sila log masuk semula.',
    zh: '请重新登录。',
    my: 'ကျေးဇူးပြု၍ ပြန်လည်ဝင်ရောက်ပါ။',
  },
  'err.forbidden': {
    en: 'You do not have permission for this. Ask your supervisor.',
    ms: 'Anda tiada kebenaran untuk ini. Tanya penyelia anda.',
    zh: '你没有权限做这个。请问你的主管。',
    my: 'ဤအရာအတွက် သင့်တွင် ခွင့်ပြုချက်မရှိပါ။ သင့်ကြီးကြပ်ရေးမှူးကို မေးပါ။',
  },
  'err.notFound': {
    en: 'Not found. Refresh and try again.',
    ms: 'Tidak dijumpai. Muat semula dan cuba lagi.',
    zh: '找不到。请刷新后再试。',
    my: 'ရှာမတွေ့ပါ။ ပြန်ဖွင့်ပြီး ထပ်ကြိုးစားပါ။',
  },
  'err.workerNotFound': {
    en: 'Your worker record was not found. Tell the office.',
    ms: 'Rekod pekerja anda tidak dijumpai. Beritahu pejabat.',
    zh: '找不到你的员工资料。请告诉办公室。',
    my: 'သင့်ဝန်ထမ်းမှတ်တမ်း ရှာမတွေ့ပါ။ ရုံးကို ပြောပြပါ။',
  },
  'err.punchInFirst': {
    en: 'Clock in first, then try again.',
    ms: 'Daftar masuk dahulu, kemudian cuba lagi.',
    zh: '请先打卡上班，再试一次。',
    my: 'ဦးစွာ အလုပ်ဝင်ချိန်မှတ်ပြီး ထပ်ကြိုးစားပါ။',
  },
  'err.unknownDept': {
    en: 'That department was not found. Choose another one.',
    ms: 'Jabatan itu tidak dijumpai. Pilih yang lain.',
    zh: '找不到这个部门。请选别的。',
    my: 'ထိုဌာနကို ရှာမတွေ့ပါ။ အခြားတစ်ခုကို ရွေးပါ။',
  },
  'err.pinNeedsPhone': {
    en: 'Your phone number is not on file. Ask the office to add it, then set your PIN.',
    ms: 'Nombor telefon anda tiada dalam rekod. Minta pejabat tambah, kemudian tetapkan PIN.',
    zh: '系统里没有你的电话号码。请办公室加上，再设置 PIN。',
    my: 'သင့်ဖုန်းနံပါတ် မှတ်တမ်းတွင် မရှိပါ။ ရုံးကို ထည့်ခိုင်းပြီးမှ PIN သတ်မှတ်ပါ။',
  },
  'err.pinReset': {
    en: 'Set your PIN again before you can sign in.',
    ms: 'Tetapkan PIN anda semula sebelum log masuk.',
    zh: '请先重新设置 PIN 才能登录。',
    my: 'ဝင်ရောက်မီ PIN ကို ပြန်သတ်မှတ်ပါ။',
  },
  'err.pinNotSet': {
    en: 'You have no PIN yet. Set your PIN first.',
    ms: 'Anda belum ada PIN. Tetapkan PIN dahulu.',
    zh: '你还没有 PIN。请先设置。',
    my: 'သင့်တွင် PIN မရှိသေးပါ။ ဦးစွာ PIN သတ်မှတ်ပါ။',
  },
  'err.wrongPin': {
    en: 'Wrong PIN. Try again.',
    ms: 'PIN salah. Cuba lagi.',
    zh: 'PIN 错误，请再试。',
    my: 'PIN မှားနေပါသည်။ ထပ်ကြိုးစားပါ။',
  },
  'err.tellIt': {
    en: 'Please tell IT',
    ms: 'Sila beritahu IT',
    zh: '请告诉 IT',
    my: 'IT ကို ပြောပြပါ',
  },
  'common.error': {
    en: 'Something went wrong',
    ms: 'Ada masalah',
    zh: '出错了',
    my: 'အမှား ဖြစ်နေပါသည်',
  },

  // ---- Announcements (office → worker) ----
  'home.announcements': {
    en: 'Announcements',
    ms: 'Pengumuman',
    zh: '公告',
    my: 'ကြေညာချက်များ',
  },
  'home.newBadge': {
    en: 'New',
    ms: 'Baru',
    zh: '新',
    my: 'အသစ်',
  },
  // Popup that demands the worker tap to acknowledge a new announcement.
  'home.announcementPopupTitle': {
    en: 'New Announcement',
    ms: 'Pengumuman Baru',
    zh: '新公告',
    my: 'ကြေညာချက် အသစ်',
  },
  'home.announcementGotIt': {
    en: 'Got it',
    ms: 'Faham',
    zh: '知道了',
    my: 'သဘောပေါက်ပါပြီ',
  },
  // Tag on a home notice the worker already tapped "Got it" on (HK-0155).
  'home.announcementAcknowledged': {
    en: 'Acknowledged',
    ms: 'Telah diakui',
    zh: '已确认',
    my: 'အသိအမှတ်ပြုပြီး',
  },
  // Collapsed archive header + empty state for expired/hidden notices.
  'home.pastAnnouncements': {
    en: 'Past announcements',
    ms: 'Pengumuman lepas',
    zh: '过往公告',
    my: 'ယခင်ကြေညာချက်များ',
  },
  'home.noPastAnnouncements': {
    en: 'No past announcements',
    ms: 'Tiada pengumuman lepas',
    zh: '没有过往公告',
    my: 'ယခင်ကြေညာချက် မရှိပါ',
  },

  // ---- Location prompt (Feature B — cut "No GPS" punches) ----
  'home.locationNeededTitle': {
    en: 'Turn on location',
    ms: 'Hidupkan lokasi',
    zh: '请开启定位',
    my: 'တည်နေရာ ဖွင့်ပါ',
  },
  'home.locationNeededBody': {
    en: 'Location is required to clock in and out. Please allow location.',
    ms: 'Lokasi diperlukan untuk daftar masuk dan keluar. Sila benarkan lokasi.',
    zh: '打卡上下班必须开启定位，请允许定位。',
    my: 'အလုပ်ဝင်/ထွက် မှတ်ရန် တည်နေရာ လိုအပ်ပါသည်။ တည်နေရာကို ခွင့်ပြုပါ။',
  },
  'home.locationRequired': {
    en: 'Turn on location to clock in. Your location is needed for every punch.',
    ms: 'Hidupkan lokasi untuk daftar masuk. Lokasi anda diperlukan untuk setiap daftar.',
    zh: '请开启定位才能打卡，每次打卡都需要定位。',
    my: 'အလုပ်ဝင်မှတ်ရန် တည်နေရာ ဖွင့်ပါ။ မှတ်တိုင်း တည်နေရာ လိုအပ်ပါသည်။',
  },
  'home.locationHowTo': {
    en: 'Tap the lock icon in your browser address bar → Location → Allow.',
    ms: 'Ketik ikon kunci di bar alamat pelayar → Lokasi → Benarkan.',
    zh: '点击浏览器地址栏的锁形图标 → 位置 → 允许。',
    my: 'ဘရောက်ဇာ လိပ်စာဘားရှိ သော့ပုံကို နှိပ်ပါ → တည်နေရာ → ခွင့်ပြုပါ။',
  },
  'home.locationRetry': {
    en: 'Try again',
    ms: 'Cuba lagi',
    zh: '重试',
    my: 'ထပ်စမ်းပါ',
  },
  'tasks.title': {
    en: 'My task',
    ms: 'Tugas saya',
    zh: '我的任务',
    my: 'My task',
  },
  'tasks.toFinish': {
    en: 'to finish',
    ms: 'untuk disiapkan',
    zh: '项待完成',
    my: 'to finish',
  },
  'tasks.waitingForOffice': {
    en: 'waiting for office',
    ms: 'menunggu pejabat',
    zh: '项等待办公室批准',
    my: 'waiting for office',
  },
  'tasks.empty': {
    en: 'You have nothing to finish. Ask the office to issue work to you.',
    ms: 'Tiada apa-apa untuk disiapkan. Minta pejabat mengeluarkan kerja kepada anda.',
    zh: '没有待完成的任务。请让办公室把工作发给你。',
    my: 'You have nothing to finish. Ask the office to issue work to you.',
  },
  'tasks.incomplete': {
    en: 'Incomplete',
    ms: 'Belum siap',
    zh: '未完成',
    my: 'Incomplete',
  },
  'tasks.pendingApproval': {
    en: 'Waiting for office',
    ms: 'Menunggu pejabat',
    zh: '等待办公室批准',
    my: 'Waiting for office',
  },
  'tasks.finishedScan': {
    en: 'Scanned finished',
    ms: 'Diimbas siap',
    zh: '扫描完成于',
    my: 'Scanned finished',
  },
  'tasks.piece': {
    en: 'Piece',
    ms: 'Keping',
    zh: '件',
    my: 'Piece',
  },
  'tasks.issued': {
    en: 'Issued',
    ms: 'Dikeluarkan',
    zh: '发出',
    my: 'Issued',
  },
  'tasks.daysHeld': {
    en: '{n} days held',
    ms: '{n} hari ditahan',
    zh: '已持有 {n} 天',
    my: '{n} days held',
  },
  'tasks.dayHeld': {
    en: '1 day held',
    ms: '1 hari ditahan',
    zh: '已持有 1 天',
    my: '1 day held',
  },
  'tasks.heldToday': {
    en: 'Issued today',
    ms: 'Dikeluarkan hari ini',
    zh: '今天发出',
    my: 'Issued today',
  },
  'tasks.done': {
    en: 'Done (last 30 days)',
    ms: 'Siap (30 hari lepas)',
    zh: '已完成（最近 30 天）',
    my: 'Done (last 30 days)',
  },
  'tasks.completed': {
    en: 'Completed',
    ms: 'Disiapkan',
    zh: '完成于',
    my: 'Completed',
  },
  'tasks.scanFinished': {
    en: 'Scan finished item',
    ms: 'Imbas item yang siap',
    zh: '扫描已完成的物品',
    my: 'Scan finished item',
  },
  'tasks.loadError': {
    en: 'Could not load your tasks.',
    ms: 'Tidak dapat memuatkan tugas anda.',
    zh: '无法加载你的任务。',
    my: 'Could not load your tasks.',
  },
  'tasks.notAvailable': {
    en: 'My task is only for outsourced workers.',
    ms: 'Tugas saya hanya untuk pekerja luar.',
    zh: '“我的任务”仅供外包工人使用。',
    my: 'My task is only for outsourced workers.',
  },
  'tasks.retry': {
    en: 'Try again',
    ms: 'Cuba lagi',
    zh: '重试',
    my: 'Try again',
  },
  // ---- A page whose information did not come ----
  'load.missing': {
    en: 'Some information could not be loaded. What you see may not be complete.',
    ms: 'Sebahagian maklumat tidak dapat dimuatkan. Apa yang anda lihat mungkin tidak lengkap.',
    zh: '部分资料无法加载。您看到的内容可能不完整。',
    my: 'အချက်အလက်အချို့ ဖွင့်မရပါ။ သင်မြင်နေရသည်မှာ မပြည့်စုံနိုင်ပါ။',
  },
  'load.retry': { en: 'Try again', ms: 'Cuba lagi', zh: '重试', my: 'ထပ်စမ်းကြည့်ပါ' },
  'tasks.oldest': {
    en: 'Oldest',
    ms: 'Tertua',
    zh: '最久',
    my: 'Oldest',
  },
};

/**
 * Translate OUTSIDE React — the payslip document is built as a plain HTML
 * string, not a component tree, so it cannot use the useT() hook. Same table,
 * same English fallback; the caller passes the language explicitly because the
 * office prints a worker's payslip from its own session.
 */
export function translateFor(lang: WorkerLang, id: string): string {
  const row = dict[id];
  if (!row) return id;
  return row[lang] || row.en || id;
}

/** Server codes and short refusals that have their own translated sentence (compared ignoring case). */
const SERVER_WORDS: Record<string, string> = {
  unauthorized: 'err.signIn', unauthenticated: 'err.signIn', 'not authenticated': 'err.signIn', forbidden: 'err.forbidden',
  'not found': 'err.notFound', 'worker not found': 'err.workerNotFound', punch_in_first: 'err.punchInFirst', unknown_dept: 'err.unknownDept',
  pin_setup_needs_phone: 'err.pinNeedsPhone', pin_reset_required: 'err.pinReset', pin_not_set: 'err.pinNotSet', 'wrong pin': 'err.wrongPin',
};

/**
 * What a worker reads for a refused request: the translated sentence for a
 * known code; an unknown code as the general sentence, "tell IT" and the code;
 * a sentence from the server as it is; otherwise `fallback`.
 */
export function workerError(t: (id: string) => string, message: string | null | undefined, fallback?: string): string {
  const m = (message ?? '').trim();
  if (!m) return fallback ?? t('common.error');
  const known = SERVER_WORDS[m.toLowerCase().replace(/[.!]$/, '')];
  if (known) return t(known);
  if (/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$|^HTTP \d{3}$/.test(m)) return `${fallback ?? t('common.error')}. ${t('err.tellIt')} (${m.replace(/^HTTP /, '')})`;
  return m;
}

// Translate helper: t("home.hello") → lookup in chosen language with
// fallback to English if a string is missing in the chosen language.
export function useT() {
  const lang = useWorkerLang();
  return useCallback((id: string): string => {
    const row = dict[id];
    if (!row) return id; // expose missing keys loudly during dev
    return row[lang] || row.en || id;
  }, [lang]);
}

// Display labels for the language switcher itself — always shown
// in each language's native script so the user can pick.
export const LANG_LABELS: Record<WorkerLang, string> = {
  en: 'English',
  ms: 'Bahasa Melayu',
  zh: '中文',
  my: 'မြန်မာ',
};

// Apply <html lang> and dir on mount so screen readers + CSS lang()
// selectors behave correctly. Burmese is LTR like the others.
export function useApplyHtmlLang() {
  const lang = useWorkerLang();
  useEffect(() => {
    try {
      const el = document.documentElement;
      if (el) el.setAttribute('lang', lang);
    } catch { /* ignore */ }
  }, [lang]);
}

// One-shot helper for components that only need the current value.
export function getCurrentLang(): WorkerLang {
  return readStoredLang();
}

export function useLangState(): [WorkerLang, (l: WorkerLang) => void] {
  const lang = useWorkerLang();
  const [, force] = useState(0);
  const set = useCallback((l: WorkerLang) => {
    setWorkerLang(l);
    force((n) => n + 1);
  }, []);
  return [lang, set];
}
