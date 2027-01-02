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
  void loadWorkerLang(lang);
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

export function useWorkerLang(): WorkerLang {
  return useSyncExternalStore(subscribe, readStoredLang, () => 'en');
}

// Dictionary shape: each key → {en}. The other languages are one file each
// (worker-lang-ms/zh/my.json), so a phone downloads only the one it shows.
// English ships with the app and is what a worker reads until, or if, that file
// arrives. A new string: English here, the other three in their files.
// Plain fetch, not import(): a failed import() reloads the app (main.tsx) and
// cannot be tried again.
type Dict = Record<string, { en: string } & Partial<Record<WorkerLang, string>>>;

type Words = Record<string, string>;
const FILES: Partial<Record<WorkerLang, string>> = {
  ms: new URL('./worker-lang-ms.json', import.meta.url).href,
  zh: new URL('./worker-lang-zh.json', import.meta.url).href,
  my: new URL('./worker-lang-my.json', import.meta.url).href,
};
const loaded: Partial<Record<WorkerLang, Words>> = {};
const loading = new Set<WorkerLang>();

async function fetchWords(url: string): Promise<Words> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`no ${url}`);
  return res.json() as Promise<Words>;
}

/** Fetch one language's words. Never rejects: a missing file leaves English on screen. */
export async function loadWorkerLang(lang: WorkerLang, read?: () => Promise<Words>): Promise<void> {
  const url = FILES[lang];
  if (!url || loaded[lang] || loading.has(lang)) return;
  loading.add(lang);
  try {
    loaded[lang] = await (read ? read() : fetchWords(url));
    emit();
  } catch {
    // Weak wifi or offline: English, and the next screen tries again.
  } finally {
    loading.delete(lang);
  }
}

const dict: Dict = {
  // ---- Brand / nav ----
  'brand.title': {
    en: 'Worker Portal',
  },
  'nav.home': { en: 'Home' },
  'nav.history': { en: 'History' },
  'nav.scan': { en: 'Scan' },
  'nav.team': { en: 'Team' },
  'nav.pay': { en: 'Pay' },
  'nav.me': { en: 'Me' },

  // ---- Login ----
  'login.title': {
    en: 'Sign in',
  },
  'login.empNo': {
    en: 'Employee No',
  },
  'login.pin': { en: 'PIN' },
  'login.rememberMe': { en: 'Remember me' },
  'login.submit': {
    en: 'Sign in',
  },
  'login.setupTitle': {
    en: 'First-time setup',
  },
  'login.signInDesc': {
    en: 'Enter your employee number and your 6-digit PIN.',
  },
  'login.setupDesc': {
    en: 'Create a 6-digit PIN for this employee number. You\'ll use it every time.',
  },
  'login.newPin': { en: 'New PIN' },
  'login.confirmPin': {
    en: 'Confirm PIN',
  },
  'login.forgotPin': {
    en: 'Forgot PIN?',
  },
  'login.resetTitle': {
    en: 'Reset PIN',
  },
  'login.phoneLast4': {
    en: 'Last 4 digits of your phone',
  },
  'login.empNoRequired': {
    en: 'Enter your employee number.',
  },
  'login.pinSixDigits': {
    en: 'The PIN must be 6 digits.',
  },
  'login.phoneLast4Required': {
    en: 'Enter the last 4 digits of your phone number',
  },
  'login.resetDesc': {
    en: 'Enter the last 4 digits of your phone number, then choose a new PIN.',
  },
  'login.resetSubmit': {
    en: 'Set new PIN',
  },
  'login.pinChanged': {
    en: 'Your PIN is changed. Sign in with the new PIN.',
  },
  'login.resetNeeded': {
    en: 'Your old PIN must be replaced. Choose a new 6-digit PIN below, then sign in with it.',
  },
  'login.noPinHint': {
    en: 'No PIN yet? Type your employee number and any 6 digits to create one, or ask your supervisor.',
  },
  'login.phoneMismatch': {
    en: 'These 4 digits do not match your phone number on file. Ask your supervisor to set a new PIN for you.',
  },
  'login.tooMany': {
    en: 'Too many tries. Wait 15 minutes, or ask your supervisor to set a new PIN for you.',
  },
  'login.phoneLocked': {
    en: 'Too many wrong tries. Ask your supervisor or HR to set a new PIN for you.',
  },
  'login.networkBusy': {
    en: 'Many people are setting PINs from this network. Wait 15 minutes, or ask the office.',
  },
  'login.pinMismatch': {
    en: 'PINs do not match',
  },

  // ---- Rack QR page (/r/) ----
  'rack.signInTitle': { en: 'Sign in to stock in' },
  'rack.signInBody': { en: 'Tap Sign in. Type your employee number and your 6-digit PIN. You will come back to this rack.' },
  'rack.signInButton': { en: 'Sign in' },
  'rack.officeSignIn': { en: 'Office staff: sign in with email' },
  'rack.signedInAs': { en: 'Signed in as' },
  'rack.changeUser': { en: 'Not you? Change user' },
  'rack.noPermission': { en: 'Your office account cannot stock in. Sign in with an employee number.' },
  'rack.title': { en: 'Stock in to a rack' },
  'rack.notFound': { en: 'This rack is not in the system. Ask the office for a new rack QR.' },
  'rack.holds': { en: '{n} on this rack' },
  'rack.toPut': { en: 'To put on this rack' },
  'rack.inNow': { en: 'On this rack now' },
  'rack.since': { en: 'put here {date}' },
  'rack.otherChanges': { en: 'For other changes, ask the office.' },
  'sticker.signInTitle': { en: 'Sign in to set the rack' },
  'sticker.signInBody': { en: 'Tap Sign in. Type your employee number and your 6-digit PIN. You will come back to this sticker.' },
  'sticker.noPermission': { en: 'Your office account cannot change racks. Sign in with an employee number.' },
  'sticker.now': { en: 'Rack now: {rack}' },
  'sticker.none': { en: 'Not on a rack yet' },
  'sticker.clear': { en: 'Take it off the rack' },
  'sticker.cleared': { en: 'Taken off the rack' },

  // ---- Home ----
  'home.hello': { en: 'Hello' },
  'home.clockIn': {
    en: 'Clock in',
  },
  'home.clockOut': {
    en: 'Clock out',
  },
  'home.clockedInAt': {
    en: 'Clocked in at',
  },
  'home.clockedOutAt': {
    en: 'Clocked out at',
  },
  'home.workedHours': {
    en: 'Hours worked today',
  },
  'home.photoRequired': {
    en: 'Please take a photo to punch',
  },
  'home.punchFailed': {
    en: 'Punch NOT recorded — network problem. Please tap again.',
  },
  'home.punchUnclear': {
    en: 'No answer. Check above whether your punch is there before you tap again.',
  },
  'home.earlyOutTitle': {
    en: 'Finish work now?',
  },
  'home.earlyOutText': {
    en: 'You clocked in at {time}. Clock out only when you go home.',
  },
  'home.earlyOutStay': {
    en: 'No, I am still working',
  },
  'home.earlyOutGo': {
    en: 'Yes, clock out',
  },
  'home.rangeTooLong': {
    en: 'Choose 92 days or less.',
  },
  'home.lateBy': {
    en: 'Late',
  },
  'home.cameraBlockedHint': {
    en: "Camera didn't open? Allow Camera for your browser in the phone's Settings (Apps → browser → Permissions → Camera), then tap the button again.",
  },
  'home.openingCamera': {
    en: 'Opening camera…',
  },
  'home.piecesDone': {
    en: 'Pieces done today',
  },
  'home.estimatedEarnings': {
    en: 'Estimated earnings today',
  },
  'home.pending': { en: 'Pending' },
  'home.inProgress': {
    en: 'In Progress',
  },
  'home.scanBig': {
    en: 'SCAN JOB CARD',
  },
  'home.reportIssue': {
    en: 'Report Problem',
  },
  'home.qualityCheck': {
    en: 'Quality Check',
  },
  'home.qualityCheckDue': {
    en: 'due today',
  },

  // ---- Scan ----
  'scan.title': {
    en: 'Scan Job Card',
  },
  'scan.manual': {
    en: 'Manual entry',
  },
  'scan.manualHint': {
    en: 'Scan not working? Type the number printed under the barcode.',
  },
  'scan.manualPlaceholder': {
    en: 'Number under the barcode · PO · Job card',
  },
  'scan.scanNext': {
    en: 'Scan next',
  },
  'scan.many': {
    en: 'Scan many',
  },
  'scan.oneByOne': {
    en: 'One at a time',
  },
  'scan.typeNumber': {
    en: 'Type the sticker number',
  },
  'scan.batchAlready': {
    en: 'Already in the list',
  },
  'scan.batchSingleOnly': { en: 'Scan this one by itself: tap One at a time.' },
  'scan.batchSaving': {
    en: 'Saving…',
  },
  'scan.batchResult': {
    en: 'Saved: {ok} · Not saved: {no}',
  },
  'scan.batchNotSent': { en: 'Saved on this phone. Waiting for the internet.' },
  'scan.batchNotIn': { en: 'Not in the list yet. Tap one to see why.' },
  'scan.batchChecking': { en: 'Checking…' },
  'scan.batchSaved': { en: '{n} saved' },
  'scan.batchClear': {
    en: 'Clear list',
  },
  'scan.uploadPhoto': {
    en: 'Upload photo',
  },
  'scan.liveScan': {
    en: 'Scan QR / Barcode',
  },
  'scan.aimHint': { en: 'Put the line on the code and hold still.' },
  'scan.cameraFail': { en: 'Close other apps that use the camera. Or take a photo, or type the number.' },
  'scan.cameraDenied': { en: 'Tap the lock next to the web address, allow Camera, then tap Try again. Or take a photo, or type the number.' },
  'scan.deptScanOk': {
    en: 'Now working in',
  },
  'scan.woHowMany': {
    en: 'How many are finished?',
  },
  'scan.woMax': {
    en: 'At most {n} left on this line',
  },
  'scan.woDone': {
    en: '{n} completed',
  },
  'scan.woNotDone': {
    en: '{n} not completed',
  },
  'scan.woAllDone': {
    en: 'This line is already finished',
  },
  'scan.woFillAll': {
    en: 'Fill all',
  },
  'scan.woSecond': {
    en: 'Second person',
  },
  'scan.woAlone': {
    en: 'None, I did it alone',
  },
  'scan.deptScanHint': {
    en: 'Your hours count here from now. When you move to another line or department, scan the QR there. Clocking out ends it.',
  },
  'dept.todayTitle': {
    en: "Today's departments",
  },
  'dept.youAreIn': {
    en: 'You are in',
  },
  'dept.since': {
    en: 'since',
  },
  'dept.scanned': {
    en: 'scanned',
  },
  'dept.homeDefault': {
    en: 'your home department',
  },
  'dept.soFar': {
    en: 'Today so far',
  },
  'dept.liveNote': {
    en: 'Your hours are saved by department when you clock out.',
  },
  // Department completed today — Scan screen (owner 2026-11-12).
  'deptDone.title': {
    en: 'Department completed today',
  },
  'deptDone.lastWorkDay': {
    en: 'Last working day',
  },
  'deptDone.history': {
    en: 'History',
  },
  'deptDone.historyTitle': {
    en: 'Department history',
  },
  'deptDone.bedframe': {
    en: 'Bedframe',
  },
  'deptDone.sofa': {
    en: 'Sofa',
  },
  'deptDone.bedShort': {
    en: 'Bed',
  },
  'deptDone.sofaShort': {
    en: 'Sofa',
  },
  'deptDone.now': {
    en: 'NOW',
  },
  'deptDone.bedMonth': {
    en: 'Bedframe · month',
  },
  'deptDone.sofaMonth': {
    en: 'Sofa · month',
  },
  'deptDone.usual': {
    en: '12-day average',
  },
  'deptDone.day': {
    en: 'Day',
  },
  'deptDone.today': {
    en: 'today',
  },
  'deptDone.prevMonth': {
    en: 'Previous month',
  },
  'deptDone.nextMonth': {
    en: 'Next month',
  },
  'deptDone.nothing': {
    en: 'Nothing completed in this month.',
  },
  'deptDone.note': {
    en: 'The department’s count, not yours alone. “/ 26” = its average over the last 12 working days.',
  },
  'dept.savedTitle': {
    en: 'Hours by department (saved)',
  },
  'dept.scanHint': {
    en: 'Scan the department QR when you start work there.',
  },
  'scan.deptNeedPunchIn': { en: 'A department QR counts only after you clock in. Job card stickers can be scanned without clocking in.' },
  'scan.needDeptScan': { en: 'Scan the QR on the wall of the department you are working in, then scan this sticker again.' },
  // After punch-out the cards of the day's departments can still be completed.
  'scan.notClockedIn': { en: 'You have not clocked in today. Working now? Clock in on Home.' },
  'scan.notIssuedToYou': { en: 'Ask the office to issue it to you first. Then scan it again.' },
  'scan.issuedToOther': { en: 'Give it to that worker, or ask the office.' },
  'scan.stepFromStock': { en: 'This piece came from stock. It is already made. Go on with the next one.' },
  'scan.nothingToScan': {
    en: 'Nothing to scan here',
  },
  'scan.sentForApproval': {
    en: 'Sent to the office',
  },
  'scan.waitingApproval': {
    en: 'Bring the item back. It is completed once the office receives and approves it.',
  },
  'scan.batchProgress': {
    en: 'Photo {i} of {n}',
  },
  'scan.batchDone': {
    en: 'All {n} photos scanned',
  },
  'scan.decoding': { en: 'Reading the photo…' },
  'scan.decodeFail': { en: 'Take it again: closer, straight and in good light. Or type the number.' },
  'scan.pickOneWip': { en: 'This order has more than one piece. Tap the one you made.' },
  // Pill on the lookup card when the sticker says which piece it is. Only where
  // every piece is scanned by itself (Packing, outsource work); everywhere else
  // one scan finishes the row and the card says so (scan-notices.ts).
  'scan.pieceOf': {
    en: 'Piece {i} of {n}',
  },
  'scan.oneScanAll': {
    en: '{n} pieces · one scan finishes all',
  },
  // The second sticker of a row this worker has already finished.
  'scan.rowDone': { en: 'Your one scan finished all {n} pieces. No need to scan the others.' },
  // Shown when the current worker already occupies pic1 or pic2 on the
  // scanned job card — stops them from tapping Complete twice on the
  // same piece.
  'scan.alreadyDone': { en: 'You scanned it before. Your scan is saved.' },
  // The same when somebody else finished it.
  'scan.doneAlready': { en: 'Nothing more to scan here.' },
  // Shown when the job card is already fully signed off by two other
  // workers (both PIC slots filled) — the Complete button is disabled.
  'scan.bothSlotsFilled': { en: 'This piece already has 2 people.' },
  // By-whom line on the ✓ / already-full card — names of the 1 or 2 people on
  // the PIC slots (Wei Siang 2026-06-15: a shared scan must say BY WHOM).
  'scan.completedBy': {
    en: 'By: {who}',
  },
  // Both places of the worker's section are taken by 2 OTHER people.
  'scan.sectionFull': {
    en: '{dept} already has 2 people.',
  },
  // The button, and what the card says afterwards.
  'scan.complete': { en: 'Complete' },
  'scan.completed': { en: 'Completed' },
  // 2026-10-09 — strings that were hardcoded English on the worker pages.
  // The Burmese lines were drafted without a native reader's review.
  'scan.blockedTitle': { en: 'Cannot scan this yet' },
  'scan.blockedFinishFirst': { en: 'Not scanned yet:' },
  'scan.unlockConfirm': {
    en: 'Tap again to unlock and complete. This will be recorded.',
  },
  'scan.unlockAndComplete': {
    en: 'Unlock and complete',
  },
  'scan.blockedAskSupervisor': { en: 'Already made? It still has to be scanned. Ask them, your supervisor or the office.' },
  'scan.unlockWhy': { en: 'Why?' },
  'scan.unlockReasonNotRecorded': {
    en: 'Earlier step was finished but not recorded',
  },
  'scan.unlockReasonNotApplicable': {
    en: 'Earlier step does not apply to this order',
  },
  'scan.unlockReasonUrgent': {
    en: 'Urgent — will record the earlier step later',
  },
  'scan.unlockReasonOther': { en: 'Other' },
  'scan.unlockSayWhat': {
    en: 'Say what happened',
  },
  'scan.wrongDeptTitle': { en: 'This sticker is for {sticker}' },
  'scan.wrongDeptBody': { en: 'You are in {current}.' },
  'scan.wrongDeptHowTo': { en: 'Working in {sticker} now? Scan the {sticker} QR first, then this sticker again.' },
  // One card per situation: scan-notices.ts says which one (owner 2026-12-26).
  'scan.blockedTell': { en: 'Tell {depts} to scan it first.' },
  'scan.blockedThen': { en: 'Then tap Check again.' },
  'scan.checkAgain': { en: 'Check again' },
  'scan.checkedStill': { en: 'Checked just now. Still not scanned.' },
  'scan.wrongDeptLeave': { en: 'Not working there? Leave this piece for {sticker}.' },
  'scan.scanDeptQr': { en: 'Scan department QR' },
  'scan.goOnSticker': { en: 'Go on with my sticker' },
  'scan.punchInTitle': { en: 'Clock in first' },
  'scan.goHome': { en: 'Go to Home' },
  'scan.deptFirstTitle': { en: 'Scan the QR of the department you are working in first' },
  'scan.punchedOutTitle': { en: 'You have clocked out' },
  'scan.punchedOutDept': { en: 'No need to scan a department QR now. Job card stickers can still be scanned.' },
  'scan.holdTitle': { en: 'This order is on hold' },
  'scan.holdBody': { en: 'Do not work on it now. Put it aside and ask your supervisor or the office.' },
  'scan.cancelledTitle': { en: 'This order is cancelled' },
  'scan.cancelledBody': { en: 'Do not work on it. Ask your supervisor what to do with this piece.' },
  'scan.stoppedTitle': { en: 'This piece is stopped' },
  'scan.stoppedBody': { en: 'Do not work on it now. Ask your supervisor or the office.' },
  'scan.doneTitle': { en: 'Already complete' },
  'scan.waitTitle': { en: 'Wait a moment' },
  'scan.waitBody': { en: 'This one was just scanned. Wait 3 seconds, then tap Try again.' },
  'scan.tryAgain': { en: 'Try again' },
  'scan.oldStickerTitle': { en: 'Old sticker' },
  'scan.oldStickerBody': { en: 'The quantity of this order was changed. Keep the piece and ask the office for a new sticker.' },
  'scan.notIssuedTitle': { en: 'Not issued to you' },
  'scan.otherIssuedTitle': { en: 'Issued to another worker' },
  'scan.signInTitle': { en: 'Please sign in again' },
  'scan.signInBody': { en: 'Your sticker is fine. Sign in, then scan it again.' },
  'scan.notFoundTitle': { en: 'This sticker is not in the system' },
  'scan.notFoundBody': { en: 'Check that it is the right sticker. If it is, ask the office for a new one.' },
  'scan.numberTitle': { en: 'Number not found' },
  'scan.numberBody': { en: 'Check the number and type it again, or scan the sticker.' },
  'scan.foreignTitle': { en: 'This is not a Hookka sticker' },
  'scan.foreignBody': { en: 'Scan the QR or the barcode on the job card or on the piece.' },
  'scan.looseTitle': { en: 'Loose item: {name}' },
  'scan.looseBody': { en: 'Scan the rack QR first, then this sticker again.' },
  'scan.loose': { en: 'Loose item' },
  'scan.noLineTitle': { en: 'No internet' },
  'scan.slowTitle': { en: 'The internet is too slow' },
  'scan.noLineBody': { en: 'This sticker is saved on your phone. When the internet is back, open Scan and tap Complete.' },
  'scan.savedTitle': { en: 'Saved on your phone' },
  'scan.savedBody': { en: 'No internet now. It is sent by itself when the internet is back. You can go on.' },
  'scan.notSentTitle': { en: 'Not saved - no internet' },
  'scan.notSentBody': { en: 'Wait for the internet, then tap Try again.' },
  'scan.busyTitle': { en: 'The system is busy' },
  'scan.busyBody': { en: 'Your sticker is fine. Wait a little, then tap Try again.' },
  'scan.cameraBlockedTitle': { en: 'The camera is blocked' },
  'scan.cameraFailTitle': { en: 'The camera does not open' },
  'scan.noCodeTitle': { en: 'No code in this photo' },
  'scan.deptUnknownTitle': { en: 'This department QR is not known' },
  'scan.deptUnknownBody': { en: 'It may be an old poster. Tell the office.' },
  'scan.notSavedTitle': { en: 'Not saved' },
  'scan.notSavedBody': { en: 'Show this to your supervisor or the office.' },
  'scan.noStepTitle': { en: 'Nothing for {dept} on this order' },
  'scan.noStepBody': { en: 'Check that it is the right sticker. If it is, ask the office.' },
  'scan.sheetTitle': { en: 'This sheet is not in use yet' },
  'scan.sheetBody': { en: 'Scan the sticker of the piece instead.' },
  'scan.sheetOldTitle': { en: 'This line is not on the sheet any more' },
  'scan.sheetOldBody': { en: 'Ask the office for the new sheet.' },
  'scan.secondTitle': { en: 'The second person is not ready' },
  'scan.secondBody': { en: "They must clock in first. If they come from another department, they scan this department's QR too." },
  'scan.oneScanDone': { en: 'One scan finished all {n} pieces. No need to scan the others.' },
  'scan.oneMoment': { en: 'One moment…' },
  'scan.slowLine': { en: 'The internet is slow. Please wait.' },
  'scan.nextPhoto': { en: 'Next photo' },
  'scan.notReading': { en: 'Not reading? Hold the phone about a hand span above the code, straight. Press creased plastic flat. Or tap the code on the screen.' },
  'scan.opening': { en: 'Opening the camera…' },
  'scan.light': { en: 'Light' },
  'scan.batchSticker': { en: 'Sticker {n}' },
  'scan.chooseRack': { en: 'Choose the rack' },
  'scan.rackInUse': { en: '(in use)' },
  'scan.rackSaved': { en: 'Rack saved: {rack}' },
  'scan.rackNotSaved': { en: 'Rack not saved. Tap Save again.' },
  'scan.rackListFail': { en: 'The rack list did not load. Tap here to load it again.' },
  'scan.stockInTo': { en: 'Stock in to {rack}' },
  'scan.stockInHow': { en: 'Scan the packing stickers one by one. Then tap Stock in.' },
  'scan.stockIn': { en: 'Stock in ({n})' },
  'scan.stockInDone': { en: '{n} put into {rack}' },
  'scan.stockInFail': { en: 'Not saved. Tap Stock in again.' },
  'scan.rackBoxGone': { en: 'Not saved yet. This item is no longer in the system, so it was taken off the list. Scan its sticker again, then tap Stock in.' },
  'scan.rackFrom': { en: 'Now on {rack}, will move here' },
  'scan.rackHere': { en: 'Already on {rack}' },
  'scan.rackNext': { en: 'Scan the next rack, or more items.' },
  'scan.rackAsk': { en: '{n} scanned for {a}, not saved yet.' },
  'scan.rackAskSave': { en: 'Put them on {a}, then go on with {b}' },
  'scan.rackAskMove': { en: 'Put them on {b} instead' },
  'scan.rackFull': { en: 'The list is full. Tap Stock in first, then go on.' },
  'scan.rackNoLine': { en: 'The list stays on this phone. Tap Stock in again when the internet is back.' },
  'scan.rackLeave': { en: '{n} not saved yet. Tap Exit again to leave them out.' },
  'scan.doneToday': { en: 'Completed today ({n})' },
  'scan.doneTodayNone': { en: 'Nothing completed yet.' },
  'scan.minutes': { en: '{n} min' },
  'issue.tapToCapture': {
    en: 'Tap to capture',
  },
  'leave.type.ANNUAL': { en: 'Annual' },
  'leave.type.MEDICAL': { en: 'Medical' },
  'leave.type.UNPAID': { en: 'Unpaid' },
  'leave.type.EMERGENCY': { en: 'Emergency' },
  'me.standardTimes': { en: 'Standard Times' },
  'me.stdSearch': {
    en: 'Search product / WIP…',
  },
  'me.stdNone': {
    en: 'No standard times found for your department.',
  },
  'me.stdNoMatch': { en: 'No match.' },
  'pay.allowPopups': {
    en: 'Please allow pop-ups to save your payslip.',
  },
  'common.serverUnreachable': {
    en: 'Could not reach the server.',
  },
  'media.imageFailed': {
    en: 'This image could not be displayed.',
  },
  'media.openOriginal': { en: 'Open original' },
  'media.imageUnavailable': {
    en: 'Image unavailable',
  },
  'media.video': { en: 'Video' },
  'common.save': { en: 'Save' },
  'common.open': { en: 'Open' },
  'common.exit': { en: 'Exit' },
  'common.close': { en: 'Close' },
  'issue.photo': { en: 'Photo' },
  'me.stdDescPick': {
    en: 'Standard minutes per WIP. Pick a department to view.',
  },
  'me.stdDescOwn': {
    en: 'Standard minutes per WIP for your department.',
  },
  'pay.opening': { en: 'Opening…' },
  'pay.savePdf': {
    en: 'Save payslip as PDF',
  },

  // ---- Issue ----
  'issue.title': {
    en: 'Report a Problem',
  },
  'issue.category': {
    en: 'What is the problem?',
  },
  'issue.cat.material': {
    en: 'Material shortage',
  },
  'issue.cat.machine': {
    en: 'Machine problem',
  },
  'issue.cat.quality': {
    en: 'Quality defect',
  },
  'issue.cat.injury': {
    en: 'Injury / Safety',
  },
  'issue.cat.other': { en: 'Other' },
  'issue.description': {
    en: 'Describe the problem',
  },
  'issue.submit': { en: 'Send' },

  // ---- a newer version of the app ----
  'update.ready': {
    en: 'Update ready',
  },
  'update.refresh': {
    en: 'Update now',
  },
  'update.later': {
    en: 'Later',
  },
  'update.title': {
    en: 'Update now?',
  },
  'update.ask': {
    en: 'Anything typed or picked here and not saved will be lost.',
  },

  // ---- QC (IPQC on the phone) ----
  'qc.title': {
    en: 'Quality Check',
  },
  'qc.todayFor': {
    en: "Today's checks for",
  },
  'qc.none': {
    en: 'No quality check due for your department today.',
  },
  'qc.subject': {
    en: 'Which job card did you check?',
  },
  'qc.subjectNone': {
    en: 'No live job card in your department to check.',
  },
  'qc.pass': { en: 'PASS' },
  'qc.fail': { en: 'FAIL' },
  'qc.na': { en: 'N/A' },
  'qc.failReason': {
    en: 'What went wrong? (required)',
  },
  'qc.failReasonMissing': {
    en: 'Every FAIL needs one line saying what was wrong.',
  },
  'qc.answerAll': {
    en: 'Answer every required item.',
  },
  'qc.submit': { en: 'Submit check' },
  'qc.sent': {
    en: 'Check submitted. Thank you.',
  },
  'qc.required': { en: 'required' },
  // Photo. Required on FAIL, optional on PASS — the backend enforces the same
  // rule, so these strings describe it rather than create it.
  'qc.photoTake': { en: 'Take photo' },
  'qc.photoRetake': { en: 'Retake' },
  'qc.photoRemove': { en: 'Remove photo' },
  'qc.photoRequired': {
    en: 'Photo required',
  },
  'qc.photoOptional': {
    en: 'Photo (optional)',
  },
  'qc.photoMissing': {
    en: 'Every FAIL needs a photo of what failed.',
  },
  'qc.photoFailed': {
    en: 'Could not read that photo. Try again.',
  },

  'issue.sent': {
    en: 'Problem reported',
  },

  // ---- Pay ----
  'pay.title': {
    en: 'My Pay',
  },
  'pay.thisMonth': {
    en: 'This month (estimated)',
  },
  'pay.basicEarned': { en: 'Basic' },
  'pay.ot': { en: 'Overtime' },
  'pay.pieceBonus': {
    en: 'Piece bonus',
  },
  'pay.gross': { en: 'Gross' },
  'pay.history': {
    en: 'Past payslips',
  },
  'pay.viewPayslip': {
    en: 'View payslip',
  },
  'pay.estimate': { en: 'Estimate' },
  'pay.basicFullMonth': {
    en: 'Basic',
  },
  'pay.basicAbsent': {
    en: 'Basic · {n}d absent',
  },
  'pay.fullSalary': {
    en: 'Full salary',
  },
  'pay.absentDeduction': {
    en: 'Absent · {n}d',
  },
  // Payslip label — the bare noun, without the "· {n}d" the in-app row adds.
  'pay.absence': { en: 'Absence' },
  'pay.efficiencyAllowance': {
    en: 'Efficiency allowance',
  },
  // Leadership allowance (migration 0233, DEV-06) — flat bonus, no threshold.
  'pay.leadershipAllowance': {
    en: 'Leadership allowance',
  },
  // Generic label for the combined allowance bucket on a FINALISED payslip
  // (efficiency + leadership summed into one allowancesSen figure) — see
  // generate-payslip-pdf.ts's matching generic "Allowance" fallback.
  'pay.allowance': { en: 'Allowance' },
  // The settled KPI payout, its own payslip line (2026-12-01).
  'pay.kpiAllowance': { en: 'KPI allowance' },
  // Outsource workers paid per finished order (HK-0162).
  'pay.pieceWages': { en: 'Piece wages' },
  'pay.rateNotSet': {
    en: 'Rate not set, not paid yet',
  },
  // Late clock-in (>10 min) + owner-flagged short/under-recorded hours docked
  // this month. Shown as a deduction line so the worker sees why Basic dropped.
  'pay.lateShortDeduction': {
    en: 'Late / short hours',
  },
  // Cash the worker already collected during the month, taken off Net pay.
  'pay.salaryAdvance': {
    en: 'Salary advance',
  },
  // My Pay card (pay-card.tsx), every worker. Per-day (outsourced) workers
  // have no monthly basic, so their card names the day rate instead.
  'pay.netPay': { en: 'Net pay' },
  'pay.monthlySalary': {
    en: 'Monthly salary',
  },
  'pay.final': { en: 'Final' },
  'pay.earnings': { en: 'Earnings' },
  'pay.deductions': { en: 'Deductions' },
  'pay.totalDeductions': {
    en: 'Total deductions',
  },
  'pay.noDeductions': {
    en: 'No deductions this month.',
  },
  'pay.dailyRateNote': {
    en: 'Paid daily at {rate} / day · no fixed monthly basic',
  },
  'pay.dailyRateEarnings': {
    en: 'Daily rate earnings ({n} days @ {rate}/day)',
  },
  'pay.attendanceOt': {
    en: 'Attendance & OT',
  },
  'pay.from': { en: 'From' },
  'pay.to': { en: 'To' },
  'pay.thisMonthChip': {
    en: 'This month',
  },
  'pay.lastMonth': {
    en: 'Last month',
  },
  'pay.last30d': {
    en: 'Last 30d',
  },
  'pay.days': { en: 'Days' },
  'pay.hours': { en: 'Hours' },
  'pay.otHrs': { en: 'OT hrs' },
  'pay.dailyAttendance': {
    en: 'Daily Attendance',
  },
  'pay.colDate': { en: 'Date' },
  'pay.colWorkHrs': {
    en: 'Working hrs',
  },
  'pay.colOvertimeHrs': {
    en: 'Overtime hrs',
  },
  // DEV-22 worker penalties on My Pay.
  'pay.penalties': { en: 'Penalties' },
  'pay.penaltyOrder': { en: 'Order' },
  'pay.penaltyReason': { en: 'Reason' },
  'pay.penaltyAmount': { en: 'Penalty' },
  'pay.penaltyPayrollMonth': { en: 'Payroll month' },
  'pay.penaltyDeducted': { en: 'Deducted' },
  'pay.penaltyApproved': { en: 'Approved · to be deducted' },
  'pay.penaltyNone': { en: 'No penalty this month.' },

  // ---- Home (Employee Detail Dashboard) ----
  'home.dashboardTitle': {
    en: 'Employee Detail Dashboard',
  },
  'home.workingHours': {
    en: 'Working Hours',
  },
  'home.inclOt': {
    en: 'incl. OT {h}h',
  },
  'history.sunday': { en: 'Sunday' },
  'history.publicHoliday': {
    en: 'Public holiday',
  },
  'home.productionHours': {
    en: 'Production Hours',
  },
  'home.stdProductionDuration': {
    en: 'Standard Production Duration',
  },
  'home.colStdDuration': {
    en: 'Std prod duration',
  },
  'home.efficiencyPct': {
    en: 'Efficiency %',
  },
  'home.todayChip': { en: 'Today' },
  'home.last7d': { en: '7d' },
  'home.last30d': { en: '30d' },
  'home.colWorkingHrs': {
    en: 'Working hrs',
  },
  'home.colProductionHrs': {
    en: 'Production hrs',
  },
  'home.completedProducts': {
    en: 'Completed products',
  },
  'home.colMins': { en: 'Mins' },
  'home.colDateDept': {
    en: 'Date · Dept',
  },
  'home.shareWith': {
    en: 'Shared with',
  },
  // ---- Team page (Operator Leader's Department Performance view) ----
  'team.title': {
    en: 'Department Performance',
  },
  'team.allDepts': {
    en: 'All my departments',
  },
  'team.allCats': {
    en: 'All categories',
  },
  'team.dept': {
    en: 'Department',
  },
  'team.category': {
    en: 'Category',
  },
  'team.from': { en: 'From' },
  'team.to': { en: 'To' },
  'team.workers': { en: 'Workers' },
  'team.totalWorkingHrs': {
    en: 'Working Hrs',
  },
  'team.totalProductionHrs': {
    en: 'Production Hrs',
  },
  'team.avgEfficiency': {
    en: 'Avg Efficiency',
  },
  'team.dailyBreakdown': {
    en: 'Daily Breakdown',
  },
  'team.colDate': { en: 'Date' },
  'team.colWorkingHrs': {
    en: 'Working',
  },
  'team.colProductionHrs': {
    en: 'Production',
  },
  'team.colEfficiency': {
    en: 'Efficiency',
  },
  'team.empty': {
    en: 'No data in this range',
  },
  'team.loading': {
    en: 'Loading…',
  },
  'team.notLeader': {
    en: 'Operator Leader access only',
  },
  'team.workerProductionShare': {
    en: 'Per-worker share',
  },
  'team.jobs': {
    en: 'Job cards',
  },

  // ---- Me ----
  'me.title': { en: 'Me' },
  'me.language': { en: 'Language' },
  'me.changePin': {
    en: 'Change PIN',
  },
  'me.phonePin': { en: 'Your current PIN' },
  'me.phonePinNeeded': { en: 'Enter your current PIN to change your phone number.' },
  'me.phone': { en: 'Phone' },
  'me.dept': {
    en: 'Department',
  },
  'me.empNo': {
    en: 'Employee No',
  },
  'me.leaves': {
    en: 'My Leaves',
  },
  'common.privacy': {
    en: 'Privacy policy',
  },
  'me.logout': {
    en: 'Log out',
  },
  'me.removal.title': {
    en: "Request account removal",
  },
  'me.removal.to': {
    en: "Your request goes to the company's IT team, who will contact you.",
  },
  'me.removal.removes': {
    en: "The company removes your account and the personal details it no longer needs.",
  },
  'me.removal.keep': {
    en: "Records the law requires the company to keep are kept until that period ends.",
  },
  'me.removal.sentTitle': {
    en: 'Request sent',
  },
  'me.removal.done': {
    en: 'Done',
  },
  'me.removal.send': {
    en: "Send request",
  },
  'me.removal.cancel': {
    en: "Cancel",
  },
  'me.removal.sent': {
    en: "Request sent on",
  },
  'me.removal.contact': {
    en: "IT will contact you.",
  },
  'me.removal.failed': {
    en: "Your request was not sent. Try again, or email it@houzscentury.com.",
  },

  // ---- Non-production hours ----
  'nonprod.title': {
    en: 'Non-production hours',
  },
  'nonprod.intro': {
    en: 'Did some hours of non-production work today (e.g. helping R&D)? Apply here so it counts as non-production and your efficiency stays fair.',
  },
  'nonprod.apply': {
    en: 'Apply hours',
  },
  'nonprod.department': {
    en: 'Department',
  },
  'nonprod.date': {
    en: 'Date',
  },
  'nonprod.hours': {
    en: 'Hours',
  },
  'nonprod.note': {
    en: 'Note (optional)',
  },
  'nonprod.submit': {
    en: 'Submit request',
  },
  'nonprod.myRequests': {
    en: 'My requests',
  },
  'nonprod.noRequests': {
    en: 'No requests yet.',
  },
  'nonprod.olderKept': {
    en: 'Older requests are kept on file.',
  },
  'nonprod.pickDept': {
    en: 'Pick a department',
  },
  'jc.status.WAITING': {
    en: 'Waiting',
  },
  'jc.status.IN_PROGRESS': {
    en: 'In progress',
  },
  'jc.status.PAUSED': {
    en: 'Paused',
  },
  'jc.status.BLOCKED': {
    en: 'Blocked',
  },
  'jc.status.COMPLETED': {
    en: 'Completed',
  },
  'jc.status.TRANSFERRED': {
    en: 'Transferred',
  },
  'jc.status.CANCELLED': {
    en: 'Cancelled',
  },
  'nonprod.status.PENDING': {
    en: 'Pending',
  },
  'nonprod.status.APPROVED': {
    en: 'Approved',
  },
  'nonprod.status.REJECTED': {
    en: 'Rejected',
  },

  // ---- Time adjustment (extends non-production hours, owner 2026-06-26) ----
  'timeadj.title': {
    en: 'Time adjustment',
  },
  'timeadj.type': {
    en: 'Type',
  },
  'timeadj.typeNonprod': {
    en: 'Non-production',
  },
  'timeadj.typeAddProd': {
    en: 'Extra production time',
  },
  'timeadj.introAddProd': {
    en: 'A production job took longer than its standard time? Claim the extra production hours here. Once approved, it counts as production output so your efficiency stays fair.',
  },
  'timeadj.minutesLabel': {
    en: 'Minutes',
  },
  'timeadj.minSuffix': {
    en: 'min',
  },
  'timeadj.jobRef': {
    en: 'Job / WIP reference (optional)',
  },
  'timeadj.jobRefPlaceholder': {
    en: 'e.g. PO number or job card',
  },
  'timeadj.reason': {
    en: 'Reason',
  },
  'timeadj.extraApproved': {
    en: 'approved (extra time)',
  },
  'timeadj.rejectedReason': {
    en: 'Office reason',
  },
  'timeadj.approvedAmount': {
    en: 'Approved',
  },
  'timeadj.ofRequested': {
    en: 'of',
  },

  // ---- Leaves ----
  'leave.title': {
    en: 'Leave',
  },
  'leave.annualLeft': {
    en: 'Annual leave left',
  },
  'leave.medicalLeft': {
    en: 'Medical leave left',
  },
  'leave.apply': {
    en: 'Apply for leave',
  },
  'leave.type': { en: 'Type' },
  'leave.from': { en: 'From' },
  'leave.to': { en: 'To' },
  'leave.reason': { en: 'Reason' },
  'leave.history': {
    en: 'Leave history',
  },
  'leave.submit': { en: 'Submit' },
  'leave.status.PENDING': {
    en: 'Pending',
  },
  'leave.status.APPROVED': {
    en: 'Approved',
  },
  'leave.status.REJECTED': {
    en: 'Rejected',
  },

  // ---- Common ----
  'common.days': { en: 'days' },
  'common.hours': { en: 'hrs' },
  'common.cancel': {
    en: 'Cancel',
  },
  'common.confirm': {
    en: 'Please confirm',
  },
  'common.continue': {
    en: 'Continue',
  },
  'common.back': {
    en: 'Back',
  },
  'common.loading': {
    en: 'Loading…',
  },
  // ---- What a server code or short refusal says (workerError below) ----
  'err.signIn': {
    en: 'Please sign in again.',
  },
  'err.forbidden': {
    en: 'You do not have permission for this. Ask your supervisor.',
  },
  'err.notFound': {
    en: 'Not found. Refresh and try again.',
  },
  'err.workerNotFound': {
    en: 'Your worker record was not found. Tell the office.',
  },
  'err.punchInFirst': {
    en: 'Clock in first, then try again.',
  },
  'err.unknownDept': {
    en: 'That department was not found. Choose another one.',
  },
  'err.pinNeedsPhone': {
    en: 'Your phone number is not on file. Ask the office to add it, then set your PIN.',
  },
  'err.pinReset': {
    en: 'Set your PIN again before you can sign in.',
  },
  'err.pinOffice': {
    en: 'Your PIN is old and there is no phone number on file. Ask the office to give you a new PIN.',
  },
  'err.pinNotSet': {
    en: 'You have no PIN yet. Set your PIN first.',
  },
  'err.wrongPin': {
    en: 'Wrong employee number or PIN. Try again.',
  },
  'err.tellIt': {
    en: 'Please tell IT',
  },
  'common.error': {
    en: 'That did not work. Please try again.',
  },

  // ---- Announcements (office → worker) ----
  'home.announcements': {
    en: 'Announcements',
  },
  'home.newBadge': {
    en: 'New',
  },
  // Popup that demands the worker tap to acknowledge a new announcement.
  'home.announcementPopupTitle': {
    en: 'New Announcement',
  },
  'home.announcementGotIt': {
    en: 'Got it',
  },
  // Tag on a home notice the worker already tapped "Got it" on (HK-0155).
  'home.announcementAcknowledged': {
    en: 'Acknowledged',
  },
  // Collapsed archive header + empty state for expired/hidden notices.
  'home.pastAnnouncements': {
    en: 'Past announcements',
  },
  'home.noPastAnnouncements': {
    en: 'No past announcements',
  },

  // ---- Reporting a notice or the person who posted it ----
  'report.message': {
    en: 'Report message',
  },
  'report.person': {
    en: 'Report this person',
  },
  'report.to': {
    en: 'Your report goes to the management.',
  },
  'report.rude': {
    en: 'Rude or threatening',
  },
  'report.sexual': {
    en: 'Sexual',
  },
  'report.spam': {
    en: 'Not work related or spam',
  },
  'report.other': {
    en: 'Something else',
  },
  'report.note': {
    en: 'Note (optional)',
  },
  'report.send': {
    en: 'Send report',
  },
  'report.thanks': {
    en: 'Thank you. Your report was sent to the management.',
  },
  'report.failed': {
    en: 'That report could not be sent. Please try again.',
  },

  // ---- Location prompt (Feature B — cut "No GPS" punches) ----
  'home.locationNeededTitle': {
    en: 'Turn on location',
  },
  'home.locationNeededBody': {
    en: 'Location is required to clock in and out. Please allow location.',
  },
  'home.locationRequired': {
    en: 'Turn on location to clock in. Your location is needed for every punch.',
  },
  'home.locationHowTo': {
    en: 'Tap the lock icon in your browser address bar → Location → Allow.',
  },
  'home.locationRetry': {
    en: 'Try again',
  },
  'tasks.title': {
    en: 'My task',
  },
  'tasks.toFinish': {
    en: 'to finish',
  },
  'tasks.waitingForOffice': {
    en: 'waiting for office',
  },
  'tasks.empty': {
    en: 'You have nothing to finish. Ask the office to issue work to you.',
  },
  'tasks.incomplete': {
    en: 'Incomplete',
  },
  'tasks.pendingApproval': {
    en: 'Waiting for office',
  },
  'tasks.finishedScan': {
    en: 'Scanned finished',
  },
  'tasks.piece': {
    en: 'Piece',
  },
  'tasks.issued': {
    en: 'Issued',
  },
  'tasks.daysHeld': {
    en: '{n} days held',
  },
  'tasks.dayHeld': {
    en: '1 day held',
  },
  'tasks.heldToday': {
    en: 'Issued today',
  },
  'tasks.done': {
    en: 'Done (last 30 days)',
  },
  'tasks.completed': {
    en: 'Completed',
  },
  'tasks.scanFinished': {
    en: 'Scan finished item',
  },
  'tasks.notAvailable': {
    en: 'My task is only for outsourced workers.',
  },
  // ---- A page whose information did not come ----
  'load.missing': {
    en: 'Some information could not be loaded. What you see may not be complete.',
  },
  'load.retry': { en: 'Try again' },
  'load.slow': { en: 'Network is slow — still trying.' },
  'tasks.oldest': {
    en: 'Oldest',
  },
};

/**
 * Translate OUTSIDE React (await loadWorkerLang(lang) first, or this reads English) — the payslip document is built as a plain HTML
 * string, not a component tree, so it cannot use the useT() hook. Same table,
 * same English fallback; the caller passes the language explicitly because the
 * office prints a worker's payslip from its own session.
 */
export function translateFor(lang: WorkerLang, id: string): string {
  const row = dict[id];
  if (!row) return id;
  return loaded[lang]?.[id] || row[lang] || row.en || id;
}

/** Server codes and short refusals that have their own translated sentence (compared ignoring case). */
const SERVER_WORDS: Record<string, string> = {
  unauthorized: 'err.signIn', unauthenticated: 'err.signIn', 'not authenticated': 'err.signIn', forbidden: 'err.forbidden',
  'not found': 'err.notFound', 'worker not found': 'err.workerNotFound', punch_in_first: 'err.punchInFirst', unknown_dept: 'err.unknownDept',
  'enter your current pin to change your phone number': 'me.phonePinNeeded', pin_setup_needs_phone: 'err.pinNeedsPhone', pin_reset_required: 'err.pinReset', pin_reset_needs_office: 'err.pinOffice', pin_not_set: 'err.pinNotSet', 'wrong pin': 'err.wrongPin',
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
  if (/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$|^HTTP \d{3}$/.test(m)) return `${(fallback ?? t('common.error')).replace(/[.。။]$/, '')}. ${t('err.tellIt')} (${m.replace(/^HTTP /, '')})`;
  return m;
}

// Translate helper: t("home.hello") → lookup in chosen language with
// fallback to English if a string is missing in the chosen language.
// Burmese is written without spaces, and a browser does not know these loan
// words: it broke the line inside "scan" and "sticker". The joiner (no width,
// not seen) keeps each of them in one piece.
const LOAN_WORDS = ['စ|ကင်|ဖတ်', 'စ|ကင်|မ|ဖတ်', 'စ|ကင်', 'စ|တစ်|ကာ', 'ဆူ|ပါ|ဗိုက်|ဇာ', 'အင်|တာ|နက်', 'အော်|ဒါ', 'ဘား|ကုဒ်', 'သူ|တို့']
  .map((w): [string, string] => [w.replaceAll('|', ''), w.replaceAll('|', '\u2060')]);
export const keepLoanWords = (burmese: string): string =>
  LOAN_WORDS.reduce((text, [word, joined]) => text.replaceAll(word, joined), burmese);

export function useT() {
  const lang = useWorkerLang();
  // Re-renders when the language's words arrive.
  const words = useSyncExternalStore(subscribe, () => loaded[lang], () => undefined);
  useEffect(() => { void loadWorkerLang(lang); }, [lang]);
  // A missing key shows as its id, loudly, during dev.
  return useCallback((id: string): string => {
    const text = words?.[id] || translateFor(lang, id);
    return lang === 'my' ? keepLoanWords(text) : text;
  }, [lang, words]);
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

void loadWorkerLang(readStoredLang());
