/**
 * WiNDS Lab Research Tracking — backend for the GitHub Pages site.
 *
 * Stores everything in a Google Sheet in YOUR Google Drive ("WiNDS Lab Research Tracking — data").
 * The website (on GitHub Pages) talks to this script; students never need Google accounts.
 *
 * One-time setup (details in README.md):
 *   1. Paste this file into a new Apps Script project (script.google.com).
 *   2. Run  init  once (Run ▶). Approve access. The log shows your SETUP KEY.
 *   3. Deploy → New deployment → Web app → Execute as: Me, Who has access: Anyone → copy the URL.
 *   4. Put that URL in assets/config.js on the website.
 *
 * Forgot a password? Use "Forgot?" on the sign-in page: a reset link is emailed (data is kept).
 * Email notifications (feedback, meeting reminders, due dates): run  setupNotifications  once.
 * Last resort for the supervisor: run  newSetupKey  and do the supervisor sign-up again on the site.
 */

const DEFAULT_CLASS_CODE = "67890";
const SITE_URL = "https://winds-phd.github.io/";   // reset links in emails point here
const RESET_MINUTES = 60;                           // how long an emailed reset link works
const TZ = "Asia/Kolkata";                          // all dates and times on the site are Indian time
const MEETING_NOTICE_MIN = 17;                      // with a 5-minute check, the email lands about 15 minutes before
const DUE_REMINDER_HOUR = 9;                        // task due-date reminders go out from 9 AM the day before
const AUTO_REMARKS = ["Task assigned", "Assigned in meeting", "Paper added", "Marked as done", "Marked as not done by supervisor"];
const SESSION_DAYS = 14;
const HASH_ROUNDS = 1000;
const MAX_DOC_CHARS = 45000;           // a Google Sheets cell holds up to 50,000 characters
const SEGMENT = /^[A-Za-z0-9_.\-]{1,120}$/;

/* ================================================================ setup (run from the editor) */

function init() {
  const props = PropertiesService.getScriptProperties();
  let ss;
  const id = props.getProperty("SHEET_ID");
  if (id) ss = SpreadsheetApp.openById(id);
  else { ss = SpreadsheetApp.create("WiNDS Lab Research Tracking — data"); props.setProperty("SHEET_ID", ss.getId()); }
  ensureSheet_(ss, "users", ["login", "role", "name", "salt", "hash", "created"]);
  ensureSheet_(ss, "sessions", ["tokenHash", "login", "expires"]);
  ensureSheet_(ss, "docs", ["path", "parent", "data", "updated"]);
  const extra = ss.getSheetByName("Sheet1"); if (extra && ss.getSheets().length > 1) ss.deleteSheet(extra);
  if (!getDoc_("private/join")) putDoc_("private/join", { code: DEFAULT_CLASS_CODE, updatedAt: Date.now() });
  bumpRev_();
  if (!supervisorExists_() && !props.getProperty("SETUP_KEY")) props.setProperty("SETUP_KEY", randomCode_(10));
  Logger.log("Data sheet: " + ss.getUrl());
  if (!supervisorExists_()) Logger.log("SETUP KEY (needed once to create the supervisor account on the site): " + props.getProperty("SETUP_KEY"));
  else Logger.log("Supervisor account already exists. Run newSetupKey if you need to replace it.");
}

/** Replaces the supervisor login (e.g. forgotten password). All data is kept. */
function newSetupKey() {
  const props = PropertiesService.getScriptProperties();
  const sh = sheet_("users"), v = sh.getDataRange().getValues();
  for (let r = v.length - 1; r >= 1; r--) if (v[r][1] === "supervisor") sh.deleteRow(r + 1);
  usersChanged_();
  props.setProperty("SETUP_KEY", randomCode_(10));
  Logger.log("Supervisor login removed. Open the site and create it again with SETUP KEY: " + props.getProperty("SETUP_KEY"));
}

function ensureSheet_(ss, name, header) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) sh.appendRow(header);
  sh.getRange(1, 1, sh.getMaxRows(), header.length).setNumberFormat("@");   // keep everything as plain text
  sh.setFrozenRows(1);
}

/* ================================================================ web app entry points */

function doGet(e) {
  const cal = e && e.parameter && e.parameter.cal;
  if (cal) {   // a personal calendar feed (Google Calendar / iPhone / Outlook subscribe to this link)
    const login = PropertiesService.getScriptProperties().getProperty("CAL_" + String(cal).replace(/[^A-Za-z0-9]/g, ""));
    const u = login ? findUser_(login) : null;
    if (!u) return ContentService.createTextOutput("This calendar link is no longer valid. Get a new one on the site.");
    return ContentService.createTextOutput(buildIcs_(u)).setMimeType(ContentService.MimeType.ICAL);
  }
  return ContentService.createTextOutput("WiNDS Lab Research Tracking backend is running. Open the website to use it.");
}

function doPost(e) {
  let out;
  try {
    const req = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    out = Object.assign({ ok: true }, handle_(req));
  } catch (err) {
    if (err && err.apiCode) out = { ok: false, code: err.apiCode, error: err.message };
    else { console.error(err && err.stack || err); out = { ok: false, code: "internal", error: "Something went wrong on the server. Try again." }; }
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function fail_(code, message) { const e = new Error(message); e.apiCode = code; throw e; }

const WRITE_ACTIONS = { reportReply: 1, reviewComment: 1, reviewStatus: 1, resetWithToken: 1, setup: 1, register: 1, resetSecret: 1, set: 1, update: 1, delete: 1, add: 1, login: 1, logout: 1 };

function handle_(req) {
  const action = String(req.action || "");
  let lock = null;
  if (WRITE_ACTIONS[action]) { lock = LockService.getScriptLock(); lock.waitLock(25000); }
  try { return dispatch_(action, req); }
  finally { if (lock) { SpreadsheetApp.flush(); lock.releaseLock(); } }
}

function dispatch_(action, req) {
  switch (action) {
    case "status": return { setupNeeded: !supervisorExists_() };

    case "setup": {
      if (supervisorExists_()) fail_("already-exists", "A supervisor account already exists.");
      const key = PropertiesService.getScriptProperties().getProperty("SETUP_KEY");
      if (!key || String(req.setupKey || "").trim() !== key) fail_("permission-denied", "That setup key isn't right. It is shown in the Apps Script log after running init.");
      const email = String(req.email || "").trim().toLowerCase(), pw = String(req.password || "");
      if (email.indexOf("@") < 1 || pw.length < 8) fail_("invalid-argument", "Enter a valid email and a password of at least 8 characters.");
      createUser_(email, "supervisor", String(req.name || "Supervisor").trim().slice(0, 80), pw);
      PropertiesService.getScriptProperties().deleteProperty("SETUP_KEY");
      return newSession_(findUser_(email));
    }

    case "login": {
      const ident = String(req.id || "").trim(), secret = String(req.secret || "");
      const login = ident.indexOf("@") >= 0 ? ident.toLowerCase() : "student:" + admKey_(ident);
      if (tooMany_(login)) fail_("too-many-requests", "Too many attempts. Wait 10 minutes and try again.");
      const u = findUser_(login);
      if (!u || hashSecret_(secret, u.salt) !== u.hash) {
        noteFailure_(login);
        fail_("invalid-credential", "Those details don't match an account. Check your admission number (or email) and password.");
      }
      return newSession_(u);
    }

    case "logout": { if (req.token) endSession_(req.token); return {}; }

    case "me": return { user: publicUser_(requireUser_(req)) };

    case "register": {
      const adm = String(req.adm || "").trim(), key = admKey_(adm), name = String(req.name || "").trim().slice(0, 80);
      const login = "student:" + key;
      if (tooMany_("reg:" + key)) fail_("too-many-requests", "Too many attempts. Wait 10 minutes and try again.");
      const lab = getDoc_("private/join") || {};
      if (!lab.code || String(req.code || "").trim() !== String(lab.code)) { noteFailure_("reg:" + key); fail_("wrong-code", "That lab code isn't right. Ask your supervisor for the WiNDS Lab code."); }
      if (key.length < 3 || !SEGMENT.test(key)) fail_("invalid-argument", "Check your admission number.");
      if (String(req.secret || "").length < 6) fail_("invalid-argument", "Your password must be at least 6 characters.");
      if (!name) fail_("invalid-argument", "Enter your name.");
      const email = String(req.email || "").trim().toLowerCase().slice(0, 120);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail_("invalid-argument", "Enter a valid email address. It's used if you ever forget your password.");
      if (findUser_(login)) fail_("already-exists", "This admission number is already registered. Sign in, or ask your supervisor to reset your password.");
      createUser_(login, "student", name, String(req.secret));
      if (!getDoc_("students/" + key)) {
        putDoc_("students/" + key, {
          name: name, email: email, admissionNo: adm.toUpperCase().slice(0, 40), topic: String(req.topic || "").trim().slice(0, 200),
          year: String(req.year || "").slice(0, 4), stage: String(req.stage || "").slice(0, 60), createdAt: Date.now()
        });
        safely_(() => logActivity_({ actor: login, actorName: name, role: "student", student: key, scope: "student", tab: "",
          text: name + " joined the lab (" + (String(req.stage || "") || "PhD") + ", " + adm.toUpperCase() + ")" }));
        bumpRev_();
      }
      return newSession_(findUser_(login));
    }

    case "forgot": {
      // Always answer the same way, so nobody can find out which admission numbers or emails exist.
      const ident = String(req.id || "").trim();
      const login = ident.indexOf("@") >= 0 ? ident.toLowerCase() : "student:" + admKey_(ident);
      const u = findUser_(login);
      const cache = CacheService.getScriptCache(), rk = "m:" + login, sent = Number(cache.get(rk) || 0);
      if (u && sent < 3) {
        const to = u.role === "supervisor" ? u.login : String((getDoc_("students/" + login.slice(8)) || {}).email || "").trim();
        if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
          const token = Utilities.getUuid() + Utilities.getUuid();
          cache.put("r:" + sha_(token), login, RESET_MINUTES * 60);
          cache.put(rk, String(sent + 1), 3600);
          const link = SITE_URL + "reset.html?t=" + encodeURIComponent(token);
          const who = "password";
          MailApp.sendEmail({
            to: to, name: "WiNDS Lab Research Tracking",
            subject: "Reset your WiNDS Lab Research Tracking " + who,
            body: "Hello " + (u.name || "") + ",\n\nSomeone asked to reset the " + who + " for your WiNDS Lab Research Tracking account. Open this link within " + RESET_MINUTES + " minutes to choose a new one:\n\n" + link +
                  "\n\nYour tasks, papers and meetings are not affected.\nIf you didn't ask for this, ignore this email; nothing changes.",
            htmlBody: "<p>Hello " + escapeHtml_(u.name || "") + ",</p><p>Someone asked to reset the " + who + " for your <b>WiNDS Lab Research Tracking</b> account. Open this link within " + RESET_MINUTES + " minutes to choose a new one:</p>" +
                      "<p><a href=\"" + link + "\" style=\"display:inline-block;padding:10px 16px;background:#1f5f6b;color:#fff;border-radius:6px;text-decoration:none\">Choose a new " + who + "</a></p>" +
                      "<p>Your tasks, papers and meetings are not affected.<br>If you didn't ask for this, ignore this email; nothing changes.</p>"
          });
        }
      }
      return {};
    }

    case "resetWithToken": {
      const th = sha_(String(req.token || "")), cache = CacheService.getScriptCache();
      const login = req.token ? cache.get("r:" + th) : null;
      const u = login ? findUser_(login) : null;
      if (!u) fail_("expired", "This reset link has expired or was already used. Ask for a new one.");
      const secret = String(req.secret || ""), min = u.role === "supervisor" ? 8 : 6;
      if (secret.length < min) fail_("invalid-argument", "Choose at least " + min + " characters.");
      setSecret_(u.login, secret);
      cache.remove("r:" + th);   // a link works once
      return newSession_(findUser_(u.login));
    }

    case "resetSecret": {
      const u = requireUser_(req);
      if (u.role !== "supervisor") fail_("permission-denied", "Only the supervisor can reset passwords.");
      const secret = String(req.secret || "");
      if (secret.length < 6) fail_("invalid-argument", "The new password must be at least 6 characters.");
      const login = "student:" + admKey_(req.key);
      if (!findUser_(login)) fail_("not-found", "That student has no login yet. They can register on the registration page.");
      setSecret_(login, secret);
      return {};
    }

    case "upload": return uploadFile_(writer_(req), req);
    case "calFeed": return calFeed_(requireUser_(req), !!req.reset);
    case "reviewComment": return reviewComment_(writer_(req), req);
    case "reportReply": return reportReply_(writer_(req), req);
    case "reviewStatus": return reviewStatus_(writer_(req), req);
    case "file": return getFile_(requireUser_(req), req);

    case "sync": {
      const u = requireUser_(req);
      const rev = currentRev_();
      if (req.rev && req.rev === rev) return { unchanged: true, rev: rev };
      const docs = loadDocs_().list.filter(d => canSee_(u, d.path.split("/")));
      let activity = []; try { activity = readActivity_(u); } catch (e) { console.error(e); }
      return { rev: rev, docs: docs.map(d => ({ path: d.path, data: d.data })), activity: activity, lab: labDirectory_() };
    }

    case "get": {
      const u = requireUser_(req), segs = docPath_(req.path);
      if (!canSee_(u, segs)) fail_("permission-denied", "You don't have access to this record.");
      const d = getDoc_(segs.join("/"));
      return { exists: !!d, data: d || null };
    }

    case "set": case "update": {
      const u = writer_(req), segs = docPath_(req.path), path = segs.join("/");
      if (!canSee_(u, segs)) fail_("permission-denied", "You don't have access to this record.");
      let data = req.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) fail_("invalid-argument", "A record must be an object.");
      const cur = getDoc_(path), prevRev = currentRev_();
      if (u.role === "student" && segs[0] === "students" && segs[1] !== u.login.slice(8)) fail_("permission-denied", "Only the student who added this paper, or the supervisor, can change it.");
      if (u.role === "student" && segs[0] === "supervisor") fail_("permission-denied", "Only the supervisor can change the supervisor's papers.");
      if (segs[0] === "conferences" && u.role !== "supervisor" && cur && cur.createdBy !== u.login) fail_("permission-denied", "You can only change conference entries you added.");
      if (action === "update") { if (!cur) fail_("not-found", "That record no longer exists."); data = Object.assign({}, cur, data); }
      if (segs[0] === "reviews") { if (u.role !== "supervisor") fail_("permission-denied", "Use the review's own buttons to comment or submit."); data = checkReview_(data, cur); }
      if (segs[0] === "vault") { if (u.role !== "supervisor") fail_("permission-denied", "Only the supervisor can change the lab equipment list."); data = cleanVault_(data); }
      if (u.role === "student" && segs[0] === "students" && segs.length === 2) { ["status", "alumniSince"].forEach(k => { if (cur && cur[k] !== undefined) data[k] = cur[k]; else delete data[k]; }); }
      if (segs[0] === "students" && segs[2] === "reports" && segs.length === 4) data = cleanReport_(u, segs[3], cur, data);
      if (segs[0] === "students" && segs[2] === "goalreview" && segs.length === 4) { if (u.role === "student") data.supNote = cur ? cur.supNote || "" : ""; else data.studentNote = cur ? cur.studentNote || "" : (data.studentNote || ""); }
      if (segs[0] === "students" && segs[2] === "goals" && segs.length === 4) data = cleanGoal_(data);
      if (isLeave_(segs)) data = checkLeave_(u, cur, data);
      if ((segs[0] === "students" || segs[0] === "supervisor") && segs[2] === "papers" && segs.length === 4) data.coauthors = cleanCoauthors_(data.coauthors, segs[1]);
      if (segs[0] === "students" && segs[2] === "messages") fail_("permission-denied", "Messages can't be edited. Delete it and send a new one.");
      if (segs[0] === "groups") data = checkGroupWrite_(u, segs, data);
      if (segs[0] === "students" && segs[2] === "msgstate") data = Object.assign({}, cur || {}, u.role === "supervisor" ? { supSeen: Number(data.supSeen) || 0 } : { stuSeen: Number(data.stuSeen) || 0 });
      putDoc_(path, data); const rev = bumpRev_();
      if (isLeave_(segs)) safely_(() => notifyLeave_(segs[1], u, cur, data));
      if (u.role === "supervisor" && segs[0] === "students" && segs.length === 4 && (segs[2] === "tasks" || segs[2] === "papers")) safely_(() => notifyFeedback_(segs[1], segs[2], cur, data));
      safely_(() => logChange_(u, cur ? "update" : "add", segs, cur, data));
      return { prevRev: prevRev, rev: rev };
    }

    case "delete": {
      const u = writer_(req), segs = docPath_(req.path), path = segs.join("/");
      if (!canSee_(u, segs)) fail_("permission-denied", "You don't have access to this record.");
      if (u.role === "student" && segs[0] === "students" && segs.length === 2) fail_("permission-denied", "Only the supervisor can remove a student.");
      if (u.role === "student" && segs[0] === "students" && segs[2] === "tasks") fail_("permission-denied", "Only the supervisor can delete tasks.");
      if (u.role === "student" && segs[0] === "students" && segs[2] === "schedule") fail_("permission-denied", "Only the supervisor can cancel scheduled meetings.");
      if (u.role === "student" && segs[0] === "students" && segs[1] !== u.login.slice(8)) fail_("permission-denied", "Only the student who added this paper, or the supervisor, can delete it.");
      if (u.role === "student" && segs[0] === "supervisor") fail_("permission-denied", "Only the supervisor can delete the supervisor's papers.");
      if (u.role === "student" && segs[0] === "reviews") fail_("permission-denied", "Only the supervisor can remove a review.");
      if (u.role === "student" && segs[0] === "vault") fail_("permission-denied", "Only the supervisor can remove lab equipment.");
      if (u.role === "student" && segs[0] === "students" && (segs[2] === "reports" || segs[2] === "goalreview")) fail_("permission-denied", "Reports and semester reviews can be edited but not deleted.");
      if (segs[0] === "groups" && u.role !== "supervisor" && !(segs[2] === "messages" && segs.length === 4 && (getDoc_(path) || {}).createdBy === u.login))
        fail_("permission-denied", segs.length === 2 ? "Only the supervisor can delete a group." : "You can only delete your own messages.");
      if (u.role === "student" && isLeave_(segs)) fail_("permission-denied", "Leave records can't be deleted. Withdraw a pending request instead.");
      if (u.role === "student" && segs[0] === "students" && (segs[2] === "meetings" || segs[2] === "refs" || segs[2] === "messages") && segs.length === 4 && (getDoc_(path) || {}).createdBy && getDoc_(path).createdBy !== u.login)
        fail_("permission-denied", "Only the person who added this, or the supervisor, can delete it.");
      if (segs[0] === "conferences" && u.role !== "supervisor" && (getDoc_(path) || {}).createdBy !== u.login) fail_("permission-denied", "You can only remove conference entries you added.");
      const prevRev = currentRev_(), old = getDoc_(path);
      if (segs[2] === "messages" && segs.length === 4) safely_(() => trashFiles_(old));
      if (u.role === "supervisor" && segs.length === 2 && (segs[0] === "groups" || segs[0] === "students")) safely_(() => loadDocs_().list.filter(d => d.path.indexOf(path + "/messages/") === 0).forEach(d => trashFiles_(d.data)));
      deleteDoc_(path);
      if (segs[2] === "papers" && segs.length === 4) loadDocs_().list.filter(d => d.path.indexOf("reviews/") === 0 && d.data.paperPath === path).map(d => d.path).forEach(deleteDoc_);
      if (u.role === "supervisor" && segs.length === 2 && segs[0] === "students") loadDocs_().list.filter(d => d.path.indexOf("reviews/") === 0 && (d.data.reviewer === segs[1] || d.data.owner === segs[1])).map(d => d.path).forEach(deleteDoc_);
      safely_(() => logChange_(u, "delete", segs, old, null));
      if (u.role === "supervisor" && segs.length === 2 && segs[0] === "groups") deletePrefix_(path + "/");
      if (u.role === "supervisor" && segs.length === 2 && segs[0] === "students") {
        deletePrefix_(path + "/");
        deleteUser_("student:" + segs[1]);
      }
      return { prevRev: prevRev, rev: bumpRev_() };
    }

    case "add": {
      const u = writer_(req), segs = colPath_(req.path);
      if (!canSee_(u, segs)) fail_("permission-denied", "You don't have access to these records.");
      let data = req.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) fail_("invalid-argument", "A record must be an object.");
      if (segs[0] === "conferences") data.createdBy = u.login;
      if (segs[0] === "students" && segs[2] === "leaves" && segs.length === 3) data = checkLeave_(u, null, data);
      if (segs[0] === "students" && segs[2] === "messages" && segs.length === 3) {
        const text = String(data.text || "").trim(), files = cleanFiles_(data.files, segs.join("/"));
        if (!text && !files.length) fail_("invalid-argument", "The message is empty.");
        if (text.length > 4000) fail_("invalid-argument", "Keep a message under 4000 characters.");
        data = { text: text, files: files, createdAt: Date.now(), createdBy: u.login, byRole: u.role, byName: u.role === "supervisor" ? "Supervisor" : (u.name || "Student") };
      }
      if (segs[0] === "students" && segs[2] === "msgstate") fail_("invalid-argument", "Use set for read status.");
      if (segs[0] === "groups") data = checkGroupAdd_(u, segs, data);
      if (segs[0] === "reviews") { if (u.role !== "supervisor" || segs.length !== 1) fail_("permission-denied", "Only the supervisor can assign reviewers."); data = checkReview_(data, null); }
      if (segs[0] === "vault") { if (u.role !== "supervisor") fail_("permission-denied", "Only the supervisor can add lab equipment."); data = cleanVault_(data); }
      if (segs[0] === "students" && segs[2] === "goals" && segs.length === 3) {
        data = cleanGoal_(data);
        if (loadDocs_().list.filter(d => d.path.indexOf(segs.join("/") + "/") === 0 && d.data.sem === data.sem).length >= 5) fail_("invalid-argument", "A semester can have at most 5 goals. Tick off or remove one first.");
      }
      if ((segs[0] === "students" || segs[0] === "supervisor") && segs[2] === "papers" && segs.length === 3) data.coauthors = cleanCoauthors_(data.coauthors, segs[1]);   // record who added it, so only they (or the supervisor) can remove it
      const want = String(req.id || "");
      const id = SEGMENT.test(want) && want.length <= 40 ? want : Utilities.getUuid().replace(/-/g, "").slice(0, 20);
      if (getDoc_(segs.join("/") + "/" + id)) return { id: id, prevRev: currentRev_(), rev: currentRev_() };   // already saved: a repeated click or retry
      const prevRev = currentRev_();
      putDoc_(segs.join("/") + "/" + id, data); const rev = bumpRev_();
      if (u.role === "supervisor" && segs[0] === "students" && segs[2] === "meetings") safely_(() => notifyMeeting_(segs[1], data));
      if (segs[0] === "students" && segs[2] === "leaves") safely_(() => notifyLeave_(segs[1], u, null, data));
      safely_(() => logChange_(u, "add", segs.concat(id), null, data));
      return { id: id, prevRev: prevRev, rev: rev };
    }
  }
  fail_("invalid-argument", "Unknown action.");
}

/* ================================================================ access rules */

/** Supervisor: everything. Student: only students/<their admission key> and what's under it,
 *  plus the shared "conferences" list, which everyone in the group can read and add to. */
function canSee_(u, segs) {
  if (u.role === "supervisor") return true;
  if (segs[0] === "conferences") return true;
  if (segs[0] === "groups") return segs.length >= 2 && isMember_(segs[1], u.login.slice("student:".length));
  if (segs.length === 4 && segs[0] === "students" && segs[2] === "papers" && segs[1] !== u.login.slice(8)) return isCoauthor_(segs.join("/"), u.login.slice(8)) || isReviewer_(segs.join("/"), u.login.slice(8));
  if (segs.length === 4 && segs[0] === "supervisor" && segs[2] === "papers") return isCoauthor_(segs.join("/"), u.login.slice(8)) || isReviewer_(segs.join("/"), u.login.slice(8));   // read-only for lab co-authors and reviewers
  if (segs[0] === "vault") return !isAlumni_(u.login.slice(8));   // lab equipment list: current students can read it
  if (segs[0] === "reviews") { const r = segs.length === 2 ? getDoc_(segs.join("/")) : null, k = u.login.slice(8); return !!r && (r.reviewer === k || isPaperAuthor_(r, k)); }
  return segs.length >= 2 && segs[0] === "students" && segs[1] === u.login.slice("student:".length);
}
function splitPath_(p) {
  const segs = String(p || "").replace(/^\/+|\/+$/g, "").split("/");
  if (!segs.length || !segs.every(s => SEGMENT.test(s) && s !== "." && s !== "..")) fail_("invalid-argument", "Invalid path.");
  return segs;
}
function docPath_(p) { const s = splitPath_(p); if (s.length % 2) fail_("invalid-argument", "A record path needs an even number of parts."); return s; }
function colPath_(p) { const s = splitPath_(p); if (!(s.length % 2)) fail_("invalid-argument", "A list path needs an odd number of parts."); return s; }

/* ================================================================ storage: the "docs" sheet */

let DOCS_ = null, SS_ = null, SHEETS_ = {};
function sheet_(name) {
  if (SHEETS_[name]) return SHEETS_[name];
  if (!SS_) {
    const id = PropertiesService.getScriptProperties().getProperty("SHEET_ID");
    if (!id) fail_("not-set-up", "The backend isn't set up yet. Run init in the Apps Script editor.");
    SS_ = SpreadsheetApp.openById(id);
  }
  return (SHEETS_[name] = SS_.getSheetByName(name));
}
function loadDocs_() {
  if (DOCS_) return DOCS_;
  const v = sheet_("docs").getDataRange().getValues(), list = [], index = {};
  for (let r = 1; r < v.length; r++) {
    if (!v[r][0]) continue;
    let data; try { data = JSON.parse(v[r][2]); } catch (e) { continue; }
    const d = { path: String(v[r][0]), data: data, row: r + 1 };
    index[d.path] = d; list.push(d);
  }
  DOCS_ = { list: list, index: index };
  return DOCS_;
}
function getDoc_(path) { const d = loadDocs_().index[path]; return d ? d.data : null; }
function putDoc_(path, data) {
  const json = JSON.stringify(data);
  if (json.length > MAX_DOC_CHARS) fail_("invalid-argument", "That entry is too long to save. Shorten the text (for example the abstract or notes).");
  const sh = sheet_("docs"), parent = path.slice(0, path.lastIndexOf("/")), existing = loadDocs_().index[path];
  const row = [path, parent, json, new Date().toISOString()];
  if (existing) { sh.getRange(existing.row, 1, 1, 4).setValues([row]); existing.data = data; }
  else { sh.appendRow(row); DOCS_ = null; }
}
function deleteDoc_(path) {
  const d = loadDocs_().index[path];
  if (d) { sheet_("docs").deleteRow(d.row); DOCS_ = null; }
}
function deletePrefix_(prefix) {
  const rows = loadDocs_().list.filter(d => d.path.indexOf(prefix) === 0).map(d => d.row).sort((a, b) => b - a);
  const sh = sheet_("docs");
  rows.forEach(r => sh.deleteRow(r));
  DOCS_ = null;
}
function currentRev_() { return PropertiesService.getScriptProperties().getProperty("REV") || "0"; }
function bumpRev_() { const r = Date.now() + "-" + Math.floor(Math.random() * 1e6); PropertiesService.getScriptProperties().setProperty("REV", r); return r; }

/* ================================================================ accounts and sessions */

function admKey_(adm) { return String(adm || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""); }
function escapeHtml_(s) { return String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]); }
function hex_(bytes) { return bytes.map(b => ((b + 256) % 256).toString(16).padStart(2, "0")).join(""); }
function sha_(s) { return hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)); }
function hashSecret_(secret, salt) { let h = salt + ":" + secret; for (let i = 0; i < HASH_ROUNDS; i++) h = sha_(h + ":" + salt); return h; }
function randomCode_(n) { const a = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; let s = ""; for (let i = 0; i < n; i++) s += a[Math.floor(Math.random() * a.length)]; return s; }

let USERS_ = null;
function users_() {
  if (USERS_) return USERS_;
  const cache = CacheService.getScriptCache(), hit = cache.get("users");
  if (hit) { try { return (USERS_ = JSON.parse(hit)); } catch (e) { /* rebuild */ } }
  const v = sheet_("users").getDataRange().getValues(), out = [];
  for (let r = 1; r < v.length; r++) if (v[r][0]) out.push({ login: String(v[r][0]), role: v[r][1], name: v[r][2], salt: String(v[r][3]), hash: String(v[r][4]), row: r + 1 });
  const json = JSON.stringify(out);
  if (json.length < 90000) cache.put("users", json, 600);
  return (USERS_ = out);
}
function usersChanged_() { USERS_ = null; CacheService.getScriptCache().remove("users"); }
function findUser_(login) { return users_().filter(u => u.login === login)[0] || null; }
function supervisorExists_() { try { return users_().some(u => u.role === "supervisor"); } catch (e) { return false; } }
function createUser_(login, role, name, secret) {
  const salt = Utilities.getUuid().replace(/-/g, "");
  sheet_("users").appendRow([login, role, name, salt, hashSecret_(secret, salt), new Date().toISOString()]);
  usersChanged_();
}
function setSecret_(login, secret) {
  const u = findUser_(login), salt = Utilities.getUuid().replace(/-/g, "");
  sheet_("users").getRange(u.row, 4, 1, 2).setValues([[salt, hashSecret_(secret, salt)]]);
  usersChanged_();
  endSessionsFor_(login);
}
function deleteUser_(login) {
  const u = findUser_(login);
  if (u) { sheet_("users").deleteRow(u.row); usersChanged_(); }
  endSessionsFor_(login);
}
function publicUser_(u) {
  return { uid: u.login, role: u.role, key: u.role === "student" ? u.login.slice(8) : null, displayName: u.name || "", email: u.role === "supervisor" ? u.login : null };
}
function newSession_(u) {
  const token = Utilities.getUuid() + Utilities.getUuid();
  const expires = Date.now() + SESSION_DAYS * 864e5;
  const sh = sheet_("sessions");
  sh.appendRow([sha_(token), u.login, String(expires)]);
  cleanSessions_(sh);
  return { token: token, user: publicUser_(u) };
}
function cleanSessions_(sh) {
  const v = sh.getDataRange().getValues(), now = Date.now();
  for (let r = v.length - 1; r >= 1; r--) if (Number(v[r][2]) < now) sh.deleteRow(r + 1);
}
function requireUser_(req) {
  const token = String(req.token || "");
  if (!token) fail_("unauthenticated", "Please sign in again.");
  const th = sha_(token), cache = CacheService.getScriptCache();
  let login = cache.get("s:" + th);
  if (!login) {
    const v = sheet_("sessions").getDataRange().getValues(), now = Date.now();
    for (let r = 1; r < v.length; r++) if (v[r][0] === th && Number(v[r][2]) > now) { login = String(v[r][1]); break; }
    if (login) cache.put("s:" + th, login, 1800);
  }
  const u = login ? findUser_(login) : null;
  if (!u) fail_("unauthenticated", "Please sign in again.");
  return u;
}
function endSession_(token) {
  const th = sha_(token), sh = sheet_("sessions"), v = sh.getDataRange().getValues();
  for (let r = v.length - 1; r >= 1; r--) if (v[r][0] === th) sh.deleteRow(r + 1);
  CacheService.getScriptCache().remove("s:" + th);
}
function endSessionsFor_(login) {
  const sh = sheet_("sessions"), v = sh.getDataRange().getValues(), cache = CacheService.getScriptCache();
  for (let r = v.length - 1; r >= 1; r--) if (v[r][1] === login) { cache.remove("s:" + v[r][0]); sh.deleteRow(r + 1); }
}

/* ================================================================ brute-force guard */

function tooMany_(id) { return Number(CacheService.getScriptCache().get("f:" + id) || 0) >= 10; }
function noteFailure_(id) { const c = CacheService.getScriptCache(), k = "f:" + id; c.put(k, String(Number(c.get(k) || 0) + 1), 600); }


/* ================================================================ email notifications
 *  • Feedback: sent the moment the supervisor saves a remark on a task or paper, or logs a meeting.
 *  • Meetings: one email about 15 minutes before each scheduled meeting (students and supervisor).
 *  • Due dates: one email the day before a task is due (from 9 AM), to whoever the task belongs to.
 *  Emails go to students' recovery emails and to the supervisor's sign-in email.
 *  Switch on the timed part once by running  setupNotifications  in the editor.
 */

function setupNotifications() {
  ScriptApp.getProjectTriggers().forEach(t => { if (t.getHandlerFunction() === "sendScheduledEmails") ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger("sendScheduledEmails").timeBased().everyMinutes(5).create();
  Logger.log("Notifications are on: meeting reminders and task due-date reminders are checked every 5 minutes.");
  Logger.log("Emails left today on this account: " + MailApp.getRemainingDailyQuota());
}

/** Sends a test email to the supervisor, to check that emails arrive (look in spam the first time). */
function sendTestEmail() {
  const to = supervisorEmail_();
  if (!to) { Logger.log("No supervisor account yet."); return; }
  sendMail_(to, "Test email", "Supervisor", ["Email notifications from WiNDS Lab Research Tracking are working."], null);
  Logger.log("Test email sent to " + to);
}

function safely_(fn) { try { fn(); } catch (e) { console.error("notification failed: " + (e && e.stack || e)); } }
function isSupEntry_(x) { return x && (x.byRole === "supervisor" || x.byName === "Supervisor"); }
function supervisorEmail_() { const u = users_().filter(x => x.role === "supervisor")[0]; return u ? u.login : ""; }
function studentEmail_(key) { const e = String((getDoc_("students/" + key) || {}).email || "").trim(); return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) ? e : ""; }
function studentName_(key) { return (getDoc_("students/" + key) || {}).name || "Student"; }

function sendMail_(to, subject, greetingName, lines, button) {
  if (!to) return false;
  if (MailApp.getRemainingDailyQuota() < 1) { console.warn("Daily email limit reached; skipped: " + subject); return false; }
  const text = "Hello " + greetingName + ",\n\n" + lines.join("\n") + (button ? "\n\n" + button.text + ": " + button.url : "") + "\n\n— WiNDS Lab Research Tracking";
  const html = "<p>Hello " + escapeHtml_(greetingName) + ",</p>" + lines.map(l => "<p style=\"margin:0 0 8px\">" + escapeHtml_(l).replace(/\n/g, "<br>") + "</p>").join("") +
    (button ? "<p style=\"margin-top:16px\"><a href=\"" + button.url + "\" style=\"display:inline-block;padding:10px 16px;background:#1f5f6b;color:#fff;border-radius:6px;text-decoration:none\">" + escapeHtml_(button.text) + "</a></p>" : "") +
    "<p style=\"color:#5b686e;font-size:12px;margin-top:20px\">WiNDS Lab Research Tracking</p>";
  MailApp.sendEmail({ to: to, name: "WiNDS Lab Research Tracking", subject: subject, body: text, htmlBody: html });
  return true;
}
const STUDENT_LINK_ = () => ({ text: "Open my page", url: SITE_URL + "student-login.html" });
const SUP_LINK_ = () => ({ text: "Open dashboard", url: SITE_URL + "supervisor-login.html" });

/** New supervisor remarks on a task or paper (not those made through a meeting log, which has its own email). */
function notifyFeedback_(key, kind, before, after) {
  const old = (before && before.history || []).length;
  const fresh = (after.history || []).slice(old).filter(x => isSupEntry_(x) && x.remark && AUTO_REMARKS.indexOf(x.remark) < 0 && x.via !== "meeting");
  if (!fresh.length) return;
  const to = studentEmail_(key); if (!to) return;
  const what = kind === "tasks" ? "task" : "paper";
  const lines = ["Your supervisor added feedback on your " + what + " \"" + (after.title || "") + "\":"]
    .concat(fresh.map(x => "“" + x.remark + "”" + (x.status ? "  (status: " + (x.status === "Currently writing" ? "Draft" : x.status) + (kind === "tasks" ? ", " + (x.progress || 0) + "%" : "") + ")" : "")));
  sendMail_(to, "Supervisor feedback on your " + what + ": " + (after.title || ""), studentName_(key), lines, STUDENT_LINK_());
}

/** A meeting logged by the supervisor: notes, task-wise and paper-wise remarks, new tasks. */
function notifyMeeting_(key, m) {
  const remarks = (m.updates || []).filter(u => u.remark).map(u => "• " + u.title + ": " + u.remark)
    .concat((m.paperUpdates || []).filter(u => u.remark).map(u => "• " + u.title + ": " + u.remark));
  const newTasks = (m.newTasks || []).map(t => "• " + t.title + (t.due ? " (due " + t.due + ")" : ""));
  if (!m.notes && !remarks.length && !newTasks.length) return;
  const to = studentEmail_(key); if (!to) return;
  const lines = ["Your supervisor recorded the meeting of " + m.date + "."];
  if (m.notes) lines.push("Notes:\n" + m.notes);
  if (remarks.length) lines.push("Feedback:\n" + remarks.join("\n"));
  if (newTasks.length) lines.push("New tasks:\n" + newTasks.join("\n"));
  if (m.next) lines.push("Next meeting: " + m.next);
  sendMail_(to, "Meeting notes and feedback (" + m.date + ")", studentName_(key), lines, STUDENT_LINK_());
}

function istDate_(date, time) { return Utilities.parseDate(date + " " + (time || "00:00"), TZ, "yyyy-MM-dd HH:mm"); }
function istToday_() { return Utilities.formatDate(new Date(), TZ, "yyyy-MM-dd"); }
function istHour_() { return Number(Utilities.formatDate(new Date(), TZ, "H")); }
function plusDays_(date, n) { return Utilities.formatDate(new Date(istDate_(date, "12:00").getTime() + n * 864e5), TZ, "yyyy-MM-dd"); }
function fmtDate_(date) { return Utilities.formatDate(istDate_(date, "12:00"), TZ, "d MMM"); }
function niceWhen_(date, time) { return Utilities.formatDate(istDate_(date, time || "00:00"), TZ, time ? "EEE d MMM yyyy, h:mm a" : "EEE d MMM yyyy"); }

/* Recurring meetings: the next occurrence (not cancelled, not past the end date) that hasn't started yet. */
function addDaysStr_(d, n) { const p = d.split("-").map(Number); return new Date(Date.UTC(p[0], p[1] - 1, p[2] + n)).toISOString().slice(0, 10); }
function addMonthsStr_(d, n) { const p = d.split("-").map(Number); const t = new Date(Date.UTC(p[0], p[1] - 1 + n, 1)); const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate(); t.setUTCDate(Math.min(p[2], last)); return t.toISOString().slice(0, 10); }
function nextOcc_(x, nowMs) {
  const skip = x.skip || [];
  for (let i = 0; i < 800; i++) {
    const d = x.repeat === "monthly" ? addMonthsStr_(x.date, i) : addDaysStr_(x.date, i * (x.repeat === "biweekly" ? 14 : 7));
    if (x.until && d > x.until) return null;
    if (skip.indexOf(d) >= 0) continue;
    if (istDate_(d, x.time).getTime() > nowMs) return d;
  }
  return null;
}

/** Runs every 5 minutes (see setupNotifications). */
function sendScheduledEmails() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;
  try {
    DOCS_ = null;
    const now = Date.now(), today = istToday_(), tomorrow = plusDays_(today, 1), hour = istHour_();
    const sup = supervisorEmail_(), cache = CacheService.getScriptCache();
    let changed = false, sent = 0;
    const MAX_PER_RUN = 40;
    const docs = loadDocs_().list.slice();

    for (const d of docs) {
      if (sent >= MAX_PER_RUN) break;
      const segs = d.path.split("/"), x = d.data;
      if (segs[0] === "students" && isAlumni_(segs[1])) continue;   // alumni: no reminders

      // 1) scheduled meetings: each student's copy, plus one email to the supervisor per meeting
      const rec = segs[2] === "schedule" && x.repeat && x.repeat !== "none";
      const occ = segs[0] === "students" && segs[2] === "schedule" && x.date && x.time ? (rec ? nextOcc_(x, now) : x.date) : null;
      if (occ && !(rec ? (x.reminded || []).indexOf(occ) >= 0 : x.reminderSent)) {
        const mins = (istDate_(occ, x.time).getTime() - now) / 60000;
        if (mins > 0 && mins <= MEETING_NOTICE_MIN) {
          const lines = [(x.kind === "group" ? "Group meeting" : "Meeting with your supervisor") + " starts at " + niceWhen_(occ, x.time) + "."];
          if (x.agenda) lines.push("Agenda:\n" + x.agenda);
          if (x.location) lines.push("Place: " + x.location);
          const btn = x.link ? { text: "Join meeting", url: x.link } : STUDENT_LINK_();
          if (sendMail_(studentEmail_(segs[1]), "Reminder: meeting in 15 minutes", studentName_(segs[1]), lines, btn)) sent++;
          if (rec) x.reminded = (x.reminded || []).concat(occ).slice(-12); else x.reminderSent = true;
          putDoc_(d.path, x); changed = true;
          const gk = "supmeet:" + (x.groupId || d.path) + ":" + occ;
          if (sup && !cache.get(gk)) {
            cache.put(gk, "1", 21600);
            const who = x.kind === "group" ? "Group meeting with " + (x.attendees || []).map(studentName_).join(", ") : "Meeting with " + studentName_(segs[1]);
            if (sendMail_(sup, "Reminder: meeting in 15 minutes", "Supervisor", [who + " at " + niceWhen_(occ, x.time) + "."].concat(x.agenda ? ["Agenda:\n" + x.agenda] : []), x.link ? { text: "Join meeting", url: x.link } : SUP_LINK_())) sent++;
          }
        }
      }

      // 2) the supervisor's own reminders (with a time): 15 minutes before
      if (segs[0] === "supervisor" && segs[2] === "items" && x.kind === "reminder" && !x.done && x.date && x.time && !x.reminderSent) {
        const mins = (istDate_(x.date, x.time).getTime() - now) / 60000;
        if (mins > 0 && mins <= MEETING_NOTICE_MIN) {
          if (sendMail_(sup, "Reminder: " + x.title + " in 15 minutes", "Supervisor", [x.title + " at " + niceWhen_(x.date, x.time) + "."].concat(x.location ? ["Place: " + x.location] : [], x.notes ? [x.notes] : []), x.link ? { text: "Join", url: x.link } : SUP_LINK_())) sent++;
          x.reminderSent = true; putDoc_(d.path, x); changed = true;
        }
      }

      // 3c) internal reviews: a reminder to the reviewer the day before the due date
      if (hour >= DUE_REMINDER_HOUR && segs[0] === "reviews" && segs.length === 2 && x.status !== "Done" && x.due === tomorrow && x.dueReminded !== x.due) {
        if (sendMail_(studentEmail_(x.reviewer), "Review due tomorrow: " + x.paperTitle, studentName_(x.reviewer), ["Your review of “" + x.paperTitle + "” by " + ownerName_(x.owner) + " is due tomorrow (" + niceWhen_(x.due) + ")."], STUDENT_LINK_())) sent++;
        x.dueReminded = x.due; putDoc_(d.path, x); changed = true;
      }

      // 3b) paper deadlines: 14, 7 and 2 days before (from 9 AM), while the paper is still a draft
      if (hour >= DUE_REMINDER_HOUR && segs.length === 4 && segs[2] === "papers" && (segs[0] === "students" || segs[0] === "supervisor") && x.deadline && isDraft_(x.status) && /^\d{4}-\d{2}-\d{2}$/.test(x.deadline) && x.deadline >= today) {
        const left = leaveDays_(today, x.deadline) - 1, done = x.dlReminded || [];
        const due = [14, 7, 2].filter(t => left <= t && done.indexOf(x.deadline + ":" + t) < 0);
        if (due.length) {
          const what = "“" + x.title + "”" + (x.deadlineNote ? " (" + x.deadlineNote + ")" : "");
          const when = left === 0 ? "today" : left === 1 ? "tomorrow" : "in " + left + " days";
          const lines = ["Deadline " + when + ": " + what + ", on " + niceWhen_(x.deadline) + ".", "The paper is still marked as a draft. Update its status on the site once it's submitted."];
          const owner = segs[0] === "students" ? segs[1] : "";
          if (owner && sendMail_(studentEmail_(owner), "Paper deadline " + when + ": " + x.title, studentName_(owner), lines, STUDENT_LINK_())) sent++;
          if (sendMail_(sup, "Paper deadline " + when + ": " + x.title, "Supervisor", (owner ? [studentName_(owner) + "'s paper."] : []).concat(lines), SUP_LINK_())) sent++;
          safely_(() => logActivity_({ actor: "system", actorName: "Reminder", role: "system", student: owner, scope: "student", tab: "papers", text: "Paper deadline " + when + ": " + what }));
          x.dlReminded = done.concat(due.map(t => x.deadline + ":" + t)).slice(-12); putDoc_(d.path, x); changed = true;
        }
      }

      // 3) one reminder the day before a task is due (from 9 AM), to whoever the task belongs to
      if (hour >= DUE_REMINDER_HOUR) {
        if (segs[0] === "students" && segs[2] === "tasks" && x.due === tomorrow && x.status !== "Done" && x.dueReminded !== x.due) {
          const forSup = x.owner === "supervisor";
          const lines = [(forSup ? "Your task for " + studentName_(segs[1]) : "Your task") + " \"" + x.title + "\" is due tomorrow (" + niceWhen_(x.due) + ").",
            "Current status: " + (x.status || "Not started") + ", " + (x.progress || 0) + "% done."];
          if (sendMail_(forSup ? sup : studentEmail_(segs[1]), "Due tomorrow: " + x.title, forSup ? "Supervisor" : studentName_(segs[1]), lines, forSup ? SUP_LINK_() : STUDENT_LINK_())) sent++;
          x.dueReminded = x.due; putDoc_(d.path, x); changed = true;
        }
        if (segs[0] === "supervisor" && segs[2] === "items" && x.kind === "task" && !x.done && x.date === tomorrow && x.dueReminded !== x.date) {
          if (sendMail_(sup, "Due tomorrow: " + x.title, "Supervisor", ["Your task \"" + x.title + "\" is due tomorrow (" + niceWhen_(x.date, x.time) + ")."].concat(x.notes ? [x.notes] : []), SUP_LINK_())) sent++;
          x.dueReminded = x.date; putDoc_(d.path, x); changed = true;
        }
      }
    }
    // 4) weekly progress report: a gentle reminder on Friday evening to anyone who hasn't filled this week's report
    if (sent < MAX_PER_RUN) safely_(() => { sent += remindReports_(today, sup); });
    if (changed) bumpRev_();
  } finally { SpreadsheetApp.flush(); lock.releaseLock(); }
}


/* ================================================================ in-app notifications (activity log)
 *  Every change is written as one plain sentence to the "activity" tab of the Sheet.
 *  The supervisor sees changes made by students; a student sees changes in their own record made by
 *  someone else, plus new conferences. Nobody is notified about their own changes.
 */
const ACTIVITY_KEEP = 600;
function activitySheet_() {
  let sh = sheet_("activity");
  if (!sh) { sh = SS_.insertSheet("activity"); sh.appendRow(["ts", "actor", "actorName", "role", "student", "scope", "tab", "text"]); sh.setFrozenRows(1); SHEETS_["activity"] = sh; }
  return sh;
}
function logActivity_(e) {
  const sh = activitySheet_();
  sh.appendRow([String(Date.now()), e.actor, e.actorName || "", e.role || "", e.student || "", e.scope || "student", e.tab || "", String(e.text).slice(0, 400)]);
  const n = sh.getLastRow();
  if (n > ACTIVITY_KEEP + 100) sh.deleteRows(2, n - 1 - ACTIVITY_KEEP);   // keep the latest entries only
}
function readActivity_(u) {
  const sh = activitySheet_(), n = sh.getLastRow();
  if (n < 2) return [];
  const from = Math.max(2, n - 399), v = sh.getRange(from, 1, n - from + 1, 8).getValues();
  const myKey = u.role === "student" ? u.login.slice(8) : null, out = [];
  for (let i = v.length - 1; i >= 0 && out.length < 60; i--) {
    const r = v[i], e = { ts: Number(r[0]), actor: String(r[1]), actorName: String(r[2]), role: String(r[3]), student: String(r[4]), scope: String(r[5]), tab: String(r[6]), text: String(r[7]) };
    if (!e.ts || e.actor === u.login) continue;
    const rv = e.scope === "review" ? getDoc_("reviews/" + e.student) : null;
    if (u.role === "supervisor" || e.scope === "all" || (e.scope === "group" ? isMember_(e.student, myKey) : e.scope === "review" ? !!rv && (rv.reviewer === myKey || isPaperAuthor_(rv, myKey)) : e.student === myKey)) out.push(e);
  }
  return out;
}

/** Turns one saved change into a sentence, or nothing when it isn't worth a notification. */
function logChange_(u, op, segs, before, after) {
  const who = u.role === "supervisor" ? "Supervisor" : (u.name || "A student");
  const base = { actor: u.login, actorName: who, role: u.role, student: "", scope: "student", tab: "" };
  const q = t => "“" + String(t || "").slice(0, 120) + "”";
  const ex = after || before || {};
  if (segs[0] === "conferences") {
    if (op === "add") logActivity_(Object.assign(base, { scope: "all", tab: "confs", text: who + " added a conference: " + q(ex.name) + (ex.deadline ? ", deadline " + ex.deadline : "") }));
    return;
  }
  if (segs[0] === "groups") {
    const g = (segs.length === 2 ? ex : getDoc_("groups/" + segs[1])) || {}, gname = "“" + (g.name || "group") + "”";
    Object.assign(base, { scope: "group", student: segs[1], tab: "group:" + segs[1] });
    if (segs.length === 2 && op === "add") return logActivity_(Object.assign(base, { text: "Supervisor added you to the group " + gname }));
    if (segs.length === 2 && op === "update" && before && after) {
      if (JSON.stringify(before.members || []) !== JSON.stringify(after.members || [])) return logActivity_(Object.assign(base, { text: "Supervisor changed the members of " + gname }));
      if (before.name !== after.name) return logActivity_(Object.assign(base, { text: "Group " + q(before.name) + " renamed to " + gname }));
      return;
    }
    if (segs[2] === "messages" && op === "add") return logActivity_(Object.assign(base, { text: who + " in " + gname + ": " + msgPreview_(ex) }));
    return;
  }
  if (segs[0] === "vault" && segs.length === 2 && op !== "delete") return logActivity_(Object.assign(base, { scope: "all", tab: "lab", text: (op === "add" ? "Lab equipment added: " : "Lab equipment details updated: ") + q(ex.name) }));
  if (segs[0] === "reviews" && segs.length === 2) {
    if (op === "add") { const p = ex.paperTitle ? "“" + ex.paperTitle + "”" : "a paper";
      logActivity_(Object.assign(base, { scope: "review", student: segs[1], tab: "reviews", text: "Review assigned: " + reviewerName_(ex.reviewer) + " to review " + p + " by " + ownerName_(ex.owner) + (ex.due ? " (due " + ex.due + ")" : "") }));
      safely_(() => { const to = studentEmail_(ex.reviewer); if (to) sendMail_(to, "Please review: " + ex.paperTitle, studentName_(ex.reviewer), ["Your supervisor asked you to review " + p + " by " + ownerName_(ex.owner) + (ex.due ? ", by " + niceWhen_(ex.due) : "") + "."].concat(ex.note ? ["Note from your supervisor:\n" + ex.note] : [], ["Open the Reviews tab on the site to read the paper and write your comments."]), STUDENT_LINK_()); }); }
    return;
  }
  if (segs[0] === "supervisor" && segs[2] === "papers" && segs.length === 4) {   // the supervisor's own paper: tell its lab co-authors
    const b = before || {}, a = after || {}, t = q(ex.title), st = x => x === "Currently writing" ? "Draft" : x;
    (a.coauthors || []).filter(k => (b.coauthors || []).indexOf(k) < 0).forEach(k =>
      logActivity_(Object.assign({}, base, { student: k, tab: "papers", text: "Supervisor added you as a co-author on " + t })));
    if (before && after && b.status !== a.status) (a.coauthors || []).filter(k => (b.coauthors || []).indexOf(k) >= 0).forEach(k =>
      logActivity_(Object.assign({}, base, { student: k, tab: "papers", text: "Supervisor's paper " + t + " moved to " + st(a.status) })));
    return;
  }
  if (segs[0] !== "students") return;                       // supervisor's own items, lab code: no notifications
  base.student = segs[1];
  const student = (getDoc_("students/" + segs[1]) || {}).name || "a student";
  if (segs.length === 2) {
    if (op === "update" && before && after && (before.status || "") !== (after.status || "")) return logActivity_(Object.assign(base, { text: after.status === "alumni" ? (after.name || student) + " is now alumni. Records are kept read-only." : (after.name || student) + " is an active student again." }));
    if (op === "update" && before && after && before.course !== after.course && after.course) logActivity_(Object.assign(base, { text: who + " changed the course of " + (after.name || student) + " to " + after.course }));
    return;
  }
  const kind = segs[2], t = q(ex.title);
  if (kind === "tasks") {
    base.tab = "tasks";
    if (op === "add") return logActivity_(Object.assign(base, { text: who + " added a task " + t + (u.role === "supervisor" ? " for " + student : "") + (ex.due ? " (due " + ex.due + ")" : "") }));
    if (op === "delete") return logActivity_(Object.assign(base, { text: who + " deleted the task " + t }));
    const b = before || {}, a = after || {};
    const newHist = (a.history || []).slice((b.history || []).length);
    const remark = newHist.filter(x => x.remark && AUTO_REMARKS.indexOf(x.remark) < 0).map(x => x.remark).pop();
    if (b.status !== a.status && a.status === "Done") return logActivity_(Object.assign(base, { text: who + " marked " + t + " as done" + (remark ? ": " + remark : "") }));
    if (b.status === "Done" && a.status !== "Done") return logActivity_(Object.assign(base, { text: who + " reopened " + t }));
    if (remark) return logActivity_(Object.assign(base, { text: (u.role === "supervisor" ? "Feedback on " : who + " commented on ") + t + ": " + remark }));
    if (b.status !== a.status || (b.progress || 0) !== (a.progress || 0)) return logActivity_(Object.assign(base, { text: who + " updated " + t + ": " + (a.status || "Not started") + ", " + (a.progress || 0) + "%" }));
    if ((b.due || "") !== (a.due || "")) return logActivity_(Object.assign(base, { text: who + " changed the due date of " + t + " to " + (a.due || "none") }));
    return;
  }
  if (kind === "papers") {
    base.tab = "papers";
    const ownerName = u.role === "supervisor" ? "Supervisor" : who;
    ((after || {}).coauthors || []).filter(k => ((before || {}).coauthors || []).indexOf(k) < 0).forEach(k =>
      logActivity_(Object.assign({}, base, { student: k, text: ownerName + " added you as a co-author on " + t + (u.role === "supervisor" ? " (" + student + "'s paper)" : "") })));
    const st = s => s === "Currently writing" ? "Draft" : s;
    if (op === "add") return logActivity_(Object.assign(base, { text: who + " added a paper " + t + " (" + st(ex.status || "Currently writing") + ")" }));
    if (op === "delete") return logActivity_(Object.assign(base, { text: who + " removed the paper " + t }));
    const b = before || {}, a = after || {};
    const remark = (a.history || []).slice((b.history || []).length).filter(x => x.remark && AUTO_REMARKS.indexOf(x.remark) < 0).map(x => x.remark).pop();
    if (b.status !== a.status) (a.coauthors || []).forEach(k => logActivity_(Object.assign({}, base, { student: k, text: "Paper you co-authored, " + t + ", moved to " + st(a.status) + " (by " + who + ")" })));
    if (b.status !== a.status) return logActivity_(Object.assign(base, { text: t + " moved to " + st(a.status) + (remark ? ": " + remark : "") + " (by " + who + ")" }));
    if (remark) return logActivity_(Object.assign(base, { text: (u.role === "supervisor" ? "Feedback on paper " : who + " commented on paper ") + t + ": " + remark }));
    if ((b.overleaf || "") !== (a.overleaf || "") && a.overleaf) return logActivity_(Object.assign(base, { text: who + " added the Overleaf link for " + t }));
    return;
  }
  if (kind === "meetings" && op === "add") return logActivity_(Object.assign(base, { tab: "meetings", text: who + " recorded a meeting (" + (ex.date || "") + ")" + ((ex.newTasks || []).length ? " with " + ex.newTasks.length + " action item" + (ex.newTasks.length > 1 ? "s" : "") : "") }));
  if (kind === "refs" && op === "add") return logActivity_(Object.assign(base, { tab: "refs", text: who + " added an article " + t + (ex.venue ? " (" + ex.venue + ")" : "") }));
  if (kind === "reports" && op !== "delete") {
    const b = before || {}, a = after || {}, wk = "week of " + niceWhen_(segs[3], "").replace(/ \d{4}$/, "");
    if (u.role === "supervisor" && (a.supComment || "") !== (b.supComment || "") && a.supComment) return logActivity_(Object.assign(base, { tab: "progress", text: "Supervisor replied to your weekly report (" + wk + "): " + a.supComment.slice(0, 120) }));
    if (u.role === "student" && (a.done !== b.done || a.next !== b.next || a.blockers !== b.blockers)) return logActivity_(Object.assign(base, { tab: "progress", text: who + (before ? " updated" : " submitted") + " the weekly report (" + wk + ")" + (a.blockers ? " · blocker: " + a.blockers.slice(0, 80) : "") }));
    return;
  }
  if (kind === "goals") {
    const b = before || {}, a = after || {};
    if (op === "add") return logActivity_(Object.assign(base, { tab: "progress", text: who + " added a semester goal: " + q(ex.text) }));
    if (op === "update" && !b.done && a.done) return logActivity_(Object.assign(base, { tab: "progress", text: who + " ticked off a goal: " + q(a.text) }));
    return;
  }
  if (kind === "goalreview" && op !== "delete") {
    const b = before || {}, a = after || {};
    if ((a.studentNote || "") !== (b.studentNote || "") && u.role === "student") return logActivity_(Object.assign(base, { tab: "progress", text: who + " wrote the semester review" }));
    if ((a.supNote || "") !== (b.supNote || "") && u.role === "supervisor") return logActivity_(Object.assign(base, { tab: "progress", text: "Supervisor wrote remarks on your semester review" }));
    return;
  }
  if (kind === "messages") {
    if (op !== "add") return;
    const pv = msgPreview_(ex);
    return logActivity_(Object.assign(base, { tab: "messages", text: (u.role === "supervisor" ? "Message from your supervisor: " : who + " sent you a message: ") + pv }));
  }
  if (kind === "leaves") {
    base.tab = "profile";
    const span = leaveSpan_(ex), b = before || {}, a = after || {};
    if (op === "add") return logActivity_(Object.assign(base, { text: u.role === "supervisor" ? "Supervisor recorded your leave: " + span + " (approved)" : who + " applied for leave: " + span + (ex.type ? " · " + ex.type : "") }));
    if (op === "delete") return logActivity_(Object.assign(base, { text: who + " deleted the leave record " + span }));
    if (b.status !== a.status) {
      if (a.status === "Approved" || a.status === "Rejected") return logActivity_(Object.assign(base, { text: "Leave " + span + " " + a.status.toLowerCase() + (a.remark ? ": " + a.remark : "") }));
      if (a.status === "Withdrawn") return logActivity_(Object.assign(base, { text: who + " withdrew the leave request " + span }));
      if (a.status === "Pending") return logActivity_(Object.assign(base, { text: "Leave " + span + " is waiting for a decision again" }));
    }
    if (b.from !== a.from || b.to !== a.to) return logActivity_(Object.assign(base, { text: who + " changed leave dates to " + span }));
    return;
  }
  if (kind === "schedule") {
    base.tab = "meetings";
    const when = (ex.date || "") + (ex.time ? " at " + ex.time : "");
    const rep = ex.repeat && ex.repeat !== "none" ? (ex.repeat === "weekly" ? " (weekly)" : ex.repeat === "biweekly" ? " (every 2 weeks)" : " (monthly)") : "";
    if (op === "add") return logActivity_(Object.assign(base, { text: "New " + (ex.kind === "group" ? "group " : "") + "meeting scheduled: " + when + rep }));
    if (op === "delete") return logActivity_(Object.assign(base, { text: "Meeting cancelled: " + when + rep }));
    const sk = ((after || {}).skip || []).filter(d => ((before || {}).skip || []).indexOf(d) < 0);
    if (sk.length) return logActivity_(Object.assign(base, { text: "Meeting on " + sk.join(", ") + " cancelled (the series continues)" }));
  }
}


/* ================================================================ leave
 *  students/<key>/leaves/<id>: { from, to, days, type, reason, status, appliedOn, remark, decidedOn, ... }
 *  Every calendar day counts, Saturdays and Sundays included. Students apply (always "Pending") and may
 *  withdraw while pending; only the supervisor approves, rejects, records leave directly or deletes.
 */
const LEAVE_STATUSES = ["Pending", "Approved", "Rejected", "Withdrawn"];
function isLeave_(segs) { return segs[0] === "students" && segs[2] === "leaves" && segs.length === 4; }
function leaveDays_(from, to) {
  const a = from.split("-").map(Number), b = to.split("-").map(Number);
  return Math.round((Date.UTC(b[0], b[1] - 1, b[2]) - Date.UTC(a[0], a[1] - 1, a[2])) / 864e5) + 1;
}
function checkLeave_(u, cur, d) {
  const okDate = x => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ""));
  if (!okDate(d.from) || !okDate(d.to)) fail_("invalid-argument", "Choose the first and last day of the leave.");
  if (d.to < d.from) fail_("invalid-argument", "The last day of leave can't be before the first day.");
  d.days = leaveDays_(d.from, d.to);
  if (!d.appliedOn) d.appliedOn = cur && cur.appliedOn ? cur.appliedOn : istToday_();
  if (d.days > 366) fail_("invalid-argument", "A single leave can be at most one year long.");
  if (u.role === "student") {
    if (cur && cur.status !== "Pending") fail_("permission-denied", "This leave request has already been decided. Ask your supervisor if it needs to change.");
    if (!cur) d.status = "Pending";
    else if (d.status !== "Pending" && d.status !== "Withdrawn") fail_("permission-denied", "Only the supervisor can approve or reject leave.");
    ["remark", "decidedOn", "decidedAt", "decidedBy"].forEach(k => { if (cur && cur[k] !== undefined) d[k] = cur[k]; else delete d[k]; });
  } else if (LEAVE_STATUSES.indexOf(d.status) < 0) d.status = cur ? cur.status : "Approved";
  return d;
}
function leaveSpan_(l) {
  if (!l.from) return "";
  const f = x => niceWhen_(x, "");
  return (l.from === l.to ? f(l.from) : f(l.from) + " to " + f(l.to)) + " (" + l.days + (l.days === 1 ? " day)" : " days)");
}
function notifyLeave_(key, u, before, after) {
  const span = leaveSpan_(after), name = studentName_(key);
  if (u.role === "student" && !before && after.status === "Pending") {
    const sup = supervisorEmail_(); if (!sup) return;
    const lines = [name + " applied for leave: " + span + ". Saturdays and Sundays are counted."];
    if (after.type) lines.push("Type: " + after.type);
    if (after.reason) lines.push("Reason:\n" + after.reason);
    lines.push("Approve or reject it on the student's Profile & leave tab.");
    sendMail_(sup, "Leave request: " + name + ", " + span, "Supervisor", lines, SUP_LINK_());
    return;
  }
  if (u.role === "supervisor" && (after.status === "Approved" || after.status === "Rejected") && (!before || before.status !== after.status)) {
    const to = studentEmail_(key); if (!to) return;
    const lines = [before ? "Your leave request for " + span + " was " + after.status.toLowerCase() + "." : "Your supervisor recorded leave for you: " + span + " (approved)."];
    if (after.remark) lines.push("Supervisor's note:\n" + after.remark);
    sendMail_(to, "Leave " + after.status.toLowerCase() + ": " + span, name, lines, STUDENT_LINK_());
  }
}


/* ================================================================ personal messages
 *  students/<key>/messages/<id>: one private conversation between the supervisor and each student.
 *  students/<key>/msgstate/state: { supSeen, stuSeen } — when each side last read it ("Seen" marks, unread counts).
 *  No emails for messages: the other side sees them through the bell and the unread counts.
 */


/* ================================================================ group conversations
 *  groups/<gid>: { name, members: [student keys] }  — created and changed only by the supervisor.
 *  groups/<gid>/messages/<id>: posts by the supervisor or any member. groups/<gid>/seen/<"sup" | student key>: { ts }.
 *  A student sees a group (and its messages) only while they are a member. No emails for group messages.
 */
function isMember_(gid, key) { const g = getDoc_("groups/" + gid); return !!g && Array.isArray(g.members) && g.members.indexOf(key) >= 0; }
function cleanGroup_(d) {
  const name = String(d.name || "").trim().slice(0, 80);
  if (!name) fail_("invalid-argument", "Give the group a name.");
  const members = (Array.isArray(d.members) ? d.members : []).map(String).filter((k, i, a) => SEGMENT.test(k) && a.indexOf(k) === i);
  return { name: name, members: members, createdAt: Number(d.createdAt) || Date.now(), updatedAt: Date.now() };
}
function checkGroupWrite_(u, segs, d) {
  if (segs.length === 2) { if (u.role !== "supervisor") fail_("permission-denied", "Only the supervisor can create or change groups."); return cleanGroup_(d); }
  if (segs[2] === "messages") fail_("permission-denied", "Messages can't be edited. Delete it and send a new one.");
  if (segs[2] === "seen" && segs.length === 4) {
    if (segs[3] !== (u.role === "supervisor" ? "sup" : u.login.slice(8))) fail_("permission-denied", "You can only mark your own messages as read.");
    return { ts: Number(d.ts) || 0 };
  }
  fail_("invalid-argument", "Unknown group record.");
}
function checkGroupAdd_(u, segs, d) {
  if (segs.length === 1) { if (u.role !== "supervisor") fail_("permission-denied", "Only the supervisor can create groups."); return cleanGroup_(d); }
  if (segs[2] === "messages" && segs.length === 3) {
    const text = String(d.text || "").trim(), files = cleanFiles_(d.files, segs.join("/"));
    if (!text && !files.length) fail_("invalid-argument", "The message is empty.");
    if (text.length > 4000) fail_("invalid-argument", "Keep a message under 4000 characters.");
    return { text: text, files: files, createdAt: Date.now(), createdBy: u.login, byRole: u.role, byName: u.role === "supervisor" ? "Supervisor" : (u.name || "Student") };
  }
  fail_("invalid-argument", "Unknown group record.");
}


/* ================================================================ lab co-authors on papers
 *  students/<owner>/papers/<id>.coauthors = [student keys]. Each lab co-author can READ that paper (it shows in
 *  their Publications as "Co-author"); only the owner and the supervisor can change it. Co-authors outside the lab
 *  are plain text (externalAuthors). The sync reply carries a small lab directory (name, course) for the drop-down.
 */
function isCoauthor_(path, key) { const d = getDoc_(path); return !!d && Array.isArray(d.coauthors) && d.coauthors.indexOf(key) >= 0; }
/* "__sup" in a student's coauthors means the supervisor; it's dropped on the supervisor's own papers (owner "me"). */
function cleanCoauthors_(v, owner) { return (Array.isArray(v) ? v : []).map(String).filter((k, i, a) => SEGMENT.test(k) && k !== owner && !(owner === "me" && k === "__sup") && a.indexOf(k) === i).slice(0, 30); }
function labDirectory_() {
  const sup = users_().filter(x => x.role === "supervisor")[0];
  return (sup ? [{ key: "__sup", name: sup.name || "Supervisor", course: "Supervisor" }] : []).concat(loadDocs_().list.filter(d => /^students\/[^/]+$/.test(d.path))
    .map(d => ({ key: d.path.slice(9), name: (d.data || {}).name || "", course: (d.data || {}).course || (d.data || {}).stage || "PhD", alumni: (d.data || {}).status === "alumni" })));
}


/* ================================================================ message attachments (images and PDFs)
 *  Files go into a private folder in the supervisor's Drive: "WiNDS Lab Research Tracking — message files".
 *  They are never shared by link. The site asks this script for a file, and the script first checks that the
 *  person can read the conversation it belongs to (recorded in the file's description).
 *  After adding this code, run  setupFiles  once in the editor and approve the Google Drive permission.
 */
const FILE_MAX_BYTES = 5 * 1024 * 1024;
const FILE_TYPES = { "image/jpeg": 1, "image/png": 1, "image/gif": 1, "image/webp": 1, "application/pdf": 1 };
function setupFiles() { Logger.log("Message attachments are saved in: " + filesFolder_().getUrl()); }
function filesFolder_() {
  const props = PropertiesService.getScriptProperties(), id = props.getProperty("FILES_FOLDER_ID");
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) { /* folder deleted: make a new one */ } }
  const f = DriveApp.createFolder("WiNDS Lab Research Tracking — message files");
  props.setProperty("FILES_FOLDER_ID", f.getId());
  return f;
}
function uploadFile_(u, req) {
  const segs = colPath_(req.scope);
  if (!(segs.length === 3 && segs[2] === "messages" && (segs[0] === "students" || segs[0] === "groups")) || !canSee_(u, segs)) fail_("permission-denied", "You can't attach files to this conversation.");
  const mime = String(req.mime || "");
  if (!FILE_TYPES[mime]) fail_("invalid-argument", "Only images (JPG, PNG, GIF, WebP) and PDF files can be attached.");
  let bytes; try { bytes = Utilities.base64Decode(String(req.data || "")); } catch (e) { fail_("invalid-argument", "The file couldn't be read. Try attaching it again."); }
  if (!bytes.length) fail_("invalid-argument", "The file is empty.");
  if (bytes.length > FILE_MAX_BYTES) fail_("invalid-argument", "Files can be up to 5 MB. Compress the PDF or split it, then try again.");
  const name = String(req.name || "file").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 120) || "file";
  let file;
  try { file = filesFolder_().createFile(Utilities.newBlob(bytes, mime, name)); }
  catch (e) { fail_("not-set-up", "Attachments aren't switched on yet. The supervisor needs to run setupFiles once in the Apps Script editor."); }
  file.setDescription(segs.join("/") + "|" + u.login);
  return { file: { id: file.getId(), name: name, mime: mime, size: bytes.length } };
}
function fileScope_(file) { return String(file.getDescription() || "").split("|")[0]; }
function getFile_(u, req) {
  let file; try { file = DriveApp.getFileById(String(req.fileId || "")); } catch (e) { fail_("not-found", "This file is no longer available."); }
  if (file.isTrashed()) fail_("not-found", "This file was deleted.");
  const scope = fileScope_(file);
  if (!scope || !canSee_(u, scope.split("/"))) fail_("permission-denied", "You don't have access to this file.");
  return { name: file.getName(), mime: file.getMimeType(), data: Utilities.base64Encode(file.getBlob().getBytes()) };
}
/** Checks the files listed on a new message really were uploaded to this same conversation. */
function cleanFiles_(list, scopePath) {
  return (Array.isArray(list) ? list : []).slice(0, 5).map(f => {
    let file; try { file = DriveApp.getFileById(String(f && f.id || "")); } catch (e) { fail_("invalid-argument", "An attached file couldn't be found. Attach it again."); }
    if (fileScope_(file) !== scopePath) fail_("permission-denied", "That file belongs to another conversation.");
    return { id: file.getId(), name: file.getName(), mime: file.getMimeType(), size: file.getSize() };
  });
}
function trashFiles_(msg) { ((msg && msg.files) || []).forEach(f => { try { DriveApp.getFileById(f.id).setTrashed(true); } catch (e) { /* already gone */ } }); }
function msgPreview_(m) {
  const t = String(m.text || ""), files = m.files || [];
  const att = files.length ? "📎 " + (files.length === 1 ? files[0].name : files.length + " files") : "";
  const s = t ? (t.length > 140 ? t.slice(0, 140) + "…" : t) + (att ? " (" + att + ")" : "") : att;
  return s || "(empty message)";
}


/* ================================================================ paper deadlines and calendar feeds */
function isDraft_(st) { return !st || ["Currently writing", "Idea", "Drafting", "Internal review"].indexOf(st) >= 0; }

/** Each person gets a private, unguessable feed link; "reset" makes a new one and the old link stops working. */
function calFeed_(u, reset) {
  const props = PropertiesService.getScriptProperties();
  let key = props.getProperty("CALKEY_" + u.login);
  if (key && reset) { props.deleteProperty("CAL_" + key); key = null; }
  if (!key) { key = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ""); props.setProperty("CAL_" + key, u.login); props.setProperty("CALKEY_" + u.login, key); }
  return { key: key };
}
function icsEsc_(t) { return String(t || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n"); }
function icsFold_(line) { let out = "", rest = line; while (rest.length > 74) { out += rest.slice(0, 74) + "\r\n "; rest = rest.slice(74); } return out + rest; }
function icsUtc_(date, time) { return Utilities.formatDate(istDate_(date, time), "UTC", "yyyyMMdd'T'HHmmss'Z'"); }
function icsDay_(date) { return String(date).replace(/-/g, ""); }
function buildIcs_(u) {
  const sup = u.role === "supervisor", me = sup ? null : u.login.slice(8), ev = [], seen = {};
  const stamp = Utilities.formatDate(new Date(), "UTC", "yyyyMMdd'T'HHmmss'Z'");
  const allDay = (uid, from, to, title, desc) => ev.push(["UID:" + uid + "@winds", "DTSTART;VALUE=DATE:" + icsDay_(from), "DTEND;VALUE=DATE:" + icsDay_(addDaysStr_(to || from, 1)), "SUMMARY:" + icsEsc_(title)].concat(desc ? ["DESCRIPTION:" + icsEsc_(desc)] : []));
  for (const d of loadDocs_().list) {
    const g = d.path.split("/"), x = d.data || {};
    // meetings (one event per series; repeats become RRULE, cancelled dates EXDATE)
    if (g[0] === "students" && g[2] === "schedule" && g.length === 4 && x.date && x.time && (sup || g[1] === me)) {
      const id = x.groupId || d.path; if (seen[id]) continue; seen[id] = 1;
      const who = x.kind === "group" ? "Group meeting" + (x.audience ? " (" + x.audience + ")" : "") : sup ? "Meeting with " + studentName_(g[1]) : "Meeting with supervisor";
      const lines = ["UID:" + id + "@winds", "DTSTART:" + icsUtc_(x.date, x.time), "DTEND:" + Utilities.formatDate(new Date(istDate_(x.date, x.time).getTime() + 3600000), "UTC", "yyyyMMdd'T'HHmmss'Z'"), "SUMMARY:" + icsEsc_(who)];
      if (x.repeat && x.repeat !== "none") {
        lines.push("RRULE:FREQ=" + (x.repeat === "monthly" ? "MONTHLY" : "WEEKLY") + (x.repeat === "biweekly" ? ";INTERVAL=2" : "") + (x.until ? ";UNTIL=" + icsUtc_(x.until, "23:59") : ""));
        (x.skip || []).forEach(k => lines.push("EXDATE:" + icsUtc_(k, x.time)));
      }
      if (x.agenda || x.link) lines.push("DESCRIPTION:" + icsEsc_((x.agenda || "") + (x.link ? "\nJoin: " + x.link : "")));
      if (x.location || x.link) lines.push("LOCATION:" + icsEsc_(x.location || x.link));
      if (x.link) lines.push("URL:" + x.link);
      ev.push(lines);
    }
    // task due dates: a student's own open tasks; for the supervisor, tasks they took on for a student
    if (g[0] === "students" && g[2] === "tasks" && g.length === 4 && x.due && x.status !== "Done" && (sup ? x.owner === "supervisor" : g[1] === me && x.owner !== "supervisor"))
      allDay(d.path.replace(/\//g, "-"), x.due, null, "Due: " + x.title + (sup ? " (for " + studentName_(g[1]) + ")" : ""), x.notes || "");
    // paper deadlines (drafts only)
    if (g.length === 4 && g[2] === "papers" && x.deadline && isDraft_(x.status) && (sup || (g[0] === "students" && g[1] === me) || (x.coauthors || []).indexOf(me) >= 0))
      allDay(d.path.replace(/\//g, "-") + "-dl", x.deadline, null, "Paper deadline: " + x.title + (x.deadlineNote ? " (" + x.deadlineNote + ")" : ""), (g[0] === "students" ? "Paper by " + studentName_(g[1]) + ". " : "") + (x.venue ? "Target: " + x.venue : ""));
    // shared conference deadlines
    if (g[0] === "conferences" && g.length === 2 && x.deadline) allDay("conf-" + g[1], x.deadline, null, "Conference deadline: " + x.name, x.url || "");
    // approved leave
    if (g[0] === "students" && g[2] === "leaves" && g.length === 4 && x.status === "Approved" && x.from && (sup || g[1] === me))
      allDay(d.path.replace(/\//g, "-"), x.from, x.to, sup ? "Leave: " + studentName_(g[1]) : "On leave", x.reason || "");
    // the supervisor's own tasks and reminders
    if (sup && g[0] === "supervisor" && g[2] === "items" && g.length === 4 && x.date && !x.done) {
      if (x.time) ev.push(["UID:" + d.path.replace(/\//g, "-") + "@winds", "DTSTART:" + icsUtc_(x.date, x.time), "DTEND:" + Utilities.formatDate(new Date(istDate_(x.date, x.time).getTime() + 1800000), "UTC", "yyyyMMdd'T'HHmmss'Z'"), "SUMMARY:" + icsEsc_(x.title)].concat(x.link || x.location ? ["LOCATION:" + icsEsc_(x.location || x.link)] : []));
      else allDay(d.path.replace(/\//g, "-"), x.date, null, (x.kind === "task" ? "To do: " : "") + x.title, x.notes || "");
    }
  }
  const out = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//WiNDS Lab Research Tracking//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "X-WR-CALNAME:" + icsEsc_(sup ? "WiNDS Lab (supervisor)" : "WiNDS Lab · " + (u.name || "me")), "X-WR-TIMEZONE:Asia/Kolkata", "REFRESH-INTERVAL;VALUE=DURATION:PT6H", "X-PUBLISHED-TTL:PT6H"];
  ev.forEach(lines => { out.push("BEGIN:VEVENT", "DTSTAMP:" + stamp); lines.forEach(l => out.push(icsFold_(l))); out.push("END:VEVENT"); });
  out.push("END:VCALENDAR");
  return out.join("\r\n") + "\r\n";
}


/* ================================================================ internal paper review
 *  reviews/<id>: { paperPath, paperTitle, owner (student key or "__sup"), reviewer (student key), due, note,
 *                  status "Assigned" | "Done", verdict, comments: [{ text, at, by, byRole, byName }] }
 *  Only the supervisor assigns or removes reviewers (any number per paper). The reviewer, every lab author of the
 *  paper (the student who added it and its lab co-authors) and the supervisor see the review and can comment; the reviewer (or supervisor) submits it with a verdict.
 *  Each review is its own thread: two reviewers of one paper don't see each other's reviews.
 */
const REVIEW_VERDICTS = ["Ready to submit", "Minor changes", "Major changes"];
/** Lab students who are authors of the reviewed paper: the one who added it plus its lab co-authors. */
function paperAuthors_(r) { const p = getDoc_(r.paperPath) || {}; return [r.owner].concat(p.coauthors || []).filter((k, i, a) => k && k !== "__sup" && a.indexOf(k) === i); }
function isPaperAuthor_(r, key) { return !!key && paperAuthors_(r).indexOf(key) >= 0; }
function isReviewer_(path, key) { return loadDocs_().list.some(d => d.path.indexOf("reviews/") === 0 && d.data && d.data.paperPath === path && d.data.reviewer === key); }
function ownerName_(owner) { if (owner === "__sup") { const s = users_().filter(x => x.role === "supervisor")[0]; return s ? s.name || "the supervisor" : "the supervisor"; } return studentName_(owner); }
function reviewerName_(k) { return studentName_(k); }
function checkReview_(d, cur) {
  const pp = String(d.paperPath || (cur && cur.paperPath) || ""), g = pp.split("/");
  const paper = getDoc_(pp);
  if (!paper || g.length !== 4 || g[2] !== "papers" || (g[0] !== "students" && g[0] !== "supervisor")) fail_("invalid-argument", "That paper no longer exists.");
  const owner = g[0] === "supervisor" ? "__sup" : g[1], reviewer = String(d.reviewer || (cur && cur.reviewer) || "");
  if (!getDoc_("students/" + reviewer)) fail_("invalid-argument", "Choose a student from the lab as the reviewer.");
  if (reviewer === owner || (paper.coauthors || []).indexOf(reviewer) >= 0) fail_("invalid-argument", studentName_(reviewer) + " is an author of this paper and can't review it.");
  if (!cur && loadDocs_().list.some(x => x.path.indexOf("reviews/") === 0 && x.data.paperPath === pp && x.data.reviewer === reviewer)) fail_("already-exists", studentName_(reviewer) + " is already reviewing this paper.");
  const due = /^\d{4}-\d{2}-\d{2}$/.test(String(d.due || "")) ? d.due : "";
  const out = { paperPath: pp, paperTitle: String(paper.title || "").slice(0, 300), owner: owner, reviewer: reviewer, due: due, note: String(d.note || "").slice(0, 1000),
    status: cur ? cur.status : "Assigned", verdict: cur ? cur.verdict || "" : "", doneOn: cur ? cur.doneOn || "" : "", comments: cur ? cur.comments || [] : [],
    assignedOn: cur ? cur.assignedOn : istToday_(), createdAt: cur ? cur.createdAt : Date.now() };
  if (cur && cur.dueReminded) out.dueReminded = cur.dueReminded;
  return out;
}
function reviewFor_(u, id) {
  const path = "reviews/" + String(id || "").replace(/[^A-Za-z0-9_.\-]/g, ""), r = getDoc_(path);
  if (!r) fail_("not-found", "This review no longer exists.");
  const k = u.role === "supervisor" ? null : u.login.slice(8);
  if (k && r.reviewer !== k && !isPaperAuthor_(r, k)) fail_("permission-denied", "You aren't part of this review.");
  return { path: path, r: r, k: k };
}
function reviewComment_(u, req) {
  const x = reviewFor_(u, req.id), text = String(req.text || "").trim();
  if (!text) fail_("invalid-argument", "Write a comment first.");
  if (text.length > 6000) fail_("invalid-argument", "Keep a comment under 6000 characters; split it into two if needed.");
  const who = u.role === "supervisor" ? "Supervisor" : (u.name || "Student");
  x.r.comments = (x.r.comments || []).concat({ text: text, at: Date.now(), by: u.login, byRole: u.role, byName: who });
  putDoc_(x.path, x.r); const rev = bumpRev_();
  safely_(() => logActivity_({ actor: u.login, actorName: who, role: u.role, student: x.path.slice(8), scope: "review", tab: "reviews",
    text: who + " commented on the review of “" + x.r.paperTitle + "”: " + (text.length > 120 ? text.slice(0, 120) + "…" : text) }));
  return { rev: rev };
}
function reviewStatus_(u, req) {
  const x = reviewFor_(u, req.id);
  if (u.role !== "supervisor" && x.r.reviewer !== x.k) fail_("permission-denied", "Only the reviewer or the supervisor can submit this review.");
  const who = u.role === "supervisor" ? "Supervisor" : (u.name || "Student");
  if (req.done) {
    const verdict = REVIEW_VERDICTS.indexOf(req.verdict) >= 0 ? req.verdict : "";
    if (!verdict) fail_("invalid-argument", "Choose a verdict: " + REVIEW_VERDICTS.join(", ") + ".");
    if (!(x.r.comments || []).some(c => c.by === u.login) && u.role !== "supervisor") fail_("invalid-argument", "Write at least one comment before submitting the review.");
    x.r.status = "Done"; x.r.verdict = verdict; x.r.doneOn = istToday_();
  } else { x.r.status = "Assigned"; x.r.doneOn = ""; }
  putDoc_(x.path, x.r); const rev = bumpRev_();
  safely_(() => logActivity_({ actor: u.login, actorName: who, role: u.role, student: x.path.slice(8), scope: "review", tab: "reviews",
    text: req.done ? reviewerName_(x.r.reviewer) + " finished reviewing “" + x.r.paperTitle + "”: " + x.r.verdict : "Review of “" + x.r.paperTitle + "” reopened" }));
  if (req.done) safely_(() => {
    const lines = [reviewerName_(x.r.reviewer) + " finished reviewing “" + x.r.paperTitle + "”.", "Verdict: " + x.r.verdict, "Read the comments on the site's Reviews tab."];
    paperAuthors_(x.r).forEach(k => sendMail_(studentEmail_(k), "Review done: " + x.r.paperTitle, studentName_(k), lines, STUDENT_LINK_()));
    sendMail_(supervisorEmail_(), "Review done: " + x.r.paperTitle, "Supervisor", lines, SUP_LINK_());
  });
  return { rev: rev };
}


/* ================================================================ alumni, weekly reports, semester goals, lab equipment */
function isAlumni_(key) { return !!key && ((getDoc_("students/" + key) || {}).status === "alumni"); }
/** Like requireUser_, for anything that changes data: alumni accounts are read-only. */
function writer_(req) {
  const u = requireUser_(req);
  if (u.role === "student" && isAlumni_(u.login.slice(8))) fail_("read-only", "Your account is read-only now that you're alumni. Ask your supervisor if something needs changing.");
  return u;
}
/** Weekly reports live at students/<key>/reports/<Monday of the week>. Students write done / next / blockers;
 *  the supervisor replies in supComment. Neither side can overwrite the other's part. */
function cleanReport_(u, week, cur, d) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(week) || new Date(week + "T00:00:00Z").getUTCDay() !== 1) fail_("invalid-argument", "A weekly report belongs to a week starting on Monday.");
  const t = x => String(x || "").trim().slice(0, 2000);
  if (u.role === "student") {
    const today = istToday_(), thisMon = addDaysStr_(today, -((new Date(today + "T00:00:00Z").getUTCDay() + 6) % 7));
    if (week > thisMon || week < addDaysStr_(thisMon, -7)) fail_("invalid-argument", "You can fill in this week's or last week's report only.");
    const out = { done: t(d.done), next: t(d.next), blockers: t(d.blockers), submittedAt: cur && cur.submittedAt ? cur.submittedAt : Date.now(), updatedAt: Date.now() };
    if (!out.done && !out.next) fail_("invalid-argument", "Write what you did this week and what's next.");
    ["supComment", "supCommentAt", "replies"].forEach(k => { if (cur && cur[k]) out[k] = cur[k]; });
    return out;
  }
  const out = Object.assign({}, cur || {}, { supComment: t(d.supComment), supCommentAt: Date.now() });
  return out;
}
/** A conversation under a weekly report: the supervisor and the report's own student can post replies (and delete their own). */
function reportReply_(u, req) {
  const key = String(req.key || ""), week = String(req.week || ""), path = "students/" + key + "/reports/" + week;
  if (u.role === "student" && u.login.slice(8) !== key) fail_("permission-denied", "You can reply only under your own reports.");
  const r = getDoc_(path); if (!r) fail_("not-found", "This report no longer exists. It may have been deleted.");
  let replies = Array.isArray(r.replies) ? r.replies.slice() : [];
  if (r.supComment) { replies.unshift({ text: r.supComment, at: r.supCommentAt || r.updatedAt || Date.now(), by: "supervisor", byRole: "supervisor", byName: "Supervisor" }); r.supComment = ""; r.supCommentAt = ""; }   // older single reply becomes the first message
  const who = u.role === "supervisor" ? "Supervisor" : (u.name || "Student"), wk = "week of " + niceWhen_(week, "").replace(/ \d{4}$/, "");
  if (req.removeAt) {
    const i = replies.findIndex(x => Number(x.at) === Number(req.removeAt));
    if (i < 0) fail_("not-found", "That reply was already removed.");
    if (u.role !== "supervisor" && replies[i].by !== u.login) fail_("permission-denied", "You can delete only your own replies.");
    replies.splice(i, 1);
  } else {
    const text = String(req.text || "").trim();
    if (!text) fail_("invalid-argument", "Write a reply first.");
    if (text.length > 4000) fail_("invalid-argument", "Keep a reply under 4000 characters.");
    replies.push({ text: text, at: Date.now(), by: u.login, byRole: u.role, byName: who });
    safely_(() => logActivity_({ actor: u.login, actorName: who, role: u.role, student: key, scope: "student", tab: "progress",
      text: (u.role === "supervisor" ? "Supervisor replied to your weekly report (" : who + " replied about the weekly report (") + wk + "): " + (text.length > 120 ? text.slice(0, 120) + "…" : text) }));
  }
  const prevRev = currentRev_();
  r.replies = replies; putDoc_(path, r);
  return { prevRev: prevRev, rev: bumpRev_(), path: path, data: r };   // the page can show the new thread without reloading everything
}
function remindLastWeek_(today) {
  const monday = addDaysStr_(today, -7), sunday = addDaysStr_(today, -1), props = PropertiesService.getScriptProperties(), flag = "RPT_LATE_" + monday;
  if (props.getProperty(flag)) return 0;
  props.setProperty(flag, "1");
  const label = fmtDate_(monday) + " – " + fmtDate_(sunday);
  let n = 0;
  loadDocs_().list.filter(d => /^students\/[^/]+$/.test(d.path) && (d.data || {}).status !== "alumni").forEach(d => {
    const key = d.path.slice(9), s = d.data || {};
    const joined = s.labJoined || (s.createdAt > 1e12 ? Utilities.formatDate(new Date(s.createdAt), TZ, "yyyy-MM-dd") : "");
    if (joined && joined > sunday) return;   // joined after that week
    if (getDoc_("students/" + key + "/reports/" + monday)) return;
    if (sendMail_(studentEmail_(key), "Last week's progress report is pending", studentName_(key), ["Your weekly progress report for last week (" + label + ") hasn't been filled in yet.", "Please fill it in today: open the Progress tab on the site and choose \u201cFill last week's report\u201d. Three short lines: what you did, what's next, and anything blocking you."], STUDENT_LINK_())) n++;
    safely_(() => logActivity_({ actor: "system", actorName: "Reminder", role: "system", student: key, scope: "student", tab: "progress", text: "Last week's progress report (" + label + ") isn't filled in yet" }));
  });
  return n;
}
function semOf_(date) { const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7)); return y + (m >= 7 ? "-2" : "-1"); }
function cleanGoal_(d) {
  const text = String(d.text || "").trim().slice(0, 300);
  if (!text) fail_("invalid-argument", "Write the goal.");
  const sem = /^\d{4}-[12]$/.test(String(d.sem || "")) ? d.sem : semOf_(istToday_());
  return Object.assign({}, d, { text: text, sem: sem, done: !!d.done, doneOn: d.done ? (d.doneOn || istToday_()) : "" });
}
function cleanVault_(d) {
  const t = (x, n) => String(x || "").trim().slice(0, n);
  const out = { name: t(d.name, 120), location: t(d.location, 120), username: t(d.username, 200), password: t(d.password, 300), url: t(d.url, 500), notes: t(d.notes, 1000), updatedAt: Date.now() };
  if (!out.name) fail_("invalid-argument", "Give the equipment a name, e.g. GPU server.");
  return out;
}
/** Friday from 5 PM (India time): one gentle reminder per week, by email and bell, to current students without this week's report.
    Monday from 9 AM: one more to anyone who still hasn't filled last week's report. */
function remindReports_(today, sup) {
  const dow = new Date(today + "T00:00:00Z").getUTCDay();
  if (dow === 1 && istHour_() >= 9) return remindLastWeek_(today);
  if (dow !== 5 || istHour_() < 17) return 0;
  const monday = addDaysStr_(today, -4), props = PropertiesService.getScriptProperties(), flag = "RPT_REMIND_" + monday;
  if (props.getProperty(flag)) return 0;
  props.setProperty(flag, "1");
  let n = 0;
  loadDocs_().list.filter(d => /^students\/[^/]+$/.test(d.path) && (d.data || {}).status !== "alumni").forEach(d => {
    const key = d.path.slice(9);
    if (getDoc_("students/" + key + "/reports/" + monday)) return;
    if (sendMail_(studentEmail_(key), "Weekly report reminder", studentName_(key), ["A gentle reminder to fill in this week's progress report: what you did, what's next, and anything blocking you. It takes two minutes.", "Open the Progress tab on the site."], STUDENT_LINK_())) n++;
    safely_(() => logActivity_({ actor: "system", actorName: "Reminder", role: "system", student: key, scope: "student", tab: "progress", text: "Reminder: this week's progress report isn't filled in yet" }));
  });
  return n;
}
