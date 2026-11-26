/* Server-side library logic. Deploy with:  firebase deploy --only functions,firestore:rules
   Needs the Blaze plan. The browser calls this one function; it is the only thing allowed to write items, fines and history
   (see firestore.server.rules), so late fees, loan limits and the activity log cannot be changed from the browser.
   Each title is one document: copies, loans { uid: {name, at, due} }, holds { uid: {name, ts} }, wait [ {uid, name} ]. */
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret, defineString } = require("firebase-functions/params");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const crypto = require("crypto");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

initializeApp();
const db = getFirestore();

// GCash online payments (PayMongo). One-time setup:
//   firebase functions:secrets:set PAYMONGO_SECRET            (your PayMongo secret key)
//   firebase functions:secrets:set PAYMONGO_WEBHOOK_SECRET    (signing secret of the webhook you create in the PayMongo dashboard)
//   PayMongo dashboard > Developers > Webhooks: point an "checkout_session.payment.paid" webhook at the URL of paymongoWebhook.
const PAYMONGO_SECRET = defineSecret("PAYMONGO_SECRET"), PAYMONGO_WEBHOOK = defineSecret("PAYMONGO_WEBHOOK_SECRET");
const REGION = "us-central1";            // keep in sync with FUNCTIONS_REGION in library-system.html
const REQUIRE_VERIFIED_EMAIL = false;
const ALLOW_RANDOMIZE = true;           // set to false to turn off the "Randomize copies" action on the server (keep in sync with ENABLE_RANDOMIZE in library-system.html)
const ALLOW_SIMULATION = false;          // demo only: true lets the page's Time simulator move the server clock too (anyone could then dodge fees)
const DAY = 864e5, UNDO_WINDOW = 10 * 60 * 1000;
const RULES = { Book:[14, 5] };   // [loan days, late fee per day]
const FINE_BLOCK = 0.01;                 // borrowing is blocked when a member has ANY unpaid fine (keep in sync with the page)
const MAX_RENEWALS = 1;                    // how many times a member can renew one loan (keep in sync with the page)
const LIBRARY_NAME = "Library System";
const RANGE = { Book:[1, 10] };   // random copy counts used by randomize_copies
const LOAN_LIMIT = { Member:3 };         // staff default to 10
const str = (v, max = 200) => { const t = String(v == null ? "" : v).trim(); return t.length <= max ? t : t.slice(0, max); };
const size = o => Object.keys(o || {}).length;
const mk = (code, type, title, creator, extra, topic, copies) => ({ code, type, title, creator, extra, topic, copies, loans:{}, holds:{}, wait:[], maint:false, arch:false });

exports.libraryAction = onCall({ region:REGION }, async req => {
  if (!req.auth) throw new HttpsError("unauthenticated", "Please log in.");
  if (REQUIRE_VERIFIED_EMAIL && req.auth.token.email_verified !== true) throw new HttpsError("permission-denied", "Verify your email first.");
  const uid = req.auth.uid, ps = await db.doc(`users/${uid}`).get();
  if (!ps.exists || ps.data().disabled) throw new HttpsError("permission-denied", "This account is not active.");
  const me = { uid, name:ps.data().name, role:ps.data().role }, staff = me.role === "Librarian" || me.role === "Admin";
  const p = req.data || {}, action = String(p.action || "");
  const now = Date.now() + (ALLOW_SIMULATION ? Math.min(365, Math.max(0, parseInt(p.sim_days, 10) || 0)) : 0) * DAY;
  const fail = m => { throw new HttpsError("failed-precondition", m); };
  const needStaff = () => { if (!staff) throw new HttpsError("permission-denied", "Staff only."); };
  const hist = (who, text, k, code) => ({ uid:who, text, k, code:code || "", ts:Date.now(), by:uid });
  const histRef = () => db.collection("history").doc();
  const codeOf = v => { const c = str(v, 100); if (!c || c.includes("/") || c === "." || c === "..") fail("Bad item ID."); return c; };
  const itemRef = c => db.collection("items").doc(c);
  const idOf = v => { const t = String(v || ""); if (!/^[A-Za-z0-9]{1,40}$/.test(t)) fail("Bad ID."); return t; };
  const dayUTC = ms => Math.floor(ms / DAY);
  const lateOf = due => due ? Math.max(0, dayUTC(now) - dayUTC(due)) : 0;   // calendar days after the due date (UTC)
  const read = async (tx, code) => {
    const s = await tx.get(itemRef(code)); if (!s.exists) fail("Item not found.");
    const i = s.data(); if (i.copies === undefined || i.loans === undefined) fail("This item uses the old format. Upgrade it first.");
    return { ...i, wait:i.wait || [] };
  };

  switch (action){
    case "borrow": {
      const code = codeOf(p.code);
      return db.runTransaction(async tx => {
        const i = await read(tx, code), used = size(i.loans) + size(i.holds);
        if (i.loans[uid]) fail("You already have a copy of this.");
        if (i.holds[uid]) fail("A copy is reserved for you. Use Pick up.");
        if (i.arch) fail("Item is archived."); if (i.maint) fail("Item is under maintenance.");
        const owed = await owedBy(tx, uid); if (owed >= FINE_BLOCK) fail(`You cannot borrow while you have unpaid fines. You owe ₱${owed.toFixed(2)}. Pay them to borrow again.`);
        if (used < i.copies && !i.wait.length){
          const max = LOAN_LIMIT[me.role] || 10;
          const mine = await tx.get(db.collection("items").where(`loans.${uid}.at`, ">", 0));
          if (mine.size >= max) fail(`Loan limit reached (${max} items).`);
          const days = RULES[i.type][0], h = histRef();
          tx.update(itemRef(code), { [`loans.${uid}`]: { name:me.name, at:now, due:now + days * DAY } });
          tx.set(h, hist(uid, `${me.name} borrowed "${i.title}"`, "borrow", code));
          return { message:`You borrowed "${i.title}". Due in ${days} days.`, history_id:h.id };
        }
        if (i.wait.some(w => w.uid === uid)) fail("You are already in the queue.");
        tx.update(itemRef(code), { wait:[...i.wait, { uid, name:me.name }] });
        tx.set(histRef(), hist(uid, `${me.name} joined the queue for "${i.title}"`, "queue", code));
        return { message:"All copies are out. You joined the queue." };
      });
    }
    case "return": case "undo_borrow": {
      const code = codeOf(p.code), silent = action === "undo_borrow", target = silent ? uid : str(p.target || uid, 128);
      return db.runTransaction(async tx => {
        const i = await read(tx, code), loan = i.loans[target];
        if (!loan) fail("Not borrowed.");
        if (target !== uid && !staff) fail("Not your loan.");
        let undoRef = null;
        if (silent){
          if (now - loan.at > UNDO_WINDOW) fail("Too late to undo. Return the item instead.");
          if (p.history_id){
            undoRef = db.collection("history").doc(idOf(p.history_id)); const h = await tx.get(undoRef);
            if (!h.exists || h.data().by !== uid || h.data().code !== code || h.data().k !== "borrow") fail("Nothing to undo.");
          }
        }
        const late = silent ? 0 : lateOf(loan.due), fee = late * RULES[i.type][1];
        const upd = { [`loans.${target}`]: FieldValue.delete() };
        if (fee) tx.set(db.collection("fines").doc(), { uid:target, name:loan.name, code, title:i.title, days:late, amount:fee, paid:false, ts:Date.now(), by:uid });
        if (!silent) tx.set(histRef(), hist(target, `${loan.name} returned "${i.title}"` + (late ? ` (${late} day${late > 1 ? "s" : ""} late, fine ₱${fee.toFixed(2)})` : ""), "return", code));
        let msg = silent ? "" : `Returned "${i.title}". ` + (late ? `${late} day${late > 1 ? "s" : ""} late, fine ₱${fee.toFixed(2)}.` : "On time, no fine.");
        if (i.wait.length){
          const nx = i.wait[0]; upd[`holds.${nx.uid}`] = { name:nx.name, ts:now }; upd.wait = i.wait.slice(1);
          tx.set(histRef(), hist(nx.uid, `A copy of "${i.title}" is on hold for ${nx.name}`, "hold", code)); msg += ` Reserved for ${nx.name}.`;
        }
        tx.update(itemRef(code), upd);
        if (undoRef) tx.delete(undoRef);
        return { message:msg.trim() };
      });
    }
    case "pickup": {
      const code = codeOf(p.code), target = str(p.target || uid, 128);
      return db.runTransaction(async tx => {
        const i = await read(tx, code), h = i.holds[target]; if (!h) fail("No reserved copy for this member.");
        const owed = await owedBy(tx, target); if (owed >= FINE_BLOCK) fail(`Pickup is blocked: ₱${owed.toFixed(2)} in unpaid fines. Pay them first.`);
        if (target !== uid && !staff) fail("This reservation is not yours.");
        const days = RULES[i.type][0];
        tx.update(itemRef(code), { [`holds.${target}`]: FieldValue.delete(), [`loans.${target}`]: { name:h.name, at:now, due:now + days * DAY } });
        tx.set(histRef(), hist(target, `${h.name} picked up "${i.title}"`, "borrow", code));
        return { message:`Pickup approved for ${h.name}. Due in ${days} days.` };
      });
    }
    case "report_loss": {
      needStaff(); const code = codeOf(p.code), target = str(p.target, 128), kind = String(p.kind);
      if (!target) fail("Choose a member.");
      if (!["lost", "unusable", "damaged"].includes(kind)) fail("Choose what happened to the item.");
      const amount = Math.round((+p.amount || 0) * 100) / 100; if (!(amount >= 0 && amount <= 100000)) fail("Enter a valid fee.");
      const note = str(p.note, 200);
      return db.runTransaction(async tx => {
        const i = await read(tx, code), loan = i.loans[target];
        if (!loan) fail("This member does not have a copy of this item.");
        const late = p.withLate ? lateOf(loan.due) : 0, lateFee = late * RULES[i.type][1], retire = kind !== "damaged", word = kind === "lost" ? "lost" : "damaged";
        const upd = { [`loans.${target}`]: FieldValue.delete() };
        if (amount > 0) tx.set(db.collection("fines").doc(), { uid:target, name:loan.name, code, title:i.title, days:0, amount, paid:false, ts:Date.now(), by:uid, kind:word, note:note || (kind === "unusable" ? "Damaged, cannot be used again" : "") });
        if (lateFee) tx.set(db.collection("fines").doc(), { uid:target, name:loan.name, code, title:i.title, days:late, amount:lateFee, paid:false, ts:Date.now(), by:uid });
        const total = amount + lateFee;
        let msg = `Recorded: "${i.title}" ${kind === "lost" ? "lost by" : kind === "unusable" ? "damaged beyond use by" : "damaged by"} ${loan.name}. ` + (total ? `Charged ₱${total.toFixed(2)}.` : "No fee charged.");
        if (retire){
          if (i.copies > 1){ upd.copies = i.copies - 1; msg += " One copy was removed from the catalog."; }
          else { upd.arch = true; msg += " That was the last copy, so the title is now archived."; }
          upd.lost = (i.lost || 0) + 1;
        } else if (i.wait.length){
          const nx = i.wait[0]; upd[`holds.${nx.uid}`] = { name:nx.name, ts:now }; upd.wait = i.wait.slice(1);
          tx.set(histRef(), hist(nx.uid, `A copy of "${i.title}" is on hold for ${nx.name}`, "hold", code)); msg += ` Reserved for ${nx.name}.`;
        }
        tx.update(itemRef(code), upd);
        tx.set(histRef(), hist(target, `${loan.name}'s copy of "${i.title}" was recorded as ${kind === "lost" ? "lost" : kind === "unusable" ? "damaged and removed" : "damaged"}` + (total ? ` (fee ₱${total.toFixed(2)})` : "") + (note ? `: ${note}` : ""), word, code));
        return { message:msg };
      });
    }
    case "renew": {
      const code = codeOf(p.code), target = str(p.target || uid, 128);
      return db.runTransaction(async tx => {
        const i = await read(tx, code), loan = i.loans[target];
        if (!loan) fail("Not borrowed.");
        if (target !== uid && !staff) fail("Not your loan.");
        if ((loan.renewals || 0) >= MAX_RENEWALS) fail("This book was already renewed. Please return it by the due date.");
        if (lateOf(loan.due)) fail("This book is overdue. Please return it.");
        if (i.wait.length) fail("Other members are waiting for this book.");
        const owed = await owedBy(tx, target); if (owed >= FINE_BLOCK) fail(`Renewing is paused: ₱${owed.toFixed(2)} in unpaid fines.`);
        const cs = await tx.get(db.doc("settings/library")), cfg = cs.exists ? cs.data() : {};
        const wk = Array.isArray(cfg.closedWeekdays) ? cfg.closedWeekdays : [], dates = Array.isArray(cfg.closedDates) ? cfg.closedDates : [];
        const closed = ms => { const d = new Date(ms + PH_OFFSET); return wk.includes(d.getUTCDay()) || dates.some(x => x && x.d === d.toISOString().slice(0, 10)); };   // closed days, judged in Philippine time
        let due = loan.due + RULES[i.type][0] * DAY; for (let k = 0; k < 120 && closed(due); k++) due += DAY;
        tx.update(itemRef(code), { [`loans.${target}`]: { ...loan, due, renewals:(loan.renewals || 0) + 1 } });
        const shown = new Date(due + PH_OFFSET).toLocaleDateString("en-US", { month:"short", day:"numeric", year:"numeric", timeZone:"UTC" });
        tx.set(histRef(), hist(target, `${loan.name} renewed "${i.title}" (now due ${shown})`, "renew", code));
        return { message:`Renewed "${i.title}". New due date: ${shown}.` };
      });
    }
    case "waive_fine": {
      needStaff(); const fref = db.collection("fines").doc(idOf(p.id));
      const reason = str(p.reason, 200); if (reason.length < 3) fail("Please give a reason.");
      const keep = Math.round((+p.keep || 0) * 100) / 100;
      return db.runTransaction(async tx => {
        const s = await tx.get(fref); if (!s.exists || s.data().paid) fail("That fine was not found or is already settled.");
        const f = s.data(); if (!(keep >= 0 && keep < f.amount)) fail(`Enter an amount from 0 up to less than ₱${(+f.amount).toFixed(2)}.`);
        const at = Date.now();
        if (keep === 0) tx.update(fref, { paid:true, method:"waived", paidAt:at, paidBy:uid, reason });
        else tx.update(fref, { amount:keep, origAmount:f.origAmount || f.amount, reason, adjBy:uid, adjAt:at });
        tx.set(histRef(), hist(f.uid, keep === 0 ? `${me.name} waived a ₱${(+f.amount).toFixed(2)} fine for "${f.title}" (${reason})` : `${me.name} reduced a fine for "${f.title}" from ₱${(+f.amount).toFixed(2)} to ₱${keep.toFixed(2)} (${reason})`, "waive", f.code || ""));
        return { message: keep === 0 ? `Waived ₱${(+f.amount).toFixed(2)}.` : `Fine reduced to ₱${keep.toFixed(2)}.` };
      });
    }
    case "import_books": {
      needStaff(); const list = Array.isArray(p.rows) ? p.rows : [];
      if (!list.length || list.length > 2000) fail("Nothing to import (up to 2,000 rows at a time).");
      const seen = new Set(), recs = [];
      list.forEach(r => {   // every row is checked again here; the browser's own checks are not trusted
        if (!r || typeof r !== "object") return;
        const code = str(r.code, 100), title = str(r.title), creator = str(r.creator), copies = r.copies === undefined || r.copies === "" ? 1 : Math.floor(+r.copies);
        if (!code || !title || !creator || code.includes("/") || code === "." || code === ".." || !(copies >= 1 && copies <= 500) || seen.has(code)) return;
        seen.add(code); const rec = mk(code, "Book", title, creator, str(r.extra, 50) || "-", str(r.topic, 60) || "General", copies); if (str(r.summary, 1500)) rec.summary = str(r.summary, 1500); recs.push(rec);
      });
      if (!recs.length) fail("Nothing to import.");
      let added = 0;
      for (let k = 0; k < recs.length; k += 300){
        const chunk = recs.slice(k, k + 300), have = await db.getAll(...chunk.map(r => itemRef(r.code))), b = db.batch();
        chunk.forEach((r, n) => { if (have[n].exists) return; b.set(itemRef(r.code), r); added++; });
        await b.commit();
      }
      if (!added) fail("Every item ID in the file is already in the catalog.");
      await histRef().set(hist(uid, `${me.name} imported ${added} book${added > 1 ? "s" : ""} from a file`, "inv", ""));
      return { message:`Imported ${added} book${added > 1 ? "s" : ""}.` + (added < list.length ? ` ${list.length - added} skipped (duplicates or invalid).` : "") };
    }
    case "set_copies": {
      needStaff(); const code = codeOf(p.code), count = Math.floor(+p.copies);
      if (!(count >= 1 && count <= 500)) fail("Copies must be between 1 and 500.");
      return db.runTransaction(async tx => {
        const i = await read(tx, code), used = size(i.loans) + size(i.holds);
        if (count < used) fail(`${used} copies are on loan or reserved. Return them first.`);
        const upd = { copies:count };
        if (count > i.copies && i.wait.length){
          const take = Math.min(count - used, i.wait.length);
          i.wait.slice(0, take).forEach(w => { upd[`holds.${w.uid}`] = { name:w.name, ts:now }; tx.set(histRef(), hist(w.uid, `A copy of "${i.title}" is on hold for ${w.name}`, "hold", code)); });
          upd.wait = i.wait.slice(take);
        }
        tx.update(itemRef(code), upd); tx.set(histRef(), hist(uid, `${me.name} set "${i.title}" to ${count} copies`, "inv", code));
        return { message:`"${i.title}" now has ${count} copies.` };
      });
    }
    case "set_status": {
      needStaff(); const code = codeOf(p.code), st = String(p.status);
      return db.runTransaction(async tx => {
        const i = await read(tx, code), upd = {};
        if ((st === "maint" || st === "arch") && (size(i.loans) || size(i.holds))) fail("Some copies are on loan or reserved.");
        if (st === "maint") upd.maint = true; else if (st === "ok") upd.maint = false; else if (st === "arch") upd.arch = true; else if (st === "unarch") upd.arch = false; else fail("Bad status.");
        tx.update(itemRef(code), upd); tx.set(histRef(), hist(uid, `${me.name} set "${i.title}" to ${st}`, "inv", code));
        return { message:"Updated." };
      });
    }
    case "pay_fine": {
      needStaff(); const fref = db.collection("fines").doc(idOf(p.id)), f = await fref.get();
      if (!f.exists) fail("Fine not found."); if (f.data().paid) fail("This fine is already paid.");
      const method = p.method === "gcash" ? "gcash" : "cash";
      await fref.update({ paid:true, method, ref:str(p.ref, 40), paidAt:Date.now(), paidBy:uid });
      return { message:"Payment recorded." };
    }
    case "add_item": {
      needStaff(); const code = codeOf(p.code), type = String(p.type), copies = Math.floor(+p.copies || 1);
      if (!RULES[type]) fail("Bad item type.");
      if (!(copies >= 1 && copies <= 500)) fail("Copies must be between 1 and 500.");
      const title = str(p.title), creator = str(p.creator), extra = str(p.extra, 50);
      if (!title || !creator || !extra) fail("Please fill in every field.");
      return db.runTransaction(async tx => {
        if ((await tx.get(itemRef(code))).exists) fail("Item ID already exists.");
        const h = histRef();
        const rec = mk(code, type, title, creator, extra, str(p.topic, 60) || "General", copies); if (str(p.summary, 1500)) rec.summary = str(p.summary, 1500);
        tx.set(itemRef(code), rec);
        tx.set(h, hist(uid, `${me.name} added ${type} "${title}" (${copies} cop${copies > 1 ? "ies" : "y"})`, "inv", code));
        return { history_id:h.id };
      });
    }
    case "delete_item": {
      needStaff(); const code = codeOf(p.code);
      return db.runTransaction(async tx => {
        const s = await tx.get(itemRef(code)); if (!s.exists) fail("Item not found.");
        let undoRef = null;
        if (p.history_id){ undoRef = db.collection("history").doc(idOf(p.history_id)); const h = await tx.get(undoRef); if (!h.exists || h.data().by !== uid) undoRef = null; }
        tx.delete(itemRef(code));
        if (undoRef) tx.delete(undoRef); else tx.set(histRef(), hist(uid, `${me.name} removed "${s.data().title}"`, "inv", code));
        return {};
      });
    }
    case "set_details": {
      needStaff(); const code = codeOf(p.code), summary = str(p.summary, 1500);
      const ref = itemRef(code); if (!(await ref.get()).exists) fail("Item not found.");
      await ref.update({ summary });
      return { message:"Summary saved." };
    }
    case "test_sms": {
      const u = ps.data(), n = phone09(u.phone), last = u.smsTestAt || 0;
      if (!SEMAPHORE_KEY.value()) fail("Text messages are not set up yet. Add SEMAPHORE_API_KEY to functions/.env and deploy.");
      if (!n) fail("Save a valid mobile number first (like 0917 123 4567).");
      if (Date.now() - last < 5 * 60e3) fail("A test text was sent a moment ago. Please wait a few minutes.");
      const r = await sendSms(n, `${LIBRARY_NAME}: this is a test message. You will get due date and overdue reminders on this number.`);
      if (!r.ok) fail("The text could not be sent: " + r.err);
      await db.doc(`users/${uid}`).update({ smsTestAt:Date.now() });
      return { message:`Test text sent to ${n}.` };
    }
    case "send_reminders": {
      if (me.role !== "Admin") throw new HttpsError("permission-denied", "Admin only.");
      const r = await runReminders(), bits = [];
      if (r.email) bits.push(`${r.email} email${r.email > 1 ? "s" : ""}`);
      if (r.sms) bits.push(`${r.sms} text message${r.sms > 1 ? "s" : ""}`);
      let msg = bits.length ? `Sent ${bits.join(" and ")}.` : "No reminders are due right now.";
      if (r.noKey) msg += ` ${r.noKey} member${r.noKey > 1 ? "s want" : " wants"} texts, but SMS is not set up (add SEMAPHORE_API_KEY).`;
      if (r.noPhone) msg += ` ${r.noPhone} member${r.noPhone > 1 ? "s have" : " has"} texts on but no valid mobile number.`;
      if (r.failed) msg += ` ${r.failed} could not be sent (see the function logs).`;
      return { message:msg };
    }
    case "randomize_copies": {
      needStaff(); if (!ALLOW_RANDOMIZE) fail("Randomize copies is turned off."); const snap = await db.collection("items").get(); if (snap.empty) fail("No titles to update.");
      const b = db.batch(); let count = 0;
      snap.docs.forEach(d => {
        const i = d.data(); if (i.copies === undefined || i.loans === undefined || (i.wait || []).length || !RANGE[i.type]) return;
        const [lo, hi] = RANGE[i.type], c = Math.max(size(i.loans) + size(i.holds), lo + Math.floor(Math.random() * (hi - lo + 1)));
        if (c !== i.copies){ b.update(d.ref, { copies:c }); count++; }
      });
      b.set(histRef(), hist(uid, `${me.name} randomized the copy counts of ${count} titles`, "inv", "")); await b.commit();
      return { message:`Updated the number of copies for ${count} titles.` };
    }
    case "seed_catalog": {
      needStaff(); const list = Array.isArray(p.items) ? p.items : [];
      if (!list.length || list.length > 100) fail("Nothing to load.");
      if (!(await db.collection("items").where("type", "==", "Book").limit(1).get()).empty) fail("The catalog already has items.");
      const b = db.batch(); let count = 0;
      list.forEach(a => {
        if (!Array.isArray(a) || !RULES[a[1]]) return;
        const code = codeOf(a[0]), copies = Math.min(500, Math.max(1, Math.floor(+a[6]) || 1));
        b.set(itemRef(code), mk(code, a[1], str(a[2]), str(a[3]), str(a[4], 50), str(a[5], 60) || "General", copies)); count++;
      });
      if (!count) fail("Nothing to load.");
      b.set(histRef(), hist(uid, `${me.name} loaded the sample catalog`, "inv", "")); await b.commit();
      return { message:`Loaded ${count} sample titles.` };
    }
  }
  throw new HttpsError("invalid-argument", "Unknown action.");
});

/* Member pays all of their unpaid fines with GCash. The amount is calculated here from the database, never taken from the browser. */
exports.createGcashPayment = onCall({ region:REGION, secrets:[PAYMONGO_SECRET] }, async req => {
  if (!req.auth) throw new HttpsError("unauthenticated", "Please log in.");
  const uid = req.auth.uid, ps = await db.doc(`users/${uid}`).get();
  if (!ps.exists || ps.data().disabled) throw new HttpsError("permission-denied", "This account is not active.");
  const back = String((req.data || {}).return_url || "");
  if (!/^https?:\/\/[^\s]{1,300}$/.test(back)) throw new HttpsError("invalid-argument", "Bad return address.");
  const snap = await db.collection("fines").where("uid", "==", uid).where("paid", "==", false).get();
  const fines = snap.docs.slice(0, 30);
  if (!fines.length) throw new HttpsError("failed-precondition", "You have no unpaid fines.");
  const centavos = fines.reduce((t, d) => t + Math.round(d.data().amount * 100), 0);
  const res = await fetch("https://api.paymongo.com/v1/checkout_sessions", {
    method:"POST",
    headers:{ accept:"application/json", "content-type":"application/json", authorization:"Basic " + Buffer.from(PAYMONGO_SECRET.value() + ":").toString("base64") },
    body:JSON.stringify({ data:{ attributes:{
      line_items:[{ currency:"PHP", amount:centavos, name:"Library late fees", quantity:1 }],
      payment_method_types:["gcash"], description:"Library late fees",
      success_url:back + (back.includes("?") ? "&" : "?") + "paid=1", cancel_url:back,
      metadata:{ uid, fine_ids:fines.map(d => d.id).join(",") }
    } } })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.data) { console.error("PayMongo error", res.status, JSON.stringify(body)); throw new HttpsError("internal", "Could not start the GCash payment."); }
  return { url:body.data.attributes.checkout_url };
});

/* PayMongo calls this when a checkout is paid. It checks the signature, then marks the fines paid. */
exports.paymongoWebhook = onRequest({ region:REGION, secrets:[PAYMONGO_WEBHOOK] }, async (req, res) => {
  try {
    const parts = Object.fromEntries(String(req.get("Paymongo-Signature") || "").split(",").map(x => { const i = x.indexOf("="); return [x.slice(0, i), x.slice(i + 1)]; }));
    const given = parts.li || parts.te || "";
    const want = crypto.createHmac("sha256", PAYMONGO_WEBHOOK.value()).update(`${parts.t}.${req.rawBody.toString("utf8")}`).digest("hex");
    if (given.length !== want.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want))) return res.status(401).send("bad signature");
    const ev = req.body && req.body.data && req.body.data.attributes;
    if (ev && ev.type === "checkout_session.payment.paid") {
      const session = ev.data, meta = (session.attributes && session.attributes.metadata) || {};
      const ids = String(meta.fine_ids || "").split(",").filter(id => /^[A-Za-z0-9]{1,40}$/.test(id));
      const pay = session.attributes.payments && session.attributes.payments[0];
      const reference = str((pay && pay.id) || session.id, 40), batch = db.batch();
      for (const id of ids) {
        const r = db.collection("fines").doc(id), f = await r.get();
        if (f.exists && !f.data().paid && f.data().uid === meta.uid) batch.update(r, { paid:true, method:"gcash", ref:reference, paidAt:Date.now(), paidBy:"paymongo" });
      }
      await batch.commit();
    }
    res.status(200).send("ok");
  } catch (e) { console.error(e); res.status(500).send("error"); }
});

/* Total of a member's unpaid fines, read inside a transaction. */
async function owedBy(tx, who) {
  const s = await tx.get(db.collection("fines").where("uid", "==", who).where("paid", "==", false));
  return s.docs.reduce((t, d) => t + (+d.data().amount || 0), 0);
}

/* ===== Reminders: email and SMS =====
   Email: install the "Trigger Email from Firestore" extension and point it at the collection "mail" (it sends through your SMTP account).
   SMS:   uses Semaphore (semaphore.co, Philippine numbers). Put SEMAPHORE_API_KEY=your-key in functions/.env (and SEMAPHORE_SENDER=YourSenderName if you have an approved sender name), then deploy.
   Members choose email and/or SMS and their mobile number in the page (My account > Reminders).
   Every morning at 8:00 (Philippine time) each borrower gets, on each channel they turned on:
     - a warning 5 days before the due date (1 day before for short loans such as DVDs),
     - a reminder on the due date,
     - an overdue notice every morning while the item is still out (change OVERDUE_EVERY to space them out). */
const SEMAPHORE_KEY = defineString("SEMAPHORE_API_KEY", { default:"" }), SEMAPHORE_SENDER = defineString("SEMAPHORE_SENDER", { default:"" });
const REMIND_DAYS = 5, OVERDUE_EVERY = 1, PH_OFFSET = 8 * 3600e3;   // OVERDUE_EVERY: 1 = an overdue notice every day, 3 = every third day
const phDay = ms => Math.floor((ms + PH_OFFSET) / DAY);
const dateText = ms => new Date(ms).toLocaleDateString("en-PH", { month:"short", day:"numeric", timeZone:"Asia/Manila" });
const phone09 = v => { const t = String(v || "").replace(/[\s()-]/g, ""), n = t.startsWith("+63") ? "0" + t.slice(3) : t.startsWith("63") ? "0" + t.slice(2) : t; return /^09\d{9}$/.test(n) ? n : ""; };
const short = (t, n) => { t = String(t); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

async function sendSms(number, message) {
  try {
    const p = { apikey:SEMAPHORE_KEY.value(), number, message };
    if (SEMAPHORE_SENDER.value()) p.sendername = SEMAPHORE_SENDER.value();
    const res = await fetch("https://api.semaphore.co/api/v4/messages", { method:"POST", headers:{ "content-type":"application/x-www-form-urlencoded" }, body:new URLSearchParams(p).toString() });
    const body = await res.text();
    if (!res.ok) { console.error("sms", res.status, body); return { ok:false, err:`Semaphore replied ${res.status}` }; }
    return { ok:true };
  } catch (e) { console.error("sms", e); return { ok:false, err:String(e.message || e) }; }
}

async function runReminders() {
  const today = phDay(Date.now());
  const [items, users] = await Promise.all([db.collection("items").get(), db.collection("users").get()]);
  const people = new Map(users.docs.map(d => [d.id, d.data()]));
  const smsOn = !!SEMAPHORE_KEY.value(), r = { email:0, sms:0, noKey:0, noPhone:0, failed:0 };
  for (const d of items.docs) {
    const it = d.data(), upd = {};
    for (const [uid, loan] of Object.entries(it.loans || {})) {
      if (!loan || !loan.due) continue;
      const left = phDay(loan.due) - today, late = Math.max(0, -left), loanDays = Math.max(1, Math.round((loan.due - (loan.at || loan.due)) / DAY));
      let key = null;
      if (late >= 1 && (late - 1) % OVERDUE_EVERY === 0) key = `late${late}`;              // overdue notices
      else if (left === 0) key = "due";
      else if (left > 0 && left <= (loanDays > REMIND_DAYS ? REMIND_DAYS : 1)) key = "soon";
      if (!key) continue;
      const u = people.get(uid); if (!u || u.disabled) continue;
      const n = u.notify || {}, mail = n.email !== false && !!u.email && loan.remE !== key, wantSms = n.sms === true && loan.remS !== key, phone = phone09(u.phone);
      if (!mail && !wantSms) continue;
      const first = String(u.name || "").split(" ")[0] || "there", title = it.title, due = dateText(loan.due), fee = late * ((RULES[it.type] || [0, 0])[1]);
      const subject = key === "soon" ? `Reminder: "${title}" is due ${due}` : key === "due" ? `Due today: "${title}"` : `Overdue: "${title}"`;
      const body = key === "soon" ? `"${title}" is due on ${due} (${left} day${left > 1 ? "s" : ""} left). Please return it on time to avoid late fees.`
        : key === "due" ? `"${title}" is due today (${due}). Please return it today to avoid late fees.`
        : `"${title}" is ${late} day${late > 1 ? "s" : ""} overdue. Late fee so far: ₱${fee.toFixed(2)}. Please return it as soon as you can.`;
      const text = key === "soon" ? `"${short(title, 40)}" is due ${due} (${left} day${left > 1 ? "s" : ""} left). Please return it on time.`      // texts use plain "PHP" so they stay in the cheaper 160-character size
        : key === "due" ? `"${short(title, 40)}" is due today. Please return it today to avoid fines.`
        : `OVERDUE: "${short(title, 40)}" is ${late} day${late > 1 ? "s" : ""} late. Fine so far PHP ${fee.toFixed(2)}. Please return it now.`;
      if (mail) {
        try { await db.collection("mail").add({ to:u.email, message:{ subject:`${LIBRARY_NAME}: ${subject}`, text:`Hi ${first},\n\n${body}\n\nThank you,\n${LIBRARY_NAME} Team` } }); upd[`loans.${uid}.remE`] = key; r.email++; }
        catch (e) { console.error("email", e); r.failed++; }
      }
      if (wantSms) {
        if (!smsOn) r.noKey++;
        else if (!phone) r.noPhone++;
        else { const s = await sendSms(phone, `${LIBRARY_NAME}: ${text}`); if (s.ok) { upd[`loans.${uid}.remS`] = key; r.sms++; } else r.failed++; }
      }
    }
    if (Object.keys(upd).length) await d.ref.update(upd);
  }
  return r;
}

exports.dailyReminders = onSchedule({ schedule:"every day 08:00", timeZone:"Asia/Manila", region:REGION }, async () => {
  console.log("Reminders sent", JSON.stringify(await runReminders()));
});