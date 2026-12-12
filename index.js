// Lost Dogs Ayrshire: the notification sender.
// The app calls this when a coordinator or admin adds a dog, asks for availability or posts an update,
// when a coordinator asks for a post to be removed, and when someone asks to join.
// It checks who is asking, works out who should be told, and sends the notification to their phones.
// It also tidies away closed cases each night, and deletes a removed volunteer when an admin asks.
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { setGlobalOptions } = require('firebase-functions/v2');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const admin = require('firebase-admin');

admin.initializeApp();
setGlobalOptions({ region: 'europe-west1', maxInstances: 2, memory: '256MiB', timeoutSeconds: 30 });

// Where the app lives. Tapping a notification opens this address.
const SITE = 'https://lostdogsayrshiredrones-netizen.github.io/Lost-Dogs-Ayrshire/';

const STATUS = { missing: 'Missing', loose: 'Loose dog', found: 'Found' };

// Send one notification to every phone belonging to the given people.
async function sendTo(uids, title, body, link, type, tag) {
  const wanted = new Set(uids);
  if (!wanted.size) return { sent: 0, failed: 0 };
  const db = admin.firestore();
  const phones = (await db.collection('devices').get()).docs.filter(d => wanted.has(d.data().uid) && d.data().token);
  if (!phones.length) return { sent: 0, failed: 0 };

  const result = await admin.messaging().sendEachForMulticast({
    tokens: phones.map(d => d.data().token),
    notification: { title, body },
    data: { type: String(type || ''), link },
    webpush: {
      // High priority so Android delivers it straight away, even when the phone is idle (battery saving
      // holds back normal-priority alerts). Kept for a day if the phone is off or out of signal.
      headers: { Urgency: 'high', TTL: '86400' },
      // tag: alerts about the same dog replace each other instead of piling up (on phones that support it).
      notification: { icon: SITE + 'icon-192.png', badge: SITE + 'icon-192.png', vibrate: [200, 100, 200, 100, 300], ...(tag ? { tag, renotify: true } : {}) },
      fcmOptions: { link }
    }
  });

  // Phones that have removed the app or switched notifications off are forgotten.
  const gone = ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'];
  await Promise.all(result.responses.map((r, i) =>
    (!r.success && r.error && gone.includes(r.error.code)) ? phones[i].ref.delete() : null));
  return { sent: result.successCount, failed: result.failureCount };
}

async function peopleWithRole(roles) {
  const snap = await admin.firestore().collection('users').where('role', 'in', roles).get();
  return snap.docs.map(d => d.id);
}

exports.notify = onCall(async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const uid = request.auth.uid;
  const db = admin.firestore();
  const me = await db.collection('users').doc(uid).get();
  if (!me.exists) throw new HttpsError('permission-denied', 'No member record.');
  const role = me.data().role;
  const type = request.data && request.data.type;

  // Someone has just created an account: tell the admins, once only.
  if (type === 'join') {
    if (role !== 'pending' || me.data().joinNotified) return { sent: 0, failed: 0 };
    await me.ref.update({ joinNotified: true });
    const name = String(me.data().name || 'Someone').slice(0, 60);
    return sendTo(await peopleWithRole(['admin', 'developer']), 'Join request', name + ' has asked to join.', SITE + '#members', 'join');
  }

  // An admin has sent a document for review: tell the developer.
  // The developer has approved or rejected one: tell the admin who added it.
  if (type === 'doc' || type === 'docReview') {
    const docId = String((request.data && request.data.docId) || '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(docId)) throw new HttpsError('invalid-argument', 'Which document?');
    const d = await db.collection('docs').doc(docId).get();
    if (!d.exists) throw new HttpsError('not-found', 'That document is not there.');
    const doc = d.data(), title = String(doc.title || 'a document').slice(0, 80), link = SITE + '#documents';
    if (type === 'doc') {
      if (!['admin', 'developer'].includes(role) || doc.addedByUid !== uid || doc.status !== 'pending') throw new HttpsError('permission-denied', 'Not allowed.');
      const devs = (await peopleWithRole(['developer'])).filter(id => id !== uid);
      return sendTo(devs, 'Document to review', String(me.data().name || 'An admin').slice(0, 60) + ' added \u201c' + title + '\u201d.', link, 'doc');
    }
    if (role !== 'developer' || !['approved', 'rejected'].includes(doc.status) || !doc.addedByUid || doc.addedByUid === uid) return { sent: 0, failed: 0 };
    return sendTo([doc.addedByUid], doc.status === 'approved' ? 'Document approved' : 'Document not approved',
      '\u201c' + title + '\u201d ' + (doc.status === 'approved' ? 'is now in the app.' : 'was not added' + (doc.rejectReason ? ': ' + String(doc.rejectReason).slice(0, 120) : '.')), link, 'docReview');
  }

  // Everything else is for coordinators and admins only.
  if (!['admin', 'developer', 'coordinator'].includes(role)) throw new HttpsError('permission-denied', 'Coordinators and admins only.');
  const dogId = String((request.data && request.data.dogId) || '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(dogId)) throw new HttpsError('invalid-argument', 'Which dog?');
  const dogSnap = await db.collection('dogs').doc(dogId).get();
  if (!dogSnap.exists) throw new HttpsError('not-found', 'That dog is not listed.');
  const dog = dogSnap.data();
  // Notifications name the place, not the dog: many dogs are added as "Unknown".
  // The name is only used when there is no place.
  const place = String(dog.lastSeenPlace || '').trim().slice(0, 80), name = String(dog.name || '').trim().slice(0, 60);
  const where = place || (/^(unknown|unnamed.*|not known|no name|n\/a|\?+)?$/i.test(name) ? '' : name);
  const say = (...parts) => parts.filter(Boolean).join('. ');
  const everyoneElse = (await peopleWithRole(['member', 'coordinator', 'admin', 'developer'])).filter(id => id !== uid);
  const link = SITE + '#dog/' + dogId, dogTag = 'lda-dog-' + dogId;
  // What the admin asked for (V6): e.g. "Needed: ground search, drones".
  const NEED_WORDS = { ground: 'ground search', drone: 'drones', scan: 'scan dog' };
  const needed = ['ground', 'drone', 'scan'].filter(n => Array.isArray(dog.availNeeds) && dog.availNeeds.includes(n)).map(n => NEED_WORDS[n]);
  const neededText = needed.length ? 'Needed: ' + needed.join(', ') : '';

  // Who is away right now (holiday or a busy time, UK time).
  const awayNowSet = async () => {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
    const away = new Set((await db.collection('holidays').get()).docs
      .filter(h => (h.data().ranges || []).some(r => r && r.from <= today && today <= r.to)).map(h => h.id));
    (await db.collection('busy').get()).docs.filter(b => busyNow(b.data())).forEach(b => away.add(b.id));
    return away;
  };
  // Keep a record of each availability request: who was asked, and who was away at the time.
  // Admins use it in Volunteer activity to see who replies. Only the server writes these.
  const recordAsk = async away => {
    try {
      await db.collection('asks').add({ dogId, dogName: name || where || 'Unknown', atMs: Date.now(), at: admin.firestore.FieldValue.serverTimestamp(),
        askedByUid: uid, needs: Array.isArray(dog.availNeeds) ? dog.availNeeds.slice(0, 3) : [], asked: everyoneElse.slice(0, 500), away: everyoneElse.filter(id => away.has(id)) });
    } catch (e) { console.error('ask not recorded', e); }
  };

  if (type === 'status') {
    // The app says a dog's status changed: a new missing or loose dog, or a dog home safe, alerts the public.
    const kind = ['missing', 'loose'].includes(dog.status) ? 'missing' : SAFE_STATUS[dog.status] ? 'safe' : null;
    return kind ? publicAlert(dogId, kind).catch(err => { console.error('Public alert failed', err); return { alerted: 0 }; }) : { alerted: 0 };
  }
  if (type === 'dog') {
    const label = STATUS[dog.status] || 'Missing';
    if (dog.askAvailability) await recordAsk(await awayNowSet());
    // Only dogs that need the team ring everyone: missing or loose, or any dog where availability is asked for.
    // Found dogs and the like are quiet: they show in the app's list without a push.
    const ring = ['missing', 'loose'].includes(dog.status) || !!dog.askAvailability;
    const sentToTeam = !ring ? { sent: 0, failed: 0, quiet: true } : await sendTo(everyoneElse, 'New dog: ' + label, say(where, dog.askAvailability ? (neededText ? 'Can you help? Please give your availability. ' + neededText : 'Can you help? Please give your availability.') : '') || 'Open the app for details.', link, 'dog', dogTag);
    // A new missing or loose dog: alert the public who follow its area (never stops the team's alert).
    if (['missing', 'loose'].includes(dog.status)) await publicAlert(dogId, 'missing').catch(err => console.error('Public alert failed', err));
    return sentToTeam;
  }
  if (type === 'availability') {
    // Nobody is asked while they are on holiday or marked busy (My Availability), in UK time.
    const away = await awayNowSet();
    await recordAsk(away);
    return sendTo(everyoneElse.filter(id => !away.has(id)), 'Availability needed', say(where, neededText || 'Can you help with this search?'), link, 'availability', dogTag);
  }
  // A coordinator has asked for a dog's post to be removed: tell the admins.
  if (type === 'removal') {
    const admins = (await peopleWithRole(['admin', 'developer'])).filter(id => id !== uid);
    const who = String(me.data().name || 'A coordinator').slice(0, 60);
    return sendTo(admins, 'Removal request', who + ' has asked to remove ' + (where ? 'the post for ' + where : 'a post') + '.', link, 'removal');
  }
  // A coordinator or admin has posted an update on a dog's page.
  if (type === 'update') {
    const updateId = String((request.data && request.data.updateId) || '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(updateId)) throw new HttpsError('invalid-argument', 'Which update?');
    const update = await db.collection('dogs').doc(dogId).collection('updates').doc(updateId).get();
    if (!update.exists) throw new HttpsError('not-found', 'That update is not there.');
    const text = String(update.data().text || '').replace(/\s+/g, ' ').trim();
    // Updates go only to the people on this search: whoever added the dog or asked for availability,
    // and everyone who said they can help. Everyone else reads it on the dog's page.
    const involved = new Set([dog.createdByUid, dog.availabilityAskedByUid].filter(Boolean));
    (await db.collection('dogs').doc(dogId).collection('availability').get()).docs
      .forEach(a => { if (a.data().status && a.data().status !== 'no') involved.add(a.id); });
    const team = new Set(everyoneElse);
    return sendTo([...involved].filter(id => id !== uid && team.has(id)), where ? 'Update: ' + where : 'Dog update', text.length > 160 ? text.slice(0, 157) + '...' : text, link, 'update', dogTag);
  }
  throw new HttpsError('invalid-argument', 'Unknown request.');
});

// ---- Closed cases tidy themselves away ----
// Once a day, any dog that has been closed (Reunited, Home safe, No further sightings, Paws down)
// for more than 30 days is deleted, together with its photos, posters, updates, sightings and availability.
// Reopening a dog (changing it back to Missing, Loose dog or Found) stops the clock.
const CLOSED = ['reunited', 'home-safe', 'no-further-sightings', 'paws-down', 'merged', 'closed-safe'];   // merged duplicates go too
const KEEP_DAYS = 30;
const millis = ts => (ts && typeof ts.toMillis === 'function') ? ts.toMillis() : 0;

// ---- Loose dogs with no activity for 24 hours become "No further sightings" ----
// Activity is anything that happens on the dog: a sighting, an update or note, a status change, edited details,
// or someone pressing "Keep open for another 24 hours". About 2 hours before, the coordinators get an alert so
// they can keep it open. At 24 hours the status changes, and if the dog was posted from the app its Facebook
// post gets the No Further Sightings message at the top and the No Further Sightings poster (plus the dog's photo).
// Checked every hour, with the safe-dogs check below.
const QUIET_MS = 24 * 3600e3, QUIET_WARN_MS = 22 * 3600e3;
const NFS_POSTER = 'https://lostdogsayrshire.org.uk/posters/no-further-sightings.jpg';
const NFS_TEXT = '\ud83d\udc9b\ud83d\udc9cNo Further Sightings\ud83d\udc9c\ud83d\udc9b\n\nWe have received no further sightings in the last 24 hours for this dog.\nA huge thank you to everyone who shared, kept an eye out and supported.';
async function lastActivity(ref, d) {
  const latest = async name => { try { const q = await ref.collection(name).orderBy('createdAt', 'desc').limit(1).get(); return q.empty ? 0 : millis(q.docs[0].data().createdAt); } catch (e) { return 0; } };
  return Math.max(millis(d.createdAt), millis(d.statusAt), millis(d.updatedAt), millis(d.keepOpenAt), await latest('updates'), await latest('sightings'));
}
async function quietLooseDogs() {
  const db = admin.firestore(), now = Date.now();
  const loose = await db.collection('dogs').where('status', '==', 'loose').get();
  for (const doc of loose.docs) {
    const d = doc.data(), since = await lastActivity(doc.ref, d);
    if (!since) continue;
    const quiet = now - since, place = String(d.lastSeenPlace || '').trim();
    if (quiet >= QUIET_MS) { await quietOne(doc.ref, d).catch(err => console.error('No further sightings failed for', doc.id, err && err.message)); continue; }
    // Heads-up about 2 hours before, once for each quiet spell.
    if (quiet >= QUIET_WARN_MS && !(millis(d.quietWarnedAt) > since)) {
      const closeAt = new Date(since + QUIET_MS).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
      await doc.ref.update({ quietWarnedAt: admin.firestore.FieldValue.serverTimestamp() });
      await sendTo(await peopleWithRole(['coordinator', 'admin', 'developer']), 'No further sightings soon',
        'The loose dog' + (place ? ' in ' + place : '') + ' will be marked No further sightings at about ' + closeAt + '. Tap to keep it open.', SITE + '#dog/' + doc.id, 'quiet').catch(() => {});
    }
  }
}
// The No Further Sightings poster: the copy that travels with the server first, the website's copy as a back-up.
async function nfsPoster() {
  try { return require('fs').readFileSync(require('path').join(__dirname, 'no-further-sightings.jpg')).toString('base64'); } catch (e) {}
  try { const res = await fetch(NFS_POSTER); if (res.ok) return Buffer.from(await res.arrayBuffer()).toString('base64'); } catch (e) {}
  return '';
}
// The dog's photo as it was posted. 1) the copy kept when the app posted it; 2) the photo straight from the Facebook post
// itself (its second picture, after the poster); 3) the dog's photo in the app. Empty if none of these exist.
async function postedDogPhoto(ref, postId, token) {
  try { const ph = await ref.collection('images').doc('fbphoto').get(); if (ph.exists && ph.data().data) return String(ph.data().data).split(',')[1]; } catch (e) {}
  try {
    const att = await graph('GET', postId, { fields: 'attachments{media,subattachments{media}}', access_token: token });
    const a = att.attachments && att.attachments.data && att.attachments.data[0];
    const subs = (a && a.subattachments && a.subattachments.data) || [];
    const src = subs[1] && subs[1].media && subs[1].media.image && subs[1].media.image.src;
    if (src) { const res = await fetch(src); if (res.ok) return Buffer.from(await res.arrayBuffer()).toString('base64'); }
  } catch (e) { console.warn('Could not fetch the photo from the Facebook post:', e.message); }
  try { const m = await ref.collection('images').doc('main').get(); if (m.exists && m.data().data) return String(m.data().data).split(',')[1]; } catch (e) {}
  return '';
}
async function quietOne(ref, d) {
  const db = admin.firestore(), FV = admin.firestore.FieldValue;
  await ref.update({ status: 'no-further-sightings', statusBy: 'Automatic (24 hours with no activity)', statusByUid: '', statusAt: FV.serverTimestamp(), updatedAt: FV.serverTimestamp() });
  let fbNote = '';
  if (d.fbPostId) {
    try {
      const secret = await db.collection('fbsecret').doc('page').get();
      if (!secret.exists || !secret.data().token) throw new Error('Facebook is not linked');
      const token = secret.data().token;
      let current = '';
      try { current = String((await graph('GET', d.fbPostId, { fields: 'message', access_token: token })).message || ''); } catch (e) { current = String(d.fbMessage || ''); }
      const original = current.includes(FB_SPLIT) ? current.slice(current.indexOf(FB_SPLIT) + FB_SPLIT.length) : current;
      const message = original ? NFS_TEXT + FB_SPLIT + original : NFS_TEXT;
      // The No Further Sightings poster and the dog's photo. Each has back-ups, so one missing piece never stops the pictures changing.
      let pictures = null, why = '';
      try {
        const posterB64 = await nfsPoster();
        const photoB64 = await postedDogPhoto(ref, d.fbPostId, token);
        if (!posterB64) why = 'the No Further Sightings poster could not be found';
        else pictures = await fbSwapPictures(d.fbPostId, secret.data().pageId, token, message, photoB64 ? [posterB64, photoB64] : [posterB64]);
        if (pictures && !pictures.changed) why = pictures.reason || 'Facebook refused the pictures';
      } catch (e) { why = e.message; console.warn('No further sightings: pictures not changed:', e.message); }
      if (!pictures || !pictures.changed) await graph('POST', d.fbPostId, new URLSearchParams({ message, access_token: token }));
      await ref.update({ fbUpdateStatus: 'no-further-sightings', fbUpdatedAt: FV.serverTimestamp(), fbUpdatedBy: 'Automatic',
        ...(pictures && pictures.changed ? { fbPosterAt: FV.serverTimestamp() } : {}) });
      fbNote = pictures && pictures.changed ? ' The Facebook post was updated with the No Further Sightings poster.'
        : pictures && pictures.noPictures ? ' The Facebook post was updated, but Facebook didn\u2019t accept the new pictures and the post now has no pictures.'
        : ' The Facebook post was updated (text only; its pictures were not changed' + (why ? ': ' + String(why).slice(0, 120) : '') + ').';
    } catch (err) { fbNote = ' The Facebook post could not be updated: ' + String((err.fb && err.fb.message) || err.message || '').slice(0, 120); }
  }
  await ref.collection('updates').add({ kind: 'status', from: 'loose', to: 'no-further-sightings',
    text: 'Marked No further sightings automatically: no activity for 24 hours.' + fbNote, byName: 'Automatic', byUid: '', createdAt: FV.serverTimestamp() });
}

// ---- Found dogs that are safe (vet, police, kennels, dog warden) close themselves after 2 days ----
// The dog keeps its tag ("Safe with vet" etc.). It moves to Closed in the app, and shows in amber on the
// website for 2 more days so an owner can still come forward. Checked every hour.
const SAFE_PLACES = ['Safe with vet', 'Safe at police station', 'Safe at kennels', 'Safe with dog warden'];
const AUTO_CLOSE_MS = 2 * 24 * 3600e3;
exports.autoCloseSafeDogs = onSchedule({ schedule: 'every 1 hours', timeZone: 'Europe/London', timeoutSeconds: 300, memory: '512MiB' }, async () => {
  await quietLooseDogs().catch(err => console.error('Loose dog check failed:', err && err.message));
  const db = admin.firestore();
  const found = await db.collection('dogs').where('status', '==', 'found').get();
  let closed = 0;
  for (const doc of found.docs) {
    const d = doc.data();
    if (!SAFE_PLACES.includes(d.foundWhere)) continue;
    const since = millis(d.foundWhereAt) || millis(d.statusAt) || millis(d.updatedAt) || millis(d.createdAt);
    if (!since || Date.now() - since < AUTO_CLOSE_MS) continue;
    await doc.ref.update({ status: 'closed-safe', statusBy: 'Automatic (safe for 2 days)', statusByUid: '', statusAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    await doc.ref.collection('updates').add({ kind: 'status', from: 'found', to: 'closed-safe',
      text: 'Closed automatically: ' + d.foundWhere.toLowerCase() + ' for 2 days. Still shown on the website for 2 more days in case the owner comes forward.',
      byName: 'Automatic', byUid: '', createdAt: admin.firestore.FieldValue.serverTimestamp() });
    closed++;
  }
  if (closed) console.log('Auto-closed ' + closed + ' safe found dog(s).');
});

exports.tidyClosedDogs = onSchedule({ schedule: 'every day 03:00', timeZone: 'Europe/London' }, async () => {
  const db = admin.firestore();
  const cutoff = Date.now() - KEEP_DAYS * 24 * 3600 * 1000;
  const closed = await db.collection('dogs').where('status', 'in', CLOSED).get();
  let removed = 0;
  for (const dog of closed.docs) {
    const d = dog.data();
    const closedAt = millis(d.statusAt) || millis(d.updatedAt) || millis(d.createdAt);   // older dogs have no closing date, so use the last change
    if (closedAt && closedAt < cutoff) { await db.recursiveDelete(dog.ref); removed++; }
  }
  console.log('Closed cases removed:', removed);
  await tidyReports();   // public reports: see further down
});

// ---- Delete a volunteer for good ----
// Only an admin (or the developer) can do this, and only for someone whose access has already been removed.
// It deletes their member record, profile, signed agreement, SOP sign-offs, availability replies,
// registered phones and their sign-in, so the email address can sign up afresh if they ever return.
// Names written into dog updates and sightings stay, as a record of the searches they helped with.
exports.deleteVolunteer = onCall(async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const db = admin.firestore();
  const me = await db.collection('users').doc(request.auth.uid).get();
  if (!me.exists || !['admin', 'developer'].includes(me.data().role)) throw new HttpsError('permission-denied', 'Admins only.');
  const uid = String((request.data && request.data.uid) || '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid) || uid === request.auth.uid) throw new HttpsError('invalid-argument', 'Which volunteer?');
  const user = await db.collection('users').doc(uid).get();
  if (!user.exists) throw new HttpsError('not-found', 'That person is not on the members list.');
  if (user.data().role !== 'blocked') throw new HttpsError('failed-precondition', 'Remove their access first.');

  const gone = [];
  const drop = async ref => { await ref.delete(); gone.push(ref.path); };
  await drop(db.collection('profiles').doc(uid));
  await drop(db.collection('holidays').doc(uid));
  await drop(db.collection('busy').doc(uid));
  await drop(db.collection('agreements').doc(uid));
  for (const d of (await db.collection('sopReads').where('uid', '==', uid).get()).docs) await drop(d.ref);
  for (const d of (await db.collection('devices').where('uid', '==', uid).get()).docs) await drop(d.ref);
  for (const dog of (await db.collection('dogs').get()).docs) await drop(dog.ref.collection('availability').doc(uid));
  await drop(user.ref);
  try { await admin.auth().deleteUser(uid); }
  catch (e) { if (!e || e.code !== 'auth/user-not-found') throw new HttpsError('internal', 'Their records were deleted but their sign-in could not be. Try again.'); }
  return { deleted: true };
});

// ---- Facebook: post a poster to the Lost Dogs Ayrshire Page ----
// The Page's key is kept in fbsecret/page, which the app itself can never read (the security rules
// allow no access at all). Only these functions use it. settings/facebook holds what the app may show:
// whether a Page is linked, its name and when.
const GRAPH = 'https://graph.facebook.com/';
const FB_ROLES = ['coordinator', 'admin', 'developer'];

async function graph(method, path, params) {
  const url = GRAPH + path;
  let res;
  if (method === 'GET') res = await fetch(url + '?' + new URLSearchParams(params));
  else res = await fetch(url, { method, body: params });
  let json = {};
  try { json = await res.json(); } catch (e) {}
  if (!res.ok || json.error) {
    const e = json.error || {};
    const err = new Error(e.message || ('Facebook said ' + res.status));
    err.fb = e;
    throw err;
  }
  return json;
}
// Turn a Facebook problem into a message a volunteer can act on.
function fbProblem(err) {
  const e = (err && err.fb) || {};
  if (e.code === 190 || e.code === 102 || e.type === 'OAuthException' && /session|token|expired|password/i.test(e.message || ''))
    return new HttpsError('failed-precondition', 'The Facebook link needs renewing. Ask the developer to link Facebook again.');
  if (e.code === 10 || e.code === 200 || (e.code >= 200 && e.code < 300))
    return new HttpsError('permission-denied', 'Facebook did not allow the post. Ask the developer to link Facebook again.');
  if (e.code === 4 || e.code === 17 || e.code === 32 || e.code === 368)
    return new HttpsError('resource-exhausted', 'Facebook is limiting posts right now. Please try again later.');
  return new HttpsError('unavailable', 'Facebook could not be reached' + (e.message ? ': ' + String(e.message).slice(0, 200) : '.'));
}
async function caller(request, roles) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const me = await admin.firestore().collection('users').doc(request.auth.uid).get();
  if (!me.exists || !roles.includes(me.data().role)) throw new HttpsError('permission-denied', 'Not allowed.');
  return { uid: request.auth.uid, name: String(me.data().name || '').slice(0, 80) };
}

// The developer links (or unlinks) the Page. They paste the App ID and App secret from their Meta app
// and a user token from the Graph API Explorer; this swaps it for a Page key that does not expire.
exports.facebookLink = onCall({ timeoutSeconds: 60 }, async request => {
  const me = await caller(request, ['developer']);
  const db = admin.firestore(), d = request.data || {};
  if (d.unlink) {
    await db.collection('fbsecret').doc('page').delete();
    await db.collection('settings').doc('facebook').set({ connected: false, unlinkedAt: admin.firestore.FieldValue.serverTimestamp(), unlinkedBy: me.name });
    return { unlinked: true };
  }
  const appId = String(d.appId || '').trim(), appSecret = String(d.appSecret || '').trim(), userToken = String(d.userToken || '').trim();
  if (!/^\d{5,25}$/.test(appId)) throw new HttpsError('invalid-argument', 'The App ID should be a long number.');
  if (!/^[A-Za-z0-9]{16,64}$/.test(appSecret)) throw new HttpsError('invalid-argument', 'The App secret does not look right.');
  if (userToken.length < 20 || /\s/.test(userToken)) throw new HttpsError('invalid-argument', 'The access token does not look right.');
  let pages;
  try {
    const long = await graph('GET', 'oauth/access_token', { grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret, fb_exchange_token: userToken });
    pages = (await graph('GET', 'me/accounts', { fields: 'id,name,access_token,tasks', limit: '100', access_token: long.access_token })).data || [];
  } catch (err) {
    throw new HttpsError('failed-precondition', 'Facebook did not accept those details' + (err.fb && err.fb.message ? ': ' + String(err.fb.message).slice(0, 200) : '.'));
  }
  pages = pages.filter(p => p.access_token);
  if (!pages.length) throw new HttpsError('failed-precondition', 'No Pages were found. Make sure you ticked your Page and the three permissions when making the token.');
  const pageId = String(d.pageId || '');
  const page = pageId ? pages.find(p => p.id === pageId) : (pages.length === 1 ? pages[0] : null);
  if (!page) return { choose: pages.map(p => ({ id: p.id, name: p.name })) };
  if (Array.isArray(page.tasks) && !page.tasks.includes('CREATE_CONTENT'))
    throw new HttpsError('permission-denied', 'Your account cannot post on ' + page.name + '. You need full control of the Page.');
  await db.collection('fbsecret').doc('page').set({ pageId: page.id, pageName: page.name, token: page.access_token, linkedAt: admin.firestore.FieldValue.serverTimestamp(), linkedBy: me.name });
  await db.collection('settings').doc('facebook').set({ connected: true, pageId: page.id, pageName: page.name, linkedAt: admin.firestore.FieldValue.serverTimestamp(), linkedBy: me.name });
  return { linked: true, pageName: page.name };
});

// Coordinators and admins post a poster (and optionally the dog's photo) with its text.
exports.facebookPost = onCall({ timeoutSeconds: 120, memory: '512MiB' }, async request => {
  const me = await caller(request, FB_ROLES);
  const db = admin.firestore(), d = request.data || {};
  const message = String(d.message || '').trim();
  const images = Array.isArray(d.images) ? d.images : [];
  if (!message) throw new HttpsError('invalid-argument', 'Write the post text first.');
  if (message.length > 5000) throw new HttpsError('invalid-argument', 'The post text is too long.');
  if (images.length < 1 || images.length > 2 || !images.every(b => typeof b === 'string' && /^[A-Za-z0-9+/=]+$/.test(b) && b.length < 6e6))
    throw new HttpsError('invalid-argument', 'The pictures could not be read.');
  const dogId = d.dogId ? String(d.dogId) : '';
  if (dogId && !/^[A-Za-z0-9_-]{1,64}$/.test(dogId)) throw new HttpsError('invalid-argument', 'Which dog?');
  const dogRef = dogId ? db.collection('dogs').doc(dogId) : null;
  const dogSnap0 = dogRef ? await dogRef.get() : null;
  if (dogRef && !dogSnap0.exists) throw new HttpsError('not-found', 'That dog is not listed.');
  // The daily round-up (admins only): remember when it went out and which dogs were in it.
  const roundup = !dogId && d.roundup && Array.isArray(d.roundup.dogIds) ? d.roundup.dogIds.filter(x => typeof x === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(x)).slice(0, 60) : null;
  if (roundup) await caller(request, ['admin', 'developer']);
  const secret = await db.collection('fbsecret').doc('page').get();
  if (!secret.exists || !secret.data().token) throw new HttpsError('failed-precondition', 'Facebook is not linked yet. Ask the developer to link it.');
  const { pageId, token } = secret.data();

  const photo = async (b64, published, caption) => {
    const form = new FormData();
    form.append('source', new Blob([Buffer.from(b64, 'base64')], { type: 'image/jpeg' }), 'poster.jpg');
    form.append('published', published ? 'true' : 'false');
    if (caption) form.append('caption', caption);
    form.append('access_token', token);
    return graph('POST', pageId + '/photos', form);
  };
  let postId;
  try {
    if (images.length === 1) {
      const r = await photo(images[0], true, message);
      postId = r.post_id || r.id;
    } else {
      const ids = [];
      for (const b of images) ids.push((await photo(b, false)).id);
      const form = new URLSearchParams({ message, access_token: token });
      ids.forEach((id, i) => form.append('attached_media[' + i + ']', JSON.stringify({ media_fbid: id })));
      postId = (await graph('POST', pageId + '/feed', form)).id;
    }
  } catch (err) { throw fbProblem(err); }

  const parts = String(postId || '').split('_');
  const link = parts.length === 2 ? 'https://www.facebook.com/' + parts[0] + '/posts/' + parts[1] : 'https://www.facebook.com/' + postId;
  const what = String(d.label || 'poster').slice(0, 60);
  if (dogRef) {
    // Keep the dog's photo exactly as posted (with its watermark), so an automatic update can use it again.
    if (images.length === 2 && images[1].length < 900000) await dogRef.collection('images').doc('fbphoto').set({ kind: 'fbphoto', data: 'data:image/jpeg;base64,' + images[1], at: admin.firestore.FieldValue.serverTimestamp() }).catch(() => {});
    await dogRef.update({ fbPostId: postId, fbLink: link, fbMessage: message, fbPostedAt: admin.firestore.FieldValue.serverTimestamp(), fbPostedBy: me.name,
      fbUpdateStatus: '', fbUpdatedAt: null, fbUpdatedBy: '', fbPostedKey: updateKeyOf(dogSnap0.data()) });   // what the post already shows
    await dogRef.collection('updates').add({ kind: 'facebook', text: 'Posted to the Facebook Page (' + what + ').', byName: me.name, byUid: me.uid, createdAt: admin.firestore.FieldValue.serverTimestamp() });
  }
  if (roundup) await db.collection('settings').doc('roundup').set({ at: admin.firestore.FieldValue.serverTimestamp(), by: me.name, link, dogIds: roundup, count: roundup.length });
  return { postId, link };
});

// When a dog's case moves on (Found, Reunited, Home safe and so on), put the news at the top of the
// original Facebook post. The original text stays underneath; a later update replaces the earlier one.
const FB_SPLIT = '\n\n\u2B07\uFE0F Original post \u2B07\uFE0F\n\n';
// Which Facebook update a dog's status counts as: Safe at kennels, vet or police station, and Safe with finder, have their own wording.
const CARE_KEY = { 'Safe at kennels': 'found-kennels', 'Safe with vet': 'found-vets', 'Safe at police station': 'found-police', 'Safe with finder (LDA)': 'found-finder' };
const updateKeyOf = dog => (dog && dog.status === 'found' && CARE_KEY[dog.foundWhere]) ? CARE_KEY[dog.foundWhere] : String((dog && dog.status) || '');
const UPDATE_LABEL = { missing: 'New poster', loose: 'New photo', 'found-finder': 'Safe with finder (LDA)', 'found-kennels': 'Safe at kennels', 'found-vets': 'Safe with vet', 'found-police': 'Safe at police station', found: 'Found', reunited: 'Reunited', 'home-safe': 'Home safe', 'no-further-sightings': 'No further sightings', 'paws-down': 'Paws down' };
// Swap a post's pictures (and set its text) in one go. Facebook has no documented way to do this, but testing
// (10 Nov 2026) showed: the first try fails and clears the old pictures, and a second try then attaches the new
// ones. So: try, and if Facebook refuses, wait a moment and try once more with fresh uploads. Afterwards, if it
// still failed, the post is checked so we can say plainly whether it was left with no pictures.
// images: base64 JPEGs (1 or 2). Returns { changed, tries, reason?, noPictures? }.
async function fbSwapPictures(postId, pageId, token, message, images) {
  const attempt = async () => {
    const ids = [];
    try {
      for (const b of images) {
        const form = new FormData();
        form.append('source', new Blob([Buffer.from(b, 'base64')], { type: 'image/jpeg' }), 'poster.jpg');
        form.append('published', 'false'); form.append('access_token', token);
        ids.push((await graph('POST', pageId + '/photos', form)).id);
      }
      const form = new URLSearchParams({ message, access_token: token });
      ids.forEach((id, i) => form.append('attached_media[' + i + ']', JSON.stringify({ media_fbid: id })));
      await graph('POST', postId, form);
      return null;
    } catch (err) {
      for (const id of ids) await graph('DELETE', id + '?access_token=' + encodeURIComponent(token)).catch(() => {});   // tidy the unused uploads
      const e = err.fb || {};
      console.warn('Facebook picture update refused:', e.code, e.message);
      return String(e.message || err.message || 'Facebook refused').slice(0, 200);
    }
  };
  let reason = await attempt(), tries = 1;
  if (reason) { await new Promise(r => setTimeout(r, 2500)); reason = await attempt(); tries = 2; }
  const pictures = reason ? { changed: false, reason, tries } : { changed: true, tries };
  if (!pictures.changed) {
    try {
      const att = await graph('GET', postId, { fields: 'attachments{media,subattachments}', access_token: token });
      pictures.noPictures = !(att.attachments && att.attachments.data && att.attachments.data.length);
    } catch (e) {}
  }
  return pictures;
}

exports.facebookUpdate = onCall({ timeoutSeconds: 120, memory: '512MiB' }, async request => {
  const me = await caller(request, FB_ROLES);
  const db = admin.firestore(), d = request.data || {};
  const dogId = String(d.dogId || '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(dogId)) throw new HttpsError('invalid-argument', 'Which dog?');
  const text = String(d.text || '').trim();
  // Pictures only (a missing or loose dog's new poster or photo): the post's text is left exactly as it is.
  const picturesOnly = d.picturesOnly === true;
  if (picturesOnly && !(Array.isArray(d.images) && d.images.length)) throw new HttpsError('invalid-argument', 'There is no new picture to put on the post.');
  if (!text && !picturesOnly) throw new HttpsError('invalid-argument', 'Write the update first.');
  if (text.length > 3000) throw new HttpsError('invalid-argument', 'The update is too long.');
  const dogRef = db.collection('dogs').doc(dogId), dogSnap = await dogRef.get();
  if (!dogSnap.exists) throw new HttpsError('not-found', 'That dog is not listed.');
  const dog = dogSnap.data();
  if (!dog.fbPostId) throw new HttpsError('failed-precondition', 'This dog has not been posted to Facebook from the app.');
  const secret = await db.collection('fbsecret').doc('page').get();
  if (!secret.exists || !secret.data().token) throw new HttpsError('failed-precondition', 'Facebook is not linked yet. Ask the developer to link it.');
  const token = secret.data().token;
  let current = '';
  try { current = String((await graph('GET', dog.fbPostId, { fields: 'message', access_token: token })).message || ''); }
  catch (err) {
    const e = err.fb || {};
    if (e.code === 100 && /does not exist|cannot be loaded|Unsupported get request/i.test(e.message || ''))
      throw new HttpsError('not-found', 'The original Facebook post could not be found. It may have been deleted on Facebook.');
    if (!dog.fbMessage) throw fbProblem(err);
  }
  if (!current) current = String(dog.fbMessage || '');
  const original = current.includes(FB_SPLIT) ? current.slice(current.indexOf(FB_SPLIT) + FB_SPLIT.length) : current;
  const message = picturesOnly ? current : original ? text + FB_SPLIT + original : text;
  const images = Array.isArray(d.images) ? d.images : [];
  let pictures = null;
  if (images.length) {
    if (images.length > 2 || !images.every(b => typeof b === 'string' && /^[A-Za-z0-9+/=]+$/.test(b) && b.length < 6e6))
      throw new HttpsError('invalid-argument', 'The pictures could not be read.');
    pictures = await fbSwapPictures(dog.fbPostId, secret.data().pageId, token, message, images);
    if (pictures.changed && images.length === 2 && images[1].length < 900000)
      await dogRef.collection('images').doc('fbphoto').set({ kind: 'fbphoto', data: 'data:image/jpeg;base64,' + images[1], at: admin.firestore.FieldValue.serverTimestamp() }).catch(() => {});
  }
  if (!picturesOnly && (!pictures || !pictures.changed)) try { await graph('POST', dog.fbPostId, new URLSearchParams({ message, access_token: token })); }
  catch (err) {
    const e = err.fb || {};
    if (e.code === 100) throw new HttpsError('failed-precondition', 'Facebook would not let this post be edited' + (e.message ? ': ' + String(e.message).slice(0, 160) : '.'));
    throw fbProblem(err);
  }
  if (picturesOnly) {
    if (pictures.changed) await dogRef.update({ fbPosterAt: admin.firestore.FieldValue.serverTimestamp() });
    await dogRef.collection('updates').add({ kind: 'facebook', text: pictures.changed ? 'Facebook post picture updated (new ' + (dog.status === 'loose' ? 'photo' : 'poster') + '); the text was left as it was.'
      : pictures.noPictures ? 'The new picture was not accepted by Facebook and the post now has no pictures.' : 'Facebook would not change the post\u2019s picture.', byName: me.name, byUid: me.uid, createdAt: admin.firestore.FieldValue.serverTimestamp() });
    return { updated: !!pictures.changed, link: dog.fbLink || '', pictures, picturesOnly: true };
  }
  // A Found dog that is safe at kennels (or with the finder) has its own wording, so it counts as its own update.
  const key = updateKeyOf(dog);
  const label = UPDATE_LABEL[key] || String(dog.status || 'update');
  await dogRef.update({ fbUpdateStatus: key, fbUpdatedAt: admin.firestore.FieldValue.serverTimestamp(), fbUpdatedBy: me.name,
    ...(pictures && pictures.changed ? { fbPosterAt: admin.firestore.FieldValue.serverTimestamp() } : {}) });   // the post now has the latest poster/photo
  await dogRef.collection('updates').add({ kind: 'facebook', text: 'Facebook post updated (' + label + ')' + (pictures ? (pictures.changed ? ', with the new poster' : pictures.noPictures ? '; the new pictures were not accepted and the post now has no pictures' : '; the pictures could not be changed') : '') + '.', byName: me.name, byUid: me.uid, createdAt: admin.firestore.FieldValue.serverTimestamp() });
  return { updated: true, link: dog.fbLink || '', pictures };
});

// ---- Merge a duplicate dog into the one being kept (admins) ----
// Updates and sightings are copied across, and availability answers too (if someone answered on both,
// their latest answer is kept). The duplicate is then closed as "merged", so it drops off every list and
// is tidied away with the closed cases. Its Facebook post: moved to the kept dog if that one has none;
// otherwise deleted on Facebook if the admin asks (the app made it, so it can), or a reminder is left on
// the kept dog's page to remove it by hand.
const FB_FIELDS = ['fbPostId', 'fbLink', 'fbPostedAt', 'fbPostedBy', 'fbMessage', 'fbUpdateStatus', 'fbUpdatedAt', 'fbUpdatedBy', 'fbPosterAt', 'fbPostedKey'];
exports.mergeDogs = onCall({ timeoutSeconds: 120 }, async request => {
  const me = await caller(request, ['admin', 'developer']);
  const db = admin.firestore(), d = request.data || {}, S = admin.firestore.FieldValue;
  const fromId = String(d.fromId || ''), intoId = String(d.intoId || ''), okId = x => /^[A-Za-z0-9_-]{1,64}$/.test(x);
  if (!okId(fromId) || !okId(intoId) || fromId === intoId) throw new HttpsError('invalid-argument', 'Choose the dog to keep.');
  const fromRef = db.collection('dogs').doc(fromId), intoRef = db.collection('dogs').doc(intoId);
  const [fs, is] = await Promise.all([fromRef.get(), intoRef.get()]);
  if (!fs.exists || !is.exists) throw new HttpsError('not-found', 'One of these dogs is no longer listed.');
  const from = fs.data(), into = is.data();
  if (from.status === 'merged') throw new HttpsError('failed-precondition', 'This dog has already been merged.');
  if (into.status === 'merged') throw new HttpsError('failed-precondition', 'That dog was itself merged into another. Choose a different one.');

  const moved = { updates: 0, sightings: 0, availability: 0 };
  for (const name of ['updates', 'sightings']) {
    const snap = await fromRef.collection(name).get();
    let batch = db.batch(), n = 0;
    for (const doc of snap.docs) {
      batch.set(intoRef.collection(name).doc(), { ...doc.data(), mergedFrom: fromId });
      moved[name]++;
      if (++n === 400) { await batch.commit(); batch = db.batch(); n = 0; }
    }
    if (n) await batch.commit();
  }
  const answeredAt = x => millis(x.updatedAt) || millis(x.createdAt);
  for (const doc of (await fromRef.collection('availability').get()).docs) {
    const target = intoRef.collection('availability').doc(doc.id), cur = await target.get();
    if (!cur.exists || answeredAt(doc.data()) > answeredAt(cur.data())) { await target.set(doc.data()); moved.availability++; }
  }

  // Facebook
  const result = { fbMoved: false, fbDeleted: false, reminder: false };
  const intoChange = { updateCount: S.increment(moved.updates + 1), lastUpdateAt: S.serverTimestamp(), updatedAt: S.serverTimestamp() };
  if (from.fbPostId && !into.fbPostId) {
    FB_FIELDS.forEach(k => { if (from[k] !== undefined) intoChange[k] = from[k]; });
    result.fbMoved = true;
  } else if (from.fbPostId) {
    if (d.deleteFacebook === true) {
      try {
        const secret = await db.collection('fbsecret').doc('page').get();
        if (!secret.exists || !secret.data().token) throw new Error('Facebook is not linked');
        await graph('DELETE', from.fbPostId + '?' + new URLSearchParams({ access_token: secret.data().token }));
        result.fbDeleted = true;
      } catch (err) {
        const e = err.fb || {};
        if (e.code === 100 && /does not exist|cannot be loaded|Unsupported delete request/i.test(e.message || '')) result.fbDeleted = true;   // already gone
        else console.warn('Duplicate Facebook post not deleted:', err && err.message);
      }
    }
    result.reminder = !result.fbDeleted;
  } else if (d.remind === true) result.reminder = true;   // posted on Facebook some other way
  if (result.reminder) intoChange.fbCleanup = { name: String(from.name || ''), link: String(from.fbLink || ''), by: me.name, at: Date.now() };

  const text = 'Duplicate merged: ' + (from.name || 'a dog') + (from.createdBy ? ' (added by ' + from.createdBy + ')' : '') + ' was merged into this dog by ' + me.name + '. '
    + 'Moved across: ' + moved.updates + (moved.updates === 1 ? ' update, ' : ' updates, ') + moved.sightings + (moved.sightings === 1 ? ' sighting.' : ' sightings.')
    + (result.fbMoved ? ' Its Facebook post now belongs to this dog.' : result.fbDeleted ? ' Its Facebook post was deleted.' : result.reminder ? ' Its Facebook post still needs removing on Facebook.' : '');
  await intoRef.collection('updates').add({ kind: 'merge', text, byName: me.name, byUid: me.uid, createdAt: S.serverTimestamp() });
  await intoRef.update(intoChange);
  await fromRef.update({ status: 'merged', mergedInto: intoId, mergedIntoName: String(into.name || ''), mergedBy: me.name, mergedAt: S.serverTimestamp(),
    statusBy: me.name, statusAt: S.serverTimestamp(), askAvailability: false, updatedAt: S.serverTimestamp() });
  return { ok: true, moved, ...result };
});

// ============================================================
//  Public reporting website (report.html)
// ============================================================
// Members of the public can see the dogs we are looking for (photo, name, area and status only) and send
// a report: a lost dog, a loose dog, a found dog, or a sighting of a dog from our posts.
// Reports never go straight into the database from the website: they come through here, so every one is
// checked, robots and floods are turned away, and only then is it saved and the coordinators and admins told.
const crypto = require('crypto');
const PUBLIC_STATUS = { missing: 'Missing', loose: 'Loose dog', found: 'Found' };
const REPORT_TYPES = { lost: 'Lost dog', loose: 'Loose dog seen', found: 'Dog found', posts: 'Sighting', knows: 'Possible owner' };
const REPORT_LIMITS = { perHour: 5, perDay: 12, allPerDay: 300, checksPerHour: 10, checksPerDay: 25 };
// Who is alerted to new reports. For now only the developer, while it is being tried out.
// To open it up later: ['coordinator', 'admin', 'developer'] (and canSeeReports in the app).
const REPORT_ROLES = ['developer', 'admin', 'coordinator'];
// Loose dog / sighting: what the reporter said about immediate danger.
const DANGER = { 'road-fast': 'On a fast road', 'road-town': 'On a town or village road', rail: 'On or near a railway', water: 'In or near water', other: 'In danger' };
const RELATIONSHIPS = ['Family member', 'Partner', 'Friend', 'Neighbour', 'Dog walker or sitter', 'Other'];

// ---- The dogs shown on the public page ----
let publicCache = { at: 0, dogs: null };
// Dogs that are Home safe or Reunited stay on the list for 24 hours with that good news, then drop off.
// They cannot be picked for a sighting, so no more reports come in about them.
const SAFE_STATUS = { 'home-safe': 'Home safe', reunited: 'Reunited' };
// No further sightings: shown in yellow on the website for a day, like Home safe and Reunited are in green.
const QUIET_STATUS = { 'no-further-sightings': 'No further sightings' };
// Where a Found dog is now. Only these general phrases are ever shown publicly (never the vet, finder or address).
const FOUND_WHERE = ['Safe with finder', 'On route to vets', 'Safe with vet', 'On route to police station', 'Safe at police station', 'Safe with dog warden', 'Safe at kennels'];
const SAFE_SHOW_MS = 24 * 3600e3;
// Closed while safe at a vet, police station, kennels or with the dog warden: amber on the website for 2 days,
// so an owner (or someone who knows the owner) can still come forward.
const HELD_SHOW_MS = 2 * 24 * 3600e3;
exports.publicDogs = onCall({ cors: true }, async () => {
  if (publicCache.dogs && Date.now() - publicCache.at < 60 * 1000) return { dogs: publicCache.dogs };
  const now = Date.now();
  const snap = await admin.firestore().collection('dogs').where('status', 'in', Object.keys(PUBLIC_STATUS).concat(Object.keys(SAFE_STATUS), Object.keys(QUIET_STATUS), ['closed-safe'])).get();
  const dogs = snap.docs.map(d => {
    const x = d.data(), safe = !!SAFE_STATUS[x.status], held = x.status === 'closed-safe', quiet = !!QUIET_STATUS[x.status];
    if ((safe || quiet) && !(millis(x.statusAt) > now - SAFE_SHOW_MS)) return null;     // safe (or no further sightings) for more than a day: gone
    if (held && !(millis(x.statusAt) > now - HELD_SHOW_MS)) return null;     // closed safe for more than 2 days: gone
    return {
      id: d.id,
      // Never the dog's name: people would go out calling it, which can scare a lost dog away. The breed instead.
      breed: String(x.breed || '').trim().slice(0, 60) || 'Unknown',
      area: String(x.lastSeenPlace || '').trim().slice(0, 80),
      status: x.status, statusLabel: safe ? SAFE_STATUS[x.status] : quiet ? QUIET_STATUS[x.status] : held ? 'Owner wanted' : PUBLIC_STATUS[x.status], safe, held, quiet,
      // "Safe with finder (LDA)" (LDA is working with the finder) shows publicly as just Safe with finder.
      foundWhere: (x.status === 'found' || held) && FOUND_WHERE.includes(String(x.foundWhere || '').replace(' (LDA)', '')) ? String(x.foundWhere).replace(' (LDA)', '') : '',
      thumb: typeof x.thumb === 'string' && x.thumb.startsWith('data:image/') && x.thumb.length < 120000 ? x.thumb : '',
      added: millis(x.createdAt)
    };
  }).filter(Boolean)
    .sort((a, b) => (a.safe - b.safe) || (a.quiet - b.quiet) || (a.held - b.held) || (b.added - a.added))        // open, amber, yellow, then green
    .map(({ added, ...rest }) => rest);
  publicCache = { at: now, dogs };
  return { dogs };
});

// Tidy a piece of text typed by the public: no control characters, no runs of spaces, a sensible length.
function cleanText(v, max, multiline) {
  let s = String(v == null ? '' : v).replace(/\r\n?/g, '\n');
  s = multiline ? s.replace(/[^\S\n]+/g, ' ').replace(/\n{3,}/g, '\n\n') : s.replace(/\s+/g, ' ');
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  return s.length > max ? s.slice(0, max) : s;
}
// A real-looking UK number (mobile 07…, landline 01…/02…, or 03…), not an obviously made-up one.
function realUkPhone(d) {
  if (!/^(07[1-57-9]\d{8}|01\d{8,9}|0[23]\d{9})$/.test(d)) return false;
  return !(/^(\d)\1+$/.test(d.slice(2)) || /(\d)\1{6,}/.test(d) || /0123456|1234567|2345678|3456789|9876543|8765432|7654321/.test(d)
    || /^07700900\d{3}$|^01632960\d{3}$|^01\d1496\d{4}$|^0[23]\d{2}4960\d{3}$/.test(d));
}
// Busy right now (UK time)? Weekly times (days 0 = Mon … 6 = Sun) and one-off times; an end before the start runs overnight.
function londonNow(at) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' })
    .formatToParts(at || new Date()).map(p => [p.type, p.value]));
  return { date: parts.year + '-' + parts.month + '-' + parts.day, mins: +parts.hour * 60 + +parts.minute, dow: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.weekday) };
}
function busyNow(b, at) {
  if (!b) return false;
  const n = londonNow(at), y = londonNow(new Date((at || new Date()).getTime() - 864e5));
  const hm = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '')); return m ? +m[1] * 60 + +m[2] : null; };
  const hit = (x, isToday, isYesterday) => {
    const f = hm(x && x.from), t = hm(x && x.to); if (f == null || t == null || f === t) return false;
    const over = t < f;
    return (isToday && n.mins >= f && (over || n.mins < t)) || (isYesterday && over && n.mins < t);
  };
  return (Array.isArray(b.weekly) ? b.weekly : []).some(w => hit(w, (w.days || []).includes(n.dow), (w.days || []).includes((n.dow + 6) % 7)))
    || (Array.isArray(b.oneoff) ? b.oneoff : []).some(o => hit(o, o.date === n.date, o.date === y.date));
}
if (process.env.LDA_TEST) exports._busyNow = busyNow;   // for the tests only
function bad(msg) { return new HttpsError('invalid-argument', msg); }

// ---- Automatic photo check (Google Cloud Vision "SafeSearch") ----
// Google gives 1,000 checks free each month. We never go past that: once the month's checks are used,
// photos simply arrive unchecked (still blurred in the app until an admin looks), so it can never cost anything.
// Returns 'unsafe', 'passed' or 'skipped' (not checked: cap reached, service switched off, or any error).
const VISION_MONTHLY_FREE = 1000;
async function checkPhotos(images) {
  try {
    const db = admin.firestore(), ref = db.collection('usage').doc('vision-' + new Date().toISOString().slice(0, 7));
    const snap = await ref.get(), used = snap.exists ? Number(snap.data().n || 0) : 0;
    if (used + images.length > VISION_MONTHLY_FREE) return 'skipped';
    await ref.set({ n: used + images.length, updatedAt: Date.now() });
    const tok = await (await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', { headers: { 'Metadata-Flavor': 'Google' } })).json();
    const res = await fetch('https://vision.googleapis.com/v1/images:annotate', {
      method: 'POST', headers: { Authorization: 'Bearer ' + tok.access_token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requests: images.map(i => ({ image: { content: String(i).split(',')[1] }, features: [{ type: 'SAFE_SEARCH_DETECTION' }] })) })
    });
    if (!res.ok) { console.warn('Photo check unavailable:', res.status); return 'skipped'; }
    const out = await res.json(), responses = (out && out.responses) || [];
    if (responses.length !== images.length || responses.some(r => !r.safeSearchAnnotation)) return 'skipped';
    // Adult content (likely or very likely), or very likely racy, is refused. "Violence" is deliberately not used:
    // a photo of an injured dog is a real report and must never be turned away.
    const unsafe = responses.some(r => { const a = r.safeSearchAnnotation; return ['LIKELY', 'VERY_LIKELY'].includes(a.adult) || a.racy === 'VERY_LIKELY'; });
    return unsafe ? 'unsafe' : 'passed';
  } catch (e) { console.warn('Photo check skipped:', e && e.message); return 'skipped'; }
}

// A photo checked when it was chosen carries a stamp, so the report does not need checking (or paying for) twice,
// and a different photo cannot be swapped in afterwards. The secret is kept where no phone can read it.
let stampSecret = null;
async function getStampSecret() {
  if (stampSecret) return stampSecret;
  const ref = admin.firestore().collection('private').doc('stamp'), snap = await ref.get();
  if (snap.exists && snap.data().secret) stampSecret = snap.data().secret;
  else { stampSecret = crypto.randomBytes(32).toString('hex'); await ref.set({ secret: stampSecret }); }
  return stampSecret;
}
const hashOf = v => crypto.createHash('sha256').update(String(v || '')).digest('hex');
async function makeStamp(photo, thumb, result, t) {
  return crypto.createHmac('sha256', await getStampSecret()).update([hashOf(photo), hashOf(thumb), result, t].join('|')).digest('hex');
}
async function readStamp(stamp, photo, thumb) {
  const m = /^(passed|skipped)\.(\d+)\.([0-9a-f]{64})$/.exec(String(stamp || ''));
  if (!m || Number(m[2]) < Date.now() - 6 * 3600e3) return '';
  const good = await makeStamp(photo, thumb, m[1], m[2]);
  return crypto.timingSafeEqual(Buffer.from(good), Buffer.from(m[3])) ? m[1] : '';
}
const connectionId = request => {
  const ip = String((request.rawRequest && (request.rawRequest.ip || (request.rawRequest.headers || {})['x-forwarded-for'])) || 'unknown').split(',')[0].trim();
  return crypto.createHash('sha256').update('lda-report:' + ip).digest('hex').slice(0, 32);   // the address itself is never stored
};

// ---- Check a photo the moment it is chosen on the report page ----
// The website's advice topics (Fireworks, Stormy weather…): only the published ones, in the admins' order.
// Each topic can have Facebook (or YouTube) video links; the videos themselves stay on Facebook, so they cost nothing to show.
const TOPIC_KINDS = ['video'];
const VIDEO_LINK = /^https:\/\/(www\.|m\.|web\.)?(facebook\.com|fb\.watch|youtube\.com|youtu\.be)\//i;
function publicFiles(list) {
  return (Array.isArray(list) ? list : []).filter(f => f && TOPIC_KINDS.includes(f.kind) && typeof f.id === 'string').slice(0, 30).map(f => {
    const out = { id: String(f.id).slice(0, 40), kind: f.kind, label: String(f.label || f.name || '').slice(0, 100), under: String(f.under || '').slice(0, 120) };
    if (f.kind === 'video') out.url = VIDEO_LINK.test(String(f.url || '')) ? String(f.url).slice(0, 500) : '';
    else out.size = Number(f.size) || 0;
    return out;
  }).filter(f => f.kind !== 'video' || f.url);
}
let topicCache = { at: 0, topics: null };
exports.publicTopics = onCall({ cors: true }, async () => {
  if (topicCache.topics && Date.now() - topicCache.at < 60 * 1000) return { topics: topicCache.topics };
  const snap = await admin.firestore().collection('topics').where('published', '==', true).get();
  const topics = snap.docs.map(d => {
    const x = d.data();
    return { id: d.id, title: String(x.title || '').slice(0, 60), icon: String(x.icon || '').slice(0, 16),
      body: String(x.body || '').slice(0, 10000), order: Number(x.order) || 0, updated: millis(x.updatedAt), files: publicFiles(x.files) };
  }).filter(t => t.title).sort((a, b) => a.order - b.order).slice(0, 30);
  topicCache = { at: Date.now(), topics };
  return { topics };
});

exports.checkReportPhoto = onCall({ cors: true, timeoutSeconds: 30 }, async request => {
  const d = request.data || {}, db = admin.firestore(), now = Date.now();
  const isJpeg = (v, max) => typeof v === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(v) && v.length <= max;
  const photo = String(d.photo || ''), thumb = String(d.thumb || '');
  if (!isJpeg(photo, 600000) || (thumb && !isJpeg(thumb, 80000))) throw bad('That photo could not be used. Please try a different one.');
  // A few checks an hour from one connection, so nobody can use up the month's free checks.
  const limitRef = db.collection('limits').doc(connectionId(request)), snap = await limitRef.get();
  const checks = ((snap.exists && snap.data().checks) || []).filter(t => t > now - 24 * 3600e3);
  if (checks.filter(t => t > now - 3600e3).length >= REPORT_LIMITS.checksPerHour || checks.length >= REPORT_LIMITS.checksPerDay)
    throw new HttpsError('resource-exhausted', 'You have tried several photos already. You can send your report without a photo, or phone us on 07715 950588.');
  await limitRef.set({ checks: checks.concat(now), updatedAt: now }, { merge: true });
  const result = await checkPhotos([photo, thumb].filter(Boolean));
  if (result === 'unsafe') return { ok: false };
  const t = String(now);
  return { ok: true, checked: result === 'passed', stamp: result + '.' + t + '.' + await makeStamp(photo, thumb, result, t) };
});

// ---- A report from the public ----
exports.submitReport = onCall({ cors: true, timeoutSeconds: 30 }, async request => {
  const d = request.data || {}, db = admin.firestore(), now = Date.now();

  // Robots: the website has a hidden box people never see (robots fill it in), and a person takes
  // more than a few seconds to fill in the form. Either sign gets a polite "thank you" and nothing is kept.
  if (d.website || !(Number(d.tookMs) >= 4000)) return { ok: true };

  // Floods: a handful of reports an hour from one connection, and an overall daily ceiling.
  const ip = String((request.rawRequest && (request.rawRequest.ip || (request.rawRequest.headers || {})['x-forwarded-for'])) || 'unknown').split(',')[0].trim();
  const who = crypto.createHash('sha256').update('lda-report:' + ip).digest('hex').slice(0, 32);   // the address itself is never stored
  const limitRef = db.collection('limits').doc(who);
  const limitSnap = await limitRef.get();
  const times = ((limitSnap.exists && limitSnap.data().times) || []).filter(t => t > now - 24 * 3600e3);
  if (times.filter(t => t > now - 3600e3).length >= REPORT_LIMITS.perHour || times.length >= REPORT_LIMITS.perDay)
    throw new HttpsError('resource-exhausted', 'You have sent several reports already. Please phone us on 07715 950588 instead.');
  const dayRef = db.collection('limits').doc('all-' + new Date(now).toISOString().slice(0, 10));
  const daySnap = await dayRef.get();
  const dayCount = daySnap.exists ? Number(daySnap.data().n || 0) : 0;
  if (dayCount >= REPORT_LIMITS.allPerDay) throw new HttpsError('resource-exhausted', 'We are very busy. Please phone us on 07715 950588 instead.');

  // Check every box.
  const type = String(d.type || '');
  if (!REPORT_TYPES[type]) throw bad('Please choose what you are reporting.');
  if (d.consent !== true) throw bad('Please tick the box so a coordinator can contact you.');
  let town = cleanText(d.town, 60);
  if (type !== 'knows' && town.length < 2) throw bad('Please add the Town/Village.');
  const details = cleanText(d.details, 1000, true);
  if (type !== 'posts' && type !== 'knows' && details.length < 5) throw bad('Please add a short description.');
  // "I know this dog" (a found dog): is it theirs, or do they know the owner?
  const knows = type === 'knows' ? String(d.knows || '') : '';
  if (type === 'knows' && !['mine', 'owner'].includes(knows)) throw bad('Please tell us if this is your dog.');
  let knowsOwner = null;   // "I know the owner": their name and number, so we can phone them
  // Lost dog: is it microchipped, with the details up to date? (yes / no / unknown)
  const chip = type === 'lost' ? String(d.chip || '') : '';
  if (type === 'lost' && !['yes', 'no', 'unknown'].includes(chip)) throw bad('Please answer the microchip question: Yes, No or Unknown.');
  // Breed: picked from the list or typed (needed for a lost dog; "if you know" for loose and found dogs).
  const breed = type === 'posts' || type === 'knows' ? '' : cleanText(d.breed, 60);
  if (type === 'lost' && !breed) throw bad("Please add your dog's breed, or choose Not sure.");
  const name = cleanText(d.name, 60);
  if (!name) throw bad('Please add your name.');
  const phone = String(d.phone || '').replace(/[\s()\-.]/g, '').replace(/^\+44/, '0').replace(/^0044/, '0');
  if (!realUkPhone(phone)) throw bad('Please check your phone number. It should be a UK number, like 07700 123456.');
  const email = String(d.email || '').trim().toLowerCase().slice(0, 120);
  if (email && !/^[^\s@]{1,64}@[^\s@]+\.[a-z]{2,}$/.test(email)) throw bad('Please check your email address, or leave it empty.');
  const seenDate = String(d.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(seenDate)) throw bad('Please add the date.');
  const dayMs = Date.parse(seenDate + 'T12:00:00Z');
  if (isNaN(dayMs) || dayMs > now + 36 * 3600e3) throw bad("The date can't be in the future.");
  if (dayMs < now - 366 * 24 * 3600e3) throw bad('Please check the date.');
  const seenTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(d.time || '')) ? String(d.time) : '';
  let lat = null, lng = null;
  if (type !== 'knows' && (d.lat != null || d.lng != null)) {
    lat = Number(d.lat); lng = Number(d.lng);
    if (!(lat > 54 && lat < 57 && lng > -7 && lng < -2.5)) throw bad('The map pin is outside our area. Please check it.');
    lat = Math.round(lat * 1e5) / 1e5; lng = Math.round(lng * 1e5) / 1e5;
  }
  const isJpeg = (v, max) => typeof v === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(v) && v.length <= max;
  const photo = d.photo ? String(d.photo) : '', thumb = d.thumb ? String(d.thumb) : '';
  if ((type === 'posts' || type === 'knows') && (photo || thumb)) throw bad('Photos are not needed for this.');
  if (photo && !isJpeg(photo, 600000)) throw bad('That photo could not be used. Please try a different one.');
  if (thumb && !isJpeg(thumb, 80000)) throw bad('That photo could not be used. Please try a different one.');
  let dogId = '', dogName = '', dogStatus = '', behalf = null, danger = '', fromDog = null;
  if (type === 'loose' || type === 'posts') {
    danger = String(d.danger || '');     // (left empty by a page opened before this question existed)
    if (danger && danger !== 'no' && !DANGER[danger]) throw bad('Please tell us if the dog is in immediate danger.');
  }
  if (type === 'posts') {
    dogId = String(d.dogId || '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(dogId)) throw bad('Please tap the dog you saw.');
    const dog = await db.collection('dogs').doc(dogId).get();
    if (dog.exists && SAFE_STATUS[dog.data().status]) throw bad('Good news: that dog is now ' + SAFE_STATUS[dog.data().status].toLowerCase() + ', so no more sightings are needed. Thank you!');
    if (!dog.exists || !PUBLIC_STATUS[dog.data().status]) throw bad('That dog is no longer listed. Please choose "I’ve seen a loose dog" instead.');
    dogName = String(dog.data().name || '').slice(0, 60);
  } else if (type === 'knows') {
    dogId = String(d.dogId || '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(dogId)) throw bad('Please tap the dog.');
    const dog = await db.collection('dogs').doc(dogId).get();
    if (dog.exists && SAFE_STATUS[dog.data().status]) throw bad('Good news: that dog is now ' + SAFE_STATUS[dog.data().status].toLowerCase() + '. Thank you!');
    if (!dog.exists || !['found', 'loose', 'closed-safe'].includes(dog.data().status)) throw bad('That dog is no longer listed. Please phone us on 07715 950588.');
    dogName = String(dog.data().name || '').slice(0, 60);
    dogStatus = dog.data().status;
    town = String(dog.data().lastSeenPlace || '').trim().slice(0, 60) || 'Not given';   // where the dog was found or seen
    if (knows === 'owner') {
      const ownerName = cleanText(d.knowsOwnerName, 60);
      const ownerPhone = String(d.knowsOwnerPhone || '').replace(/[\s()\-.]/g, '').replace(/^\+44/, '0').replace(/^0044/, '0');
      if (!ownerName) throw bad("Please add the owner's name.");
      if (!realUkPhone(ownerPhone)) throw bad("Please check the owner's phone number.");
      if (ownerPhone === phone) throw bad("Please give the owner's own number, not yours.");
      knowsOwner = { ownerName, ownerPhone };
    }
  } else if (type === 'lost') {
    // A lost dog is reported by its owner, or by someone reporting for the owner (who gives the owner's name and number).
    // Either way nothing is acted on until the owner has agreed: for someone reporting for the owner, a coordinator
    // must phone the owner and confirm it in the app before the dog can be created.
    if (d.owner === true) behalf = null;
    else if (d.behalf === true) {
      const relationship = String(d.relationship || ''), ownerName = cleanText(d.ownerName, 60);
      const ownerPhone = String(d.ownerPhone || '').replace(/[\s()\-.]/g, '').replace(/^\+44/, '0').replace(/^0044/, '0');
      if (!RELATIONSHIPS.includes(relationship)) throw bad('Please choose your relationship to the owner.');
      if (!ownerName) throw bad("Please add the owner's name.");
      if (!realUkPhone(ownerPhone)) throw bad("Please check the owner's phone number.");
      if (ownerPhone === phone) throw bad("Please give the owner's own number, not yours.");
      if (d.ownerKnows !== true) throw bad('Please tick to confirm the owner knows you are reporting this.');
      behalf = { relationship, ownerName, ownerPhone };
    } else throw bad('We can only take a lost dog report from the owner. Please ask the owner to phone us on 07715 950588.');
    dogName = cleanText(d.dogName, 60);
    if (!dogName) throw bad("Please add your dog's name.");
    // Started from a listed loose dog ("This is my dog"): remember which, so the team can update that dog instead of adding a second one.
    if (d.fromDogId) {
      const fid = String(d.fromDogId);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(fid)) throw bad('Please try again.');
      const fd = await db.collection('dogs').doc(fid).get();
      if (fd.exists && fd.data().status === 'loose') fromDog = { fromDogId: fid, fromDogPlace: String(fd.data().lastSeenPlace || '').slice(0, 80) };
    }
  }

  // Automatic photo check. A photo already checked when it was chosen (with a valid stamp) is not checked again.
  // A refused photo still counts towards this connection's report limit.
  let photoAuto = '';
  if (photo || thumb) {
    photoAuto = (await readStamp(d.photoStamp, photo, thumb)) || await checkPhotos([photo, thumb].filter(Boolean));
    if (photoAuto === 'unsafe') {
      await limitRef.set({ times: times.concat(now), updatedAt: now }, { merge: true });
      throw bad("This photo can't be used. It didn't pass our automatic photo check. Please choose a different photo of the dog, or send your report without one.");
    }
  }

  // Save it. The full photo is kept separately so the list of reports stays quick to open.
  const ref = await db.collection('reports').add({
    type, status: 'new', dogId, dogName, town, lat, lng, seenDate, seenTime, details,
    ...(chip ? { chip } : {}),
    ...(breed ? { breed } : {}),
    ...(knows ? { knows, dogStatus } : {}),
    ...(knowsOwner ? { knowsOwnerName: knowsOwner.ownerName, knowsOwnerPhone: knowsOwner.ownerPhone } : {}),
    ...(fromDog || {}),
    reporterName: name, reporterPhone: phone, ...(email ? { reporterEmail: email } : {}), thumb: thumb || '', hasPhoto: !!photo, photoAuto,
    ownerConfirmed: type === 'lost' && !behalf,
    danger: danger || '', urgent: !!DANGER[danger],
    ...(behalf ? { reportedFor: 'owner', relationship: behalf.relationship, ownerName: behalf.ownerName, ownerPhone: behalf.ownerPhone, ownerConsent: false } : {}),
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
  if (photo) await ref.collection('images').doc('main').set({ data: photo });
  await limitRef.set({ times: times.concat(now), updatedAt: now }, { merge: true });
  await dayRef.set({ n: dayCount + 1, updatedAt: now });

  // Tell whoever handles reports.
  // Siren title so public reports stand out from the team's other alerts; what kind of report it is leads the body.
  const title = DANGER[danger] ? '\u{1F6A8} URGENT Public Report \u{1F6A8}' : '\u{1F6A8} New Public Report \u{1F6A8}';
  const kindLine = (type === 'posts' ? 'Sighting' : REPORT_TYPES[type]) + (behalf ? ' (for the owner)' : '');
  const body = type === 'posts' ? (dogName && !/^unknown$/i.test(dogName) ? dogName + ' seen in ' : 'Listed dog seen in ') + town
    : type === 'knows' ? (knows === 'mine' ? 'Someone says they own ' : 'Someone knows the owner of ') + (dogName && !/^unknown$/i.test(dogName) ? dogName : 'the ' + (dogStatus === 'loose' ? 'loose dog seen' : 'dog found') + ' in ' + town)
    : type === 'lost' ? dogName + ' lost in ' + town + (fromDog ? ' \u00b7 the owner of the loose dog in ' + (fromDog.fromDogPlace || 'our list') : '') : type === 'found' ? 'Found in ' + town : 'Seen in ' + town;
  const alertBody = kindLine + ' \u00b7 ' + (DANGER[danger] ? DANGER[danger] + ' \u00b7 ' + body : body);
  try { await sendTo(await peopleWithRole(REPORT_ROLES), title, alertBody, SITE + '#report/' + ref.id, 'report'); }
  catch (e) { console.warn('Report alert not sent:', e && e.message); }
  // Members can't open reports (they hold the reporter's details), but they can raise the alarm:
  // their alert opens a ready-made WhatsApp message for the team group. No names or phone numbers in it.
  try {
    const at = new Date().toLocaleString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', weekday: 'short', day: 'numeric', month: 'short' });
    const msg = (DANGER[danger] ? '\u{1F6A8} URGENT public report received \u{1F6A8}' : '\u{1F6A8} A public report has been received \u{1F6A8}') + '\n' + alertBody + '\nReceived ' + at
      + '\nCoordinators: please check Public Reports in the app.';
    await sendTo(await peopleWithRole(['member']), '\u{1F6A8} A public report has been received \u{1F6A8}', alertBody + '. Alert team, tap here.',
      SITE + '#alert-team/' + encodeURIComponent(msg), 'reportalert');
  } catch (e) { console.warn('Member report alert not sent:', e && e.message); }
  return { ok: true };
});

// ---- A request for a drone search (Drone Search & Rescue Ayrshire) ----
// Sent from dsra.html. Missing dogs go to the Lost Dogs Ayrshire report form instead, so they never come here.
// A missing person must already be known to the police (with their reference number), and we ask whether
// they are vulnerable (a child, someone living with dementia or Alzheimer's, or with a learning disability).
// A "yes" makes it VERY HIGH RISK: it goes to the top of the list in the app and says so in the alert.
// Police Scotland lead those searches and the pilots only fly when the police have asked or agreed.
const DRONE_WHAT = { person: 'Missing person', animal: 'Missing animal', other: 'Other search' };
const VULNERABLE = ['yes', 'no', 'unsure'];
const DRONE_AREAS = ['Fields', 'Woodland', 'Farmland', 'Coast or river', 'Loch or reservoir', 'Moor or hills', 'Town'];
const DRONE_WATER = ['Coast or river', 'Loch or reservoir'];   // missing person near water: have Fire and Rescue or the Coastguard searched it?
const WATER_ANSWERS = ['yes', 'no', 'unknown'];
// Who sees drone requests and gets the alert: admins, the developer, and anyone ticked as DSRA team
// in Access & Roles (whatever their role). Lost Dogs Ayrshire coordinators do not, unless ticked.
async function droneTeam() {
  const team = (await admin.firestore().collection('users').where('dsra', '==', true).get()).docs
    .filter(d => ['member', 'coordinator', 'admin', 'developer'].includes(d.data().role)).map(d => d.id);
  return [...new Set((await peopleWithRole(['admin', 'developer'])).concat(team))];
}
exports.submitDroneRequest = onCall({ cors: true, timeoutSeconds: 30 }, async request => {
  const d = request.data || {}, db = admin.firestore(), now = Date.now();
  if (d.website || !(Number(d.tookMs) >= 4000)) return { ok: true };   // robots: thanked, nothing kept

  // Floods: shares the report limits, so one connection can't send lots of either.
  const ip = String((request.rawRequest && (request.rawRequest.ip || (request.rawRequest.headers || {})['x-forwarded-for'])) || 'unknown').split(',')[0].trim();
  const who = crypto.createHash('sha256').update('lda-report:' + ip).digest('hex').slice(0, 32);
  const limitRef = db.collection('limits').doc(who);
  const limitSnap = await limitRef.get();
  const times = ((limitSnap.exists && limitSnap.data().times) || []).filter(t => t > now - 24 * 3600e3);
  if (times.filter(t => t > now - 3600e3).length >= REPORT_LIMITS.perHour || times.length >= REPORT_LIMITS.perDay)
    throw new HttpsError('resource-exhausted', 'You have sent several requests already. Please email lostdogsayrshiredrones@gmail.com instead.');
  const dayRef = db.collection('limits').doc('all-' + new Date(now).toISOString().slice(0, 10));
  const daySnap = await dayRef.get();
  const dayCount = daySnap.exists ? Number(daySnap.data().n || 0) : 0;
  if (dayCount >= REPORT_LIMITS.allPerDay) throw new HttpsError('resource-exhausted', 'We are very busy. Please email lostdogsayrshiredrones@gmail.com instead.');

  const what = String(d.what || '');
  if (!DRONE_WHAT[what]) throw bad('Please choose what the search is for.');
  const needsPolice = what === 'person';
  let policeRef = '', vulnerable = '';
  if (needsPolice) {
    if (d.police !== 'yes') throw bad('Please report this to Police Scotland on 999 first. We can only fly when the police have asked us or agreed.');
    policeRef = cleanText(d.policeRef, 40);
    if (policeRef.length < 3) throw bad('Please add the police incident or reference number.');
    vulnerable = String(d.vulnerable || '');
    if (!VULNERABLE.includes(vulnerable)) throw bad('Please tell us if the person is vulnerable: Yes, No or Not sure.');
  }
  if (d.consent !== true) throw bad('Please tick the box so the drone team can contact you.');
  const town = cleanText(d.town, 60);
  if (town.length < 2) throw bad('Please add the Town/Village.');
  const details = cleanText(d.details, 1000, true);
  if (details.length < 5) throw bad('Please add some details of the search.');
  const name = cleanText(d.name, 60);
  if (!name) throw bad('Please add your name.');
  const phone = String(d.phone || '').replace(/[\s()\-.]/g, '').replace(/^\+44/, '0').replace(/^0044/, '0');
  if (!realUkPhone(phone)) throw bad('Please check your contact number. It should be a UK number, like 07700 123456.');
  const email = String(d.email || '').trim().toLowerCase().slice(0, 120);
  if (!/^[^\s@]{1,64}@[^\s@]+\.[a-z]{2,}$/.test(email)) throw bad('Please check your email address.');
  const seenDate = String(d.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(seenDate)) throw bad('Please add the date.');
  const dayMs = Date.parse(seenDate + 'T12:00:00Z');
  if (isNaN(dayMs) || dayMs > now + 36 * 3600e3) throw bad("The date can't be in the future.");
  if (dayMs < now - 366 * 24 * 3600e3) throw bad('Please check the date.');
  const seenTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(d.time || '')) ? String(d.time) : '';
  let lat = null, lng = null;
  if (d.lat != null || d.lng != null) {
    lat = Number(d.lat); lng = Number(d.lng);
    if (!(lat > 54 && lat < 57 && lng > -7 && lng < -2.5)) throw bad('The map pin is outside our area. Please check it.');
    lat = Math.round(lat * 1e5) / 1e5; lng = Math.round(lng * 1e5) / 1e5;
  }
  const area = Array.isArray(d.area) ? [...new Set(d.area.map(String).filter(a => DRONE_AREAS.includes(a)))] : [];
  let waterSearched = '';
  if (needsPolice && area.some(a => DRONE_WATER.includes(a))) {
    waterSearched = String(d.waterSearched || '');
    if (!WATER_ANSWERS.includes(waterSearched)) throw bad("Please tell us if Fire and Rescue or the Coastguard have searched the water: Yes, No or Don't know.");
  }

  const ref = await db.collection('droneRequests').add({
    what, police: needsPolice ? 'yes' : '', policeRef, vulnerable, status: 'new', town, lat, lng, seenDate, seenTime, area, waterSearched, details,
    reporterName: name, reporterPhone: phone, reporterEmail: email, createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
  await limitRef.set({ times: times.concat(now), updatedAt: now }, { merge: true });
  await dayRef.set({ n: dayCount + 1, updatedAt: now });

  try { await sendTo(await droneTeam(), 'Drone Search and Rescue public request', (vulnerable === 'yes' ? 'VERY HIGH RISK \u00b7 ' : vulnerable === 'unsure' ? 'CHECK RISK \u00b7 ' : '') + DRONE_WHAT[what] + ' \u00b7 ' + town + (waterSearched === 'no' || waterSearched === 'unknown' ? ' \u00b7 water risk' : ''), SITE + '#drone/' + ref.id, 'drone'); }
  catch (e) { console.warn('Drone request alert not sent:', e && e.message); }
  return { ok: true };
});

// ---- Reports tidy themselves away ----
// Run each night with the closed-dog tidy: a report that has been dealt with is deleted 30 days later;
// one nobody dealt with is deleted after 60 days. The flood counters are cleared after two days.
async function tidyReports() {
  const db = admin.firestore(), now = Date.now();
  let removed = 0;
  for (const r of (await db.collection('reports').get()).docs) {
    const x = r.data();
    const dealt = x.status && x.status !== 'new';
    const from = dealt ? (millis(x.dealtAt) || millis(x.createdAt)) : millis(x.createdAt);
    if (from && from < now - (dealt ? 30 : 60) * 24 * 3600e3) { await db.recursiveDelete(r.ref); removed++; }
  }
  for (const r of (await db.collection('droneRequests').get()).docs) {
    const x = r.data();
    const dealt = x.status && x.status !== 'new';
    const from = dealt ? (millis(x.dealtAt) || millis(x.createdAt)) : millis(x.createdAt);
    if (from && from < now - (dealt ? 30 : 60) * 24 * 3600e3) { await r.ref.delete(); removed++; }
  }
  for (const l of (await db.collection('limits').get()).docs)
    if (!(Number(l.data().updatedAt) > now - 2 * 24 * 3600e3)) await l.ref.delete();
  console.log('Reports removed:', removed);
}
if (process.env.LDA_TEST) exports.tidyReports = tidyReports;   // for the tests only

// ============================================================
// Missing dog alerts for the public (the website's "Missing dog alerts" page)
// People choose council areas, or a distance from their town. Nothing else about them is kept:
// just the phone's notification address and their choices. Never the dog's name, only its breed,
// the same as the public missing dogs list.
// ============================================================
const { createHash } = require('crypto');
const WEB = 'https://lostdogsayrshire.org.uk/';
const COUNCILS = ['North Ayrshire', 'South Ayrshire', 'East Ayrshire'];
const ALERT_MILES = [5, 10, 15, 25];
// Town or village: [council, latitude, longitude]. The same names are offered on the website.
const TOWNS = {
  'Ardrossan': ['North Ayrshire', 55.640, -4.811], 'Beith': ['North Ayrshire', 55.751, -4.634], 'Brodick (Arran)': ['North Ayrshire', 55.577, -5.150],
  'Dalry': ['North Ayrshire', 55.711, -4.723], 'Dreghorn': ['North Ayrshire', 55.611, -4.616], 'Fairlie': ['North Ayrshire', 55.754, -4.855],
  'Irvine': ['North Ayrshire', 55.616, -4.669], 'Kilbirnie': ['North Ayrshire', 55.755, -4.684], 'Kilwinning': ['North Ayrshire', 55.655, -4.703],
  'Lamlash (Arran)': ['North Ayrshire', 55.534, -5.128], 'Largs': ['North Ayrshire', 55.795, -4.866], 'Millport (Cumbrae)': ['North Ayrshire', 55.755, -4.925],
  'Saltcoats': ['North Ayrshire', 55.634, -4.786], 'Skelmorlie': ['North Ayrshire', 55.866, -4.889], 'Springside': ['North Ayrshire', 55.613, -4.590],
  'Stevenston': ['North Ayrshire', 55.641, -4.758], 'West Kilbride': ['North Ayrshire', 55.693, -4.851],
  'Alloway': ['South Ayrshire', 55.431, -4.632], 'Annbank': ['South Ayrshire', 55.474, -4.502], 'Ayr': ['South Ayrshire', 55.458, -4.629],
  'Ballantrae': ['South Ayrshire', 55.101, -5.003], 'Barr': ['South Ayrshire', 55.212, -4.721], 'Colmonell': ['South Ayrshire', 55.131, -4.912],
  'Coylton': ['South Ayrshire', 55.443, -4.519], 'Dailly': ['South Ayrshire', 55.278, -4.718], 'Dundonald': ['South Ayrshire', 55.577, -4.596],
  'Dunure': ['South Ayrshire', 55.404, -4.758], 'Girvan': ['South Ayrshire', 55.243, -4.856], 'Kirkmichael': ['South Ayrshire', 55.355, -4.597],
  'Maybole': ['South Ayrshire', 55.355, -4.683], 'Monkton': ['South Ayrshire', 55.509, -4.597], 'Mossblown': ['South Ayrshire', 55.487, -4.536],
  'Prestwick': ['South Ayrshire', 55.495, -4.614], 'Straiton': ['South Ayrshire', 55.300, -4.534], 'Symington': ['South Ayrshire', 55.554, -4.567],
  'Tarbolton': ['South Ayrshire', 55.512, -4.486], 'Troon': ['South Ayrshire', 55.543, -4.660],
  'Auchinleck': ['East Ayrshire', 55.471, -4.295], 'Catrine': ['East Ayrshire', 55.497, -4.329], 'Crosshouse': ['East Ayrshire', 55.613, -4.556],
  'Cumnock': ['East Ayrshire', 55.453, -4.263], 'Dalmellington': ['East Ayrshire', 55.322, -4.399], 'Dalrymple': ['East Ayrshire', 55.398, -4.594],
  'Darvel': ['East Ayrshire', 55.611, -4.278], 'Drongan': ['East Ayrshire', 55.444, -4.446], 'Galston': ['East Ayrshire', 55.601, -4.383],
  'Hurlford': ['East Ayrshire', 55.597, -4.459], 'Kilmarnock': ['East Ayrshire', 55.611, -4.496], 'Kilmaurs': ['East Ayrshire', 55.638, -4.530],
  'Mauchline': ['East Ayrshire', 55.517, -4.379], 'New Cumnock': ['East Ayrshire', 55.395, -4.186], 'Newmilns': ['East Ayrshire', 55.606, -4.322],
  'Patna': ['East Ayrshire', 55.358, -4.505], 'Stewarton': ['East Ayrshire', 55.681, -4.514]
};
const subId = token => createHash('sha256').update(token).digest('hex').slice(0, 40);
const okToken = t => typeof t === 'string' && t.length >= 20 && t.length <= 4096 && /^[A-Za-z0-9_:\-]+$/.test(t);
function milesApart(a, b) {
  const r = x => x * Math.PI / 180, dLat = r(b.lat - a.lat), dLng = r(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(h));
}
// Where the dog went missing: its map pin, or else a town named in "last seen (place)".
function dogSpot(d) {
  if (typeof d.lat === 'number' && typeof d.lng === 'number' && Math.abs(d.lat) <= 90 && Math.abs(d.lng) <= 180) return { lat: d.lat, lng: d.lng };
  const place = String(d.lastSeenPlace || '').toLowerCase();
  const hit = Object.keys(TOWNS).sort((a, b) => b.length - a.length).find(t => new RegExp('\\b' + t.replace(/ \(.*\)/, '').toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b').test(place));
  return hit ? { lat: TOWNS[hit][1], lng: TOWNS[hit][2] } : null;
}
// The nearest town decides the council area (anywhere more than 12 miles from every town is outside Ayrshire).
function nearestTown(spot) {
  let best = null, bestMiles = Infinity;
  for (const [name, [, lat, lng]] of Object.entries(TOWNS)) { const m = milesApart(spot, { lat, lng }); if (m < bestMiles) { best = name; bestMiles = m; } }
  return { name: best, miles: bestMiles, council: bestMiles <= 12 ? TOWNS[best][0] : '' };
}

exports.alertsSave = onCall({ cors: true }, async request => {
  const v = request.data || {};
  if (!okToken(v.token)) throw bad('Notifications could not be set up on this phone.');
  const mode = v.mode === 'town' ? 'town' : v.mode === 'area' ? 'area' : null;
  if (!mode) throw bad('Choose council areas or a distance from your town.');
  const areas = mode === 'area' ? COUNCILS.filter(c => Array.isArray(v.areas) && v.areas.includes(c)) : [];
  if (mode === 'area' && !areas.length) throw bad('Tick at least one council area.');
  const town = mode === 'town' ? String(v.town || '') : '';
  if (mode === 'town' && !TOWNS[town]) throw bad('Choose your town or village from the list.');
  const miles = mode === 'town' ? Number(v.miles) : 0;
  if (mode === 'town' && !ALERT_MILES.includes(miles)) throw bad('Choose a distance.');
  const FV = admin.firestore.FieldValue, ref = admin.firestore().collection('alertSubs').doc(subId(v.token));
  const had = await ref.get();
  await ref.set({ token: v.token, mode, areas, town, miles, safe: v.safe !== false, updatedAt: FV.serverTimestamp(), ...(had.exists ? {} : { createdAt: FV.serverTimestamp() }) }, { merge: true });
  return { ok: true };
});

exports.alertsRemove = onCall({ cors: true }, async request => {
  const t = request.data && request.data.token;
  if (okToken(t)) await admin.firestore().collection('alertSubs').doc(subId(t)).delete();
  return { ok: true };
});

// Send the public alert for one dog: 'missing' (a new missing or loose dog) or 'safe' (that dog is home safe).
// Each dog's alerts are sent once (alertLog), and Home safe only follows a missing alert that went out.
async function publicAlert(dogId, kind) {
  const db = admin.firestore();
  const dogSnap = await db.collection('dogs').doc(dogId).get();
  if (!dogSnap.exists) return { alerted: 0, why: 'no dog' };
  const d = dogSnap.data(), logRef = db.collection('alertLog').doc(dogId), log = (await logRef.get()).data() || {};
  if (kind === 'missing' && !['missing', 'loose'].includes(d.status)) return { alerted: 0, why: 'not missing or loose' };
  if (kind === 'missing' && log.missingAt && Date.now() - log.missingAt < 14 * 864e5) return { alerted: 0, why: 'already sent' };
  if (kind === 'safe' && !SAFE_STATUS[d.status]) return { alerted: 0, why: 'not safe' };
  if (kind === 'safe' && (!log.missingAt || log.safeAt)) return { alerted: 0, why: log.safeAt ? 'already sent' : 'no missing alert went out' };
  const spot = dogSpot(d);
  if (!spot) { await logRef.set({ noLocationAt: Date.now() }, { merge: true }); return { alerted: 0, why: 'no map pin or known town' }; }
  const near = nearestTown(spot), council = near.council;
  const breed = cleanText(d.breed, 60) || 'Dog';
  const place = cleanText(d.lastSeenPlace, 60) || near.name;
  const loose = d.status === 'loose' || log.wasLoose;
  const body = kind === 'safe' ? `The ${breed.toLowerCase() === 'dog' ? 'dog' : breed} ${loose ? 'seen loose' : 'missing'} near ${place} is home safe. Thank you for sharing and looking out.`
    : loose ? `${breed} seen loose near ${place}. Tap to tell us if you've seen it.`
      : `${breed}, last seen near ${place}. Tap to see it and tell us if you've seen it.`;
  const link = kind === 'safe' ? WEB : WEB + 'report.html?dog=' + encodeURIComponent(dogId);
  const label = kind === 'safe' ? 'Home safe' : loose ? 'Loose dog' : 'Missing dog';

  const subs = (await db.collection('alertSubs').get()).docs;
  const messages = [], refs = [];
  for (const s of subs) {
    const x = s.data();
    if (!okToken(x.token) || (kind === 'safe' && x.safe === false)) continue;
    let title;
    if (x.mode === 'area') {
      if (!council || !(x.areas || []).includes(council)) continue;
      title = kind === 'safe' ? label : label + ' – ' + council;
    } else {
      const t = TOWNS[x.town]; if (!t) continue;
      const m = milesApart(spot, { lat: t[1], lng: t[2] });
      if (m > (x.miles || 0)) continue;
      title = kind === 'safe' ? label : label + ' – ' + (m < 1 ? 'under a mile' : Math.round(m) + (Math.round(m) === 1 ? ' mile' : ' miles')) + ' from ' + x.town;
    }
    messages.push({ token: x.token, notification: { title, body }, data: { link, kind },
      webpush: { headers: { Urgency: 'high', TTL: '86400' }, notification: { icon: WEB + 'icon-192.png', badge: WEB + 'icon-192.png', tag: 'lda-' + dogId + '-' + kind }, fcmOptions: { link } } });
    refs.push(s.ref);
  }
  let sent = 0;
  const gone = ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/invalid-argument'];
  for (let i = 0; i < messages.length; i += 500) {
    const res = await admin.messaging().sendEach(messages.slice(i, i + 500));
    sent += res.successCount;
    await Promise.all(res.responses.map((r, j) => (!r.success && r.error && gone.includes(r.error.code)) ? refs[i + j].delete() : null));
  }
  await logRef.set(kind === 'safe' ? { safeAt: Date.now(), safeSent: sent } : { missingAt: Date.now(), missingSent: sent, council, wasLoose: d.status === 'loose' }, { merge: true });
  return { alerted: sent, council };
}
if (process.env.LDA_TEST) Object.assign(exports, { _publicAlert: publicAlert, _nearestTown: nearestTown, _dogSpot: dogSpot, _TOWNS: TOWNS });
