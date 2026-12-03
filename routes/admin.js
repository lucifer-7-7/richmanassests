'use strict';
const express  = require('express');
const router   = express.Router();
const bcrypt   = require('bcryptjs');
const multer   = require('multer');
const fs       = require('fs');
const path     = require('path');
const crypto   = require('crypto');
const os       = require('os');
const ffmpeg   = require('fluent-ffmpeg');
const { getDB, check } = require('../db/db');
const propSvc  = require('../services/propertyService');
const agentSvc = require('../services/agentService');
const { getAllOrders, initiateRefund } = require('../services/paymentService');
const { getPromoBanner, updatePromoBanner, getUseDummyData, setUseDummyData, getHeroPropertyIds, setHeroPropertyIds } = require('../lib/settings');
const { logSecurityEvent } = require('../lib/securityLog');
const { authLimiter } = require('../middleware/rateLimiter');
const { extractPropertyFromText, extractFromPhotos, rewriteText } = require('../lib/geminiExtract');

// Set ffmpeg path once at module load
ffmpeg.setFfmpegPath(require('ffmpeg-static'));
ffmpeg.setFfprobePath(require('ffprobe-static').path);

// ── CSRF Protection: Verify Host Origin for all POST/PUT/DELETE requests ──
router.use((req, res, next) => {
  if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) {
    const origin = req.headers.origin;
    const referer = req.headers.referer;
    const host = req.get('host');

    if (origin) {
      try {
        const originUrl = new URL(origin);
        if (originUrl.host !== host) {
          console.warn('[CSRF Blocked] Origin mismatch:', originUrl.host, 'expected:', host);
          return res.status(403).render('404', { title: '403 Forbidden — RichManAssets' });
        }
      } catch (_) {
        return res.status(403).render('404', { title: '403 Forbidden — RichManAssets' });
      }
    } else if (referer) {
      try {
        const refererUrl = new URL(referer);
        if (refererUrl.host !== host) {
          console.warn('[CSRF Blocked] Referer mismatch:', refererUrl.host, 'expected:', host);
          return res.status(403).render('404', { title: '403 Forbidden — RichManAssets' });
        }
      } catch (_) {
        return res.status(403).render('404', { title: '403 Forbidden — RichManAssets' });
      }
    } else {
      // Both Origin and Referer absent — allow through.
      // SameSite=lax cookie policy already prevents cross-site form POSTs.
      // Blocking here causes false logouts on same-origin admin forms.
    }
  }
  next();
});

// ── upload ────────────────────────────────────────────────────────
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

// Video upload for frame extraction (100MB limit)
const uploadVideo = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });

async function uploadToCloudinaryBuffer(buffer, publicId) {
  if (!process.env.CLOUDINARY_CLOUD_NAME) return null;
  const { v2 } = require('cloudinary');
  v2.config({ cloud_name: process.env.CLOUDINARY_CLOUD_NAME, api_key: process.env.CLOUDINARY_API_KEY, api_secret: process.env.CLOUDINARY_API_SECRET });
  return new Promise((resolve, reject) => {
    const stream = v2.uploader.upload_stream({
      folder: 'richmanassets', public_id: publicId, overwrite: true,
      transformation: [{ width: 1600, height: 1200, crop: 'limit', quality: 82, fetch_format: 'auto' }],
    }, (err, result) => err ? reject(err) : resolve(result.secure_url));
    stream.end(buffer);
  });
}

async function resolveImg(file, publicId) {
  if (!file) return null;
  return uploadToCloudinaryBuffer(file.buffer, publicId);
}

// ── auth ──────────────────────────────────────────────────────────
function requireAdmin(req, res, next) {
  if (req.session.admin) return next();
  req.session.flash = 'Please sign in to access the admin panel.';
  res.redirect('/admin/login');
}

let PASS_HASH;
function getHash() {
  // No fallback — server.js refuses to boot without ADMIN_PASSWORD.
  if (!PASS_HASH) PASS_HASH = bcrypt.hashSync(process.env.ADMIN_PASSWORD, 10);
  return PASS_HASH;
}

// ── LOGIN ────────────────────────────────────────────────────────
router.get('/login', (req, res) => {
  if (req.session.admin) return res.redirect('/admin');
  res.render('admin/login', { flash: res.locals.flash });
});
router.post('/login', authLimiter, (req, res) => {
  const { password } = req.body;
  if (bcrypt.compareSync(password || '', getHash())) {
    req.session.admin = true;
    return req.session.save((err) => {
      res.redirect('/admin');
    });
  }
  // Durable record — a run of these is the only signal that someone is guessing the
  // single admin password, and console output does not survive a restart.
  logSecurityEvent('admin_login_failed', {}, {
    actorType: 'admin',
    ip: req.ip,
    userAgent: req.get('user-agent'),
  });
  req.session.flash = 'Incorrect password.';
  req.session.save(() => res.redirect('/admin/login'));
});
router.get('/logout', (req, res) => { req.session.destroy(() => res.redirect('/admin/login')); });

// ── DASHBOARD ────────────────────────────────────────────────────
router.get('/', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    const [propsRes, enquiriesRes, agentPropsRes, agentsRes, orders, logsRes, auditRes] = await Promise.all([
      db.from('properties').select('*').order('sort_order', { ascending: true }).order('created_at', { ascending: false }),
      db.from('enquiries').select('*').order('created_at', { ascending: false }).limit(100),
      db.from('agent_properties').select('*, agents(name, email, phone)').neq('status', 'deleted').order('created_at', { ascending: false }).limit(50),
      db.from('agents').select('id, name, email, is_active, created_at').order('created_at', { ascending: false }).limit(20),
      getAllOrders(500),
      db.from('webhook_events').select('*').order('received_at', { ascending: false }).limit(100),
      db.from('audit_logs').select('*').order('created_at', { ascending: false }).limit(100),
    ]);

    const properties  = propsRes.data  || [];
    const enquiries   = enquiriesRes.data || [];
    const agentProps  = agentPropsRes.data || [];
    const agents      = agentsRes.data || [];
    const logs        = logsRes.data || [];
    const auditLogs   = auditRes.data || [];

    const { count: totalProps }   = await db.from('properties').select('*', { count: 'exact', head: true });
    const { count: activeProps }  = await db.from('properties').select('*', { count: 'exact', head: true }).eq('active', true);
    const { count: totalEnq }     = await db.from('enquiries').select('*', { count: 'exact', head: true });
    const { count: unreadEnq }    = await db.from('enquiries').select('*', { count: 'exact', head: true }).eq('is_read', false);
    const { count: totalAgentP }  = await db.from('agent_properties').select('*', { count: 'exact', head: true }).eq('status', 'published');
    const { count: totalAgents }  = await db.from('agents').select('*', { count: 'exact', head: true });

    const stats = {
      total: totalProps || 0, active: activeProps || 0,
      enquiries: totalEnq || 0, unreadEnquiries: unreadEnq || 0,
      agentPublished: totalAgentP || 0, totalAgents: totalAgents || 0,
    };

    // ── Analytics: fetch page_views aggregates ────────────────────
    let analytics = { totalAll: 0, today: 0, week: 0, month: 0, devices: [], browsers: [], oses: [], countries: [], cities: [], topPages: [], topReferrers: [], trend: [], trendPeak: 0 };
    try {
      const now = new Date();
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
      const weekStart  = new Date(now - 7 * 86400000).toISOString();
      const monthStart = new Date(now - 30 * 86400000).toISOString();

      // Fetch recent 2000 page views for client-side aggregation (efficient for moderate traffic)
      const pvRes = await db.from('page_views').select('path, device_type, browser, os, country, city, referrer, created_at')
        .order('created_at', { ascending: false }).limit(2000);
      const pvRows = pvRes.data || [];

      const { count: pvTotal } = await db.from('page_views').select('*', { count: 'exact', head: true });
      const { count: pvToday } = await db.from('page_views').select('*', { count: 'exact', head: true }).gte('created_at', todayStart);
      const { count: pvWeek }  = await db.from('page_views').select('*', { count: 'exact', head: true }).gte('created_at', weekStart);
      const { count: pvMonth } = await db.from('page_views').select('*', { count: 'exact', head: true }).gte('created_at', monthStart);

      analytics.totalAll = pvTotal || 0;
      analytics.today    = pvToday || 0;
      analytics.week     = pvWeek  || 0;
      analytics.month    = pvMonth || 0;

      // Aggregate breakdowns from recent rows
      function topN(arr, key, n) {
        const map = {};
        arr.forEach(r => { const v = r[key] || 'Unknown'; map[v] = (map[v] || 0) + 1; });
        return Object.entries(map).sort((a,b) => b[1] - a[1]).slice(0, n).map(([k,v]) => ({ label: k, count: v }));
      }
      analytics.devices     = topN(pvRows, 'device_type', 5);
      analytics.browsers    = topN(pvRows, 'browser', 8);
      analytics.oses        = topN(pvRows, 'os', 8);
      analytics.countries   = topN(pvRows, 'country', 10);
      analytics.cities      = topN(pvRows, 'city', 10);
      analytics.topPages    = topN(pvRows, 'path', 10);

      // Top referrers (clean up)
      const refRows = pvRows.filter(r => r.referrer && !r.referrer.includes(req.get('host') || 'richmanassets'));
      analytics.topReferrers = topN(refRows, 'referrer', 10).map(r => {
        try { r.label = new URL(r.label).hostname; } catch(_) {}
        return r;
      });

      // Daily trend for the last 30 days — every day present (zero-filled) so the
      // chart shows real gaps in traffic instead of silently collapsing them.
      const dayBuckets = {};
      for (let i = 29; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
        dayBuckets[d.toISOString().slice(0, 10)] = 0;
      }
      pvRows.forEach(r => {
        if (!r.created_at) return;
        const key = new Date(r.created_at).toISOString().slice(0, 10);
        if (key in dayBuckets) dayBuckets[key]++;
      });
      const trendEntries = Object.entries(dayBuckets);
      const trendPeak = Math.max(1, ...trendEntries.map(([, v]) => v));
      analytics.trend = trendEntries.map(([day, count]) => ({
        day,
        count,
        pct: Math.round((count / trendPeak) * 100),
        label: new Date(day + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }),
      }));
      analytics.trendPeak = trendPeak;
    } catch (aErr) {
      console.error('[admin/analytics]', aErr.message);
    }

    const [promoBanner, useDummyData, heroIds] = await Promise.all([
      getPromoBanner(),
      getUseDummyData(),
      getHeroPropertyIds(),
    ]);

    const allPropsForHero = [
      ...properties.map(p => ({ id: p.id, name: p.name, img_card: p.img_card })),
      ...agentProps.map(p => ({ id: p.id, name: p.name, img_card: p.img_card })),
    ];

    res.render('admin/dashboard', {
      flash: res.locals.flash,
      properties, enquiries, agentProps, agents, orders, logs, auditLogs, stats, analytics,
      promoBanner, useDummyData, heroIds, allPropsForHero,
    });
  } catch (err) {
    console.error('[admin/dashboard]', err.message);
    res.render('admin/dashboard', { flash: { type:'err', msg: err.message }, properties:[], enquiries:[], agentProps:[], agents:[], orders:[], logs:[], auditLogs:[], stats:{}, analytics:{ totalAll:0, today:0, week:0, month:0, devices:[], browsers:[], oses:[], countries:[], cities:[], topPages:[], topReferrers:[], trend:[], trendPeak:0 }, promoBanner:null, useDummyData:true, heroIds:[], allPropsForHero:[] });
  }
});

// ── ADD PROPERTY ─────────────────────────────────────────────────
router.post('/property', requireAdmin, upload.fields([
  { name: 'img_card', maxCount: 1 }, { name: 'img_hero', maxCount: 1 }, { name: 'gallery', maxCount: 10 },
]), async (req, res) => {
  const db    = getDB();
  const body  = req.body;
  const files = req.files || {};
  const propId = body.id.toLowerCase().replace(/[^a-z0-9-]/g, '-');

  const imgCard = files.img_card ? await resolveImg(files.img_card[0], propId + '-card') : null;
  const imgHero = files.img_hero ? await resolveImg(files.img_hero[0], propId + '-hero') : null;
  let galleryUrls = null;
  if (files.gallery?.length) {
    const urls = await Promise.all(files.gallery.map((f, i) => resolveImg(f, propId + '-gallery-' + i)));
    galleryUrls = JSON.stringify(urls.filter(Boolean));
  }

  try {
    await db.from('properties').insert({
      id: propId, name: body.name, loc: body.loc, area: body.area || '',
      type: body.type, listing: body.listing, price: body.price,
      price_val: parseFloat(body.price_val) || 0, price_note: body.price_note || null,
      beds: body.beds || null, baths: body.baths || null, sqft: body.sqft || null,
      subtype: body.subtype || null, details: body.details ? (typeof body.details === 'object' ? JSON.stringify(body.details) : body.details) : null,
      featured: body.featured === '1',
      has_img: !!(imgCard || imgHero), img_card: imgCard, img_hero: imgHero, gallery: galleryUrls,
      story_kicker: body.story_kicker || null, story_heading: body.story_heading || null, story_body: body.story_body || null,
      amenities: body.amenities || null, setting_heading: body.setting_heading || null,
      setting_body: body.setting_body || null, setting_pills: body.setting_pills || null,
      emi_label: body.emi_label || null, emi_val: body.emi_val || null,
      sort_order: parseInt(body.sort_order) || 99, active: true, is_dummy: false,
    });
    req.session.flash = { type:'ok', msg: `Property "${body.name}" added successfully.` };
  } catch (e) {
    req.session.flash = { type:'err', msg: 'Error: ' + e.message };
  }
  res.redirect('/admin');
});

// ── EDIT FORM ─────────────────────────────────────────────────────
router.get('/property/:id/edit', requireAdmin, async (req, res) => {
  const db = getDB();
  const { data: p } = await db.from('properties').select('*').eq('id', req.params.id).maybeSingle();
  if (!p) { req.session.flash = { type:'err', msg: 'Property not found.' }; return res.redirect('/admin'); }
  res.render('admin/edit', { p, flash: res.locals.flash });
});

// ── SAVE EDIT ─────────────────────────────────────────────────────
router.post('/property/:id/edit', requireAdmin, upload.fields([
  { name: 'gallery', maxCount: 10 },
]), async (req, res) => {
  const db    = getDB();
  const body  = req.body;
  const files = req.files || {};
  const id    = req.params.id;

  const { data: existing } = await db.from('properties').select('*').eq('id', id).maybeSingle();
  if (!existing) { req.session.flash = { type:'err', msg: 'Property not found.' }; return res.redirect('/admin'); }

  // Existing photos are a single merged set (gallery ∪ legacy img_card/img_hero), addressed by
  // "e{index}" tokens — this must mirror the merge the edit view builds so tokens line up.
  let existingCombined = [];
  try { existingCombined = JSON.parse(existing.gallery || '[]'); } catch (_) {}
  if (existing.img_card && !existingCombined.includes(existing.img_card)) existingCombined.push(existing.img_card);
  if (existing.img_hero && !existingCombined.includes(existing.img_hero)) existingCombined.push(existing.img_hero);

  const newUrls = files.gallery?.length
    ? (await Promise.all(files.gallery.map((f, i) => resolveImg(f, id + '-gallery-' + Date.now() + '-' + i)))).filter(Boolean)
    : [];

  const removeTokens = [].concat(body.gallery_remove || []);
  const orderTokens = body.gallery_order
    ? body.gallery_order.split(',').filter(Boolean)
    : existingCombined.map((_, i) => 'e' + i);
  const keptExisting = orderTokens
    .filter((t) => !removeTokens.includes(t) && /^e\d+$/.test(t))
    .map((t) => existingCombined[Number(t.slice(1))])
    .filter(Boolean);
  const finalGallery = keptExisting.concat(newUrls);

  const tokenToUrl = (t) => {
    if (!t) return null;
    if (/^e\d+$/.test(t)) return existingCombined[Number(t.slice(1))] || null;
    if (/^n\d+$/.test(t)) return newUrls[Number(t.slice(1))] || null;
    return null;
  };
  let imgHero = tokenToUrl(body.hero_pick);
  if (!imgHero || !finalGallery.includes(imgHero)) imgHero = finalGallery[0] || null;
  let imgCard = tokenToUrl(body.card_pick);
  if (!imgCard || !finalGallery.includes(imgCard)) imgCard = finalGallery[0] || null;

  try {
    await db.from('properties').update({
      name: body.name, loc: body.loc, area: body.area || '', type: body.type, listing: body.listing,
      price: body.price, price_val: parseFloat(body.price_val) || 0, price_note: body.price_note || null,
      beds: body.beds || null, baths: body.baths || null, sqft: body.sqft || null, subtype: body.subtype || null,
      details: body.details !== undefined ? (typeof body.details === 'object' ? JSON.stringify(body.details) : body.details) : existing.details,
      featured: body.featured === '1', has_img: !!(imgCard || imgHero), img_card: imgCard, img_hero: imgHero,
      gallery: finalGallery.length ? JSON.stringify(finalGallery) : null,
      story_kicker: body.story_kicker || null, story_heading: body.story_heading || null, story_body: body.story_body || null,
      amenities: body.amenities || null, setting_heading: body.setting_heading || null,
      setting_body: body.setting_body || null, setting_pills: body.setting_pills || null,
      emi_label: body.emi_label || null, emi_val: body.emi_val || null, sort_order: parseInt(body.sort_order) || 99,
    }).eq('id', id);
    req.session.flash = { type:'ok', msg: `"${body.name}" updated.` };
    return req.session.save(() => res.redirect('/admin'));
  } catch (e) { req.session.flash = { type:'err', msg: 'Error: ' + e.message }; }
  res.redirect('/admin/property/' + id + '/edit');
});

// ── QUICK ADD: SHOW FORM ──────────────────────────────────────────
router.get('/quick-add', requireAdmin, (req, res) => {
  res.render('admin/quick-add', { flash: res.locals.flash });
});

// ── QUICK ADD: EXTRACT FROM TEXT ──────────────────────────────────
router.post('/quick-add/extract', requireAdmin, async (req, res) => {
  const { text } = req.body;
  if (!text || typeof text !== 'string') {
    return res.status(400).json({ error: 'text required' });
  }
  try {
    const extracted = await extractPropertyFromText(text);
    res.json(extracted);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Extraction failed' });
  }
});

// ── QUICK ADD: SAVE PROPERTY ──────────────────────────────────────
const MAX_QUICK_ADD_PHOTOS = 24;

// Multer throws before the route body runs, and the default Express handler
// answers with an HTML error page — which the fetch() on this page then tries to
// parse as JSON. Catch it here so the admin gets a readable reason instead.
function acceptPhotos(req, res, next) {
  upload.array('gallery', MAX_QUICK_ADD_PHOTOS)(req, res, err => {
    if (!err) return next();

    const tooMany = err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT';
    const tooBig = err.code === 'LIMIT_FILE_SIZE';
    console.error('[quick-add] upload rejected:', err.code || err.message);

    return res.status(400).json({
      error: tooMany
        ? `Too many photos — ${MAX_QUICK_ADD_PHOTOS} max. Remove a few and save again.`
        : tooBig
          ? 'One of those photos is over 8 MB. Remove it or use a smaller version.'
          : 'Could not read those photos. Try selecting them again.',
    });
  });
}

function acceptVideo(req, res, next) {
  uploadVideo.single('video')(req, res, err => {
    if (!err) return next();

    const tooBig = err.code === 'LIMIT_FILE_SIZE';
    console.error('[quick-add] video upload rejected:', err.code || err.message);

    return res.status(400).json({
      error: tooBig
        ? 'That video is over 100 MB. Use a smaller clip or a shorter format.'
        : 'Could not read that video. Try a different file.',
    });
  });
}

router.post('/quick-add', requireAdmin, acceptPhotos, async (req, res) => {
  const db = getDB();
  const body = req.body;
  const files = req.files || [];

  if (!body.name || !body.loc) {
    return res.status(400).json({ error: 'Name and location are required.' });
  }

  // Slug from name, with a numeric suffix when that slug is already taken.
  let propId = (body.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!propId) propId = 'prop';
  const { data: taken } = await db.from('properties').select('id').like('id', propId + '%');
  const takenIds = new Set((taken || []).map(r => r.id));
  if (takenIds.has(propId)) {
    let n = 2;
    while (takenIds.has(propId + '-' + n)) n++;
    propId = propId + '-' + n;
  }

  // First photo doubles as hero + card; the rest fill the gallery.
  let imgCard = null, imgHero = null, galleryUrls = null;
  if (files.length) {
    const urls = (await Promise.all(
      files.map((f, i) => resolveImg(f, propId + '-' + i))
    )).filter(Boolean);
    if (urls.length) {
      imgCard = imgHero = urls[0];
      galleryUrls = JSON.stringify(urls);
    }
  }

  try {
    const { error } = await db.from('properties').insert({
      id: propId,
      name: body.name,
      loc: body.loc,
      area: body.area || '',
      type: body.type || 'House', // column is NOT NULL; admin can correct it on the edit page
      listing: body.listing || 'sale',
      price: body.price || 'Price on request', // column is NOT NULL
      price_val: parseFloat(body.price_val) || 0,
      price_note: body.price_note || null,
      beds: body.beds || null,
      baths: body.baths || null,
      sqft: body.sqft || null,
      subtype: body.subtype || null,
      featured: false,
      has_img: !!(imgCard || imgHero),
      img_card: imgCard,
      img_hero: imgHero,
      gallery: galleryUrls,
      amenities: body.amenities || null,
      setting_body: body.setting_body || null,
      sort_order: 99,
      active: true,
      is_dummy: false,
      video_on_request: body.video_on_request === 'on',
    });

    if (error) throw new Error(error.message);
    return res.json({ ok: true, id: propId });
  } catch (err) {
    console.error('[quick-add] save failed:', err.message);
    const missingCol = /video_on_request/.test(err.message);
    return res.status(500).json({
      error: missingCol
        ? 'Database is missing the video_on_request column — run migration 009 (see MIGRATIONS.md).'
        : 'Could not save: ' + err.message,
    });
  }
});

// ── QUICK ADD: READ PHOTOS ────────────────────────────────────────
// Reads only what is visible in the uploaded photos — no floor plans, no
// paperwork, no guessing at price. Reuses acceptPhotos so multer failures come
// back as JSON instead of an HTML error page.
router.post('/quick-add/analyze-photos', requireAdmin, acceptPhotos, async (req, res) => {
  const files = req.files || [];
  if (!files.length) {
    return res.status(400).json({ error: 'Add some photos first.' });
  }
  try {
    const result = await extractFromPhotos(files);
    return res.json(result);
  } catch (err) {
    console.error('[quick-add] photo analysis failed:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── QUICK ADD: REWRITE TEXT ────────────────────────────────────────
// Cleans up admin-written prose (setting notes / amenities list) without
// inventing facts — same key/model rotation as the extract paths.
router.post('/quick-add/rewrite', requireAdmin, async (req, res) => {
  const text = (req.body && req.body.text) || '';
  const field = (req.body && req.body.field) || 'setting_body';
  if (!text.trim()) {
    return res.status(400).json({ error: 'Write a little first — there is nothing here to rewrite.' });
  }
  try {
    const rewritten = await rewriteText(text, field);
    return res.json({ text: rewritten });
  } catch (err) {
    console.error('[quick-add] rewrite failed:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── QUICK ADD: EXTRACT VIDEO FRAMES (streamed real progress) ──────
// Responds with newline-delimited JSON (NDJSON): one {stage,pct} line per
// real event as it happens, then a final {frames:[...]} or {error} line.
// ffmpeg's own 'progress' event (percent of video duration processed) drives
// the extraction percentage — nothing here is simulated or timer-based.
router.post('/quick-add/extract-video-frames', requireAdmin, acceptVideo, async (req, res) => {
  const tmpDir = os.tmpdir();
  const videoId = crypto.randomUUID();
  let tempVideoPath = null;
  let framePaths = [];

  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Cache-Control', 'no-cache');
  // Nginx/Vercel proxies buffer by default, which would defeat streaming —
  // harmless to set even when nothing in front of this server honours it.
  res.setHeader('X-Accel-Buffering', 'no');

  const send = (obj) => res.write(JSON.stringify(obj) + '\n');

  try {
    if (!req.file) {
      send({ stage: 'error', error: 'No video file provided.' });
      return res.end();
    }

    const videoMimetype = req.file.mimetype || '';
    const allowedMimetypes = ['video/mp4', 'video/quicktime', 'video/webm', 'video/x-matroska'];
    if (!allowedMimetypes.includes(videoMimetype)) {
      send({ stage: 'error', error: `Unsupported video format. Accepted: ${allowedMimetypes.join(', ')}` });
      return res.end();
    }

    send({ stage: 'uploaded', pct: 5 });

    const ext = videoMimetype === 'video/quicktime' ? '.mov' : (videoMimetype === 'video/webm' ? '.webm' : (videoMimetype === 'video/x-matroska' ? '.mkv' : '.mp4'));
    tempVideoPath = path.join(tmpDir, videoId + ext);
    fs.writeFileSync(tempVideoPath, req.file.buffer);

    // Real duration, read via ffprobe, so ffmpeg's percent progress means something.
    const durationSec = await new Promise((resolve) => {
      ffmpeg.ffprobe(tempVideoPath, (err, data) => {
        resolve(err ? 0 : (data.format?.duration || 0));
      });
    });
    send({ stage: 'probed', pct: 10 });

    const frameTemplate = path.join(tmpDir, videoId + '-frame-%02d.jpg');
    let frameCount = 0;

    await new Promise((resolve, reject) => {
      ffmpeg(tempVideoPath)
        .outputOptions([
          '-vf', "select='gt(scene,0.28)',showinfo",
          '-vsync', 'vfr',
          '-frames:v', '12',
          '-q:v', '3'
        ])
        .output(frameTemplate)
        .on('progress', (p) => {
          // p.percent is unreliable for filtered output, so derive from the
          // timemark ffmpeg reports against the real probed duration. When
          // duration is unknown (some containers omit it) send no pct at all
          // rather than invent one — the client shows an indeterminate bar.
          const seconds = timemarkToSeconds(p.timemark);
          const evt = { stage: 'extracting' };
          if (durationSec > 0) evt.pct = Math.min(85, 10 + Math.round((seconds / durationSec) * 75));
          send(evt);
        })
        .on('end', () => {
          for (let i = 1; i <= 12; i++) {
            const frameFile = path.join(tmpDir, videoId + '-frame-' + String(i).padStart(2, '0') + '.jpg');
            if (fs.existsSync(frameFile)) {
              frameCount++;
              framePaths.push(frameFile);
            } else {
              break;
            }
          }
          resolve();
        })
        .on('error', reject)
        .run();
    });

    // Fallback: if we got fewer than 4 frames, try fixed interval
    if (frameCount < 4) {
      framePaths = [];
      frameCount = 0;
      send({ stage: 'fallback', pct: 60 });
      const fallbackTemplate = path.join(tmpDir, videoId + '-fb-%02d.jpg');

      await new Promise((resolve, reject) => {
        ffmpeg(tempVideoPath)
          .outputOptions([
            '-vf', 'fps=1/3',
            '-frames:v', '12',
            '-q:v', '3'
          ])
          .output(fallbackTemplate)
          .on('progress', (p) => {
            const seconds = timemarkToSeconds(p.timemark);
            const evt = { stage: 'extracting' };
            if (durationSec > 0) evt.pct = Math.min(90, 60 + Math.round((seconds / durationSec) * 25));
            send(evt);
          })
          .on('end', () => {
            for (let i = 1; i <= 12; i++) {
              const frameFile = path.join(tmpDir, videoId + '-fb-' + String(i).padStart(2, '0') + '.jpg');
              if (fs.existsSync(frameFile)) {
                frameCount++;
                framePaths.push(frameFile);
              } else {
                break;
              }
            }
            resolve();
          })
          .on('error', reject)
          .run();
      });
    }

    send({ stage: 'reading', pct: 92 });

    const frames = [];
    for (const framePath of framePaths) {
      const buffer = fs.readFileSync(framePath);
      frames.push('data:image/jpeg;base64,' + buffer.toString('base64'));
    }

    send({ stage: 'done', pct: 100, frames });
    res.end();
  } catch (err) {
    console.error('[quick-add] video extraction failed:', err.message);
    send({ stage: 'error', error: 'Could not process that video. Try a shorter clip or a different format.' });
    res.end();
  } finally {
    try {
      if (tempVideoPath && fs.existsSync(tempVideoPath)) {
        fs.unlinkSync(tempVideoPath);
      }
      for (const framePath of framePaths) {
        if (fs.existsSync(framePath)) {
          fs.unlinkSync(framePath);
        }
      }
    } catch (cleanupErr) {
      console.error('[quick-add] cleanup failed:', cleanupErr.message);
    }
  }
});

// 'HH:MM:SS.ms' -> seconds, as reported by ffmpeg's progress event.
function timemarkToSeconds(timemark) {
  if (!timemark) return 0;
  const parts = String(timemark).split(':').map(Number);
  if (parts.some(Number.isNaN)) return 0;
  while (parts.length < 3) parts.unshift(0);
  const [h, m, s] = parts;
  return h * 3600 + m * 60 + s;
}

// ── TOGGLE ACTIVE ─────────────────────────────────────────────────
router.post('/property/:id/toggle', requireAdmin, async (req, res) => {
  const db = getDB();
  const { data: p } = await db.from('properties').select('active').eq('id', req.params.id).maybeSingle();
  if (p) await db.from('properties').update({ active: !p.active }).eq('id', req.params.id);
  res.redirect('/admin');
});

// ── DELETE ADMIN PROPERTY ─────────────────────────────────────────
router.post('/property/:id/delete', requireAdmin, async (req, res) => {
  const db = getDB();
  const { data: p } = await db.from('properties').select('name').eq('id', req.params.id).maybeSingle();
  await db.from('properties').delete().eq('id', req.params.id);
  req.session.flash = { type:'ok', msg: `"${p ? p.name : req.params.id}" deleted.` };
  res.redirect('/admin');
});

// ── ENQUIRY ACTIONS ──────────────────────────────────────────────
router.post('/enquiries/:id/toggle-read', requireAdmin, async (req, res) => {
  const db = getDB();
  const { data: e } = await db.from('enquiries').select('is_read').eq('id', req.params.id).maybeSingle();
  if (e) await db.from('enquiries').update({ is_read: !e.is_read }).eq('id', req.params.id);
  req.session.save(() => res.redirect('/admin?tab=enquiries'));
});
router.post('/enquiries/mark-all-read', requireAdmin, async (req, res) => {
  const db = getDB();
  await db.from('enquiries').update({ is_read: true }).eq('is_read', false);
  req.session.save(() => res.redirect('/admin?tab=enquiries'));
});
router.post('/enquiries/:id/delete', requireAdmin, async (req, res) => {
  const db = getDB();
  await db.from('enquiries').delete().eq('id', req.params.id);
  req.session.flash = { type:'ok', msg: 'Enquiry deleted successfully.' };
  req.session.save(() => res.redirect('/admin?tab=enquiries'));
});

// ── AGENT LISTINGS (Admin actions) ───────────────────────────────
router.post('/agent-listings/:id/archive', requireAdmin, async (req, res) => {
  try { await propSvc.archiveProperty(req.params.id); req.session.flash = { type:'ok', msg: 'Listing archived.' }; }
  catch (err) { req.session.flash = { type:'err', msg: err.message }; }
  res.redirect('/admin?tab=agent-listings');
});

router.post('/agent-listings/:id/refund', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    const { data: prop } = await db.from('agent_properties').select('paid_order_id').eq('id', req.params.id).maybeSingle();
    if (!prop?.paid_order_id) throw new Error('No paid order found for this listing.');
    const result = await initiateRefund(prop.paid_order_id, req.body.reason || 'Admin initiated refund');
    req.session.flash = { type:'ok', msg: `Refund initiated: ${result.refund_id}` };
  } catch (err) { req.session.flash = { type:'err', msg: err.message }; }
  res.redirect('/admin?tab=agent-listings');
});

// ── AGENT LISTINGS RESTORE (Admin Action) ─────────────────────────
router.post('/agent-listings/:id/restore', requireAdmin, async (req, res) => {
  try {
    await propSvc.restoreProperty(req.params.id);
    req.session.flash = { type: 'ok', msg: 'Listing restored successfully from Trash.' };
  } catch (err) {
    req.session.flash = { type: 'err', msg: err.message };
  }
  res.redirect('/admin?tab=agent-listings');
});

// ── AGENT MANAGEMENT ─────────────────────────────────────────────
router.post('/agents/:id/toggle', requireAdmin, async (req, res) => {
  try {
    const newState = await agentSvc.toggleAgentActive(req.params.id);
    req.session.flash = { type:'ok', msg: `Agent ${newState ? 'reactivated' : 'banned'}.` };
  } catch (err) { req.session.flash = { type:'err', msg: err.message }; }
  res.redirect('/admin?tab=agents');
});

// ── PURGE JUNK / TEST AGENTS (Admin Action) ──────────────────────
router.post('/agents/purge-test-agents', requireAdmin, async (req, res) => {
  const db = getDB();
  try {
    const { data: testAgents } = await db.from('agents').select('id, name, email').or('email.like.agent_test_%,email.like.testagent_%');
    if (testAgents && testAgents.length > 0) {
      const ids = testAgents.map(a => a.id);
      await db.from('agents').delete().in('id', ids);
      req.session.flash = { type: 'ok', msg: `Purged ${ids.length} test/junk accounts from database.` };
    } else {
      req.session.flash = { type: 'ok', msg: 'No test/junk accounts found.' };
    }
  } catch (err) {
    req.session.flash = { type: 'err', msg: err.message };
  }
  res.redirect('/admin?tab=agents');
});

// ── DELETE INDIVIDUAL AGENT ACCOUNT (Admin Action) ───────────────
router.post('/agents/:id/delete', requireAdmin, async (req, res) => {
  const db = getDB();
  try {
    const { data: ag } = await db.from('agents').select('name').eq('id', req.params.id).maybeSingle();
    await db.from('agents').delete().eq('id', req.params.id);
    req.session.flash = { type: 'ok', msg: `Agent "${ag ? ag.name : req.params.id}" deleted permanently.` };
  } catch (err) {
    req.session.flash = { type: 'err', msg: err.message };
  }
  res.redirect('/admin?tab=agents');
});

// ── PAYMENTS / WEBHOOK LOGS (Admin view) ─────────────────────────
router.get('/payments', requireAdmin, async (req, res) => {
  try {
    const orders = await getAllOrders(200);
    res.render('admin/payments', { title: 'Payments | Admin', flash: res.locals.flash, orders });
  } catch (err) {
    res.render('admin/payments', { title: 'Payments | Admin', flash: { type:'err', msg: err.message }, orders: [] });
  }
});

router.get('/invoices/:orderId', requireAdmin, async (req, res) => {
  try {
    const orderId = req.params.orderId;
    const orders = await getAllOrders(500);
    let order = orders.find(o => 
      String(o.internal_order_id) === String(orderId) || 
      String(o.id) === String(orderId) || 

      String(o.razorpay_order_id) === String(orderId) ||
      String(o.property_id) === String(orderId)
    );

    if (!order) {
      const db = getDB();
      // id is BIGINT — only include it in the OR filter when orderId actually looks numeric,
      // otherwise Postgres rejects the whole filter with a type-cast error (e.g. Razorpay's "order_xxx" ids).
      const orFilters = [`internal_order_id.eq.${orderId}`, `razorpay_order_id.eq.${orderId}`];
      if (/^\d+$/.test(orderId)) orFilters.push(`id.eq.${orderId}`);
      const { data: dbOrder } = await db
        .from('payment_orders')
        .select('*, agents(*), agent_properties(*)')
        .or(orFilters.join(','))
        .maybeSingle();
      if (dbOrder) {
        order = dbOrder;
        if (!order.internal_order_id) order.internal_order_id = order.razorpay_order_id || String(order.id);
      }
    }

    if (!order) return res.status(404).send('Invoice not found');

    let agent = order.agents;
    if (!agent && order.agent_id) {
      try {
        const db = getDB();
        const { data: ag } = await db.from('agents').select('*').eq('id', order.agent_id).maybeSingle();
        if (ag) agent = ag;
      } catch (_) {}
    }
    if (!agent) agent = { name: 'Agent #' + (order.agent_id || ''), email: 'agent@richmanassets.com' };

    res.render('agent/invoice-detail', {
      title: `Invoice ${order.internal_order_id || order.id} | RichManAssets`,
      robots: 'noindex,nofollow',
      order,
      agent,
    });
  } catch (err) {
    console.error('[admin/invoices/:orderId]', err.message);
    res.status(500).send('Server error loading invoice');
  }
});

router.get('/webhook-logs', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    const { data: logs } = await db.from('webhook_events').select('*').order('received_at', { ascending: false }).limit(100);
    res.render('admin/webhook-logs', { title: 'Webhook Logs | Admin', flash: null, logs: logs || [] });
  } catch (err) {
    res.render('admin/webhook-logs', { title: 'Webhook Logs | Admin', flash: { type:'err', msg: err.message }, logs: [] });
  }
});

// ── ADMIN ANALYTICS DASHBOARDS ──────────────────────────────────
const analyticsSvc = require('../services/adminAnalyticsService');

router.get('/analytics/agents', requireAdmin, async (req, res) => {
  try {
    const analytics = await analyticsSvc.getAgentAnalytics();
    res.render('admin/analytics-agents', {
      title: 'Agent Analytics | Admin',
      flash: res.locals.flash,
      analytics,
    });
  } catch (err) {
    console.error('[GET /admin/analytics/agents]', err.message);
    res.status(500).send('Error loading Agent Analytics');
  }
});

router.get('/analytics/enquiries', requireAdmin, async (req, res) => {
  try {
    const analytics = await analyticsSvc.getEnquiryAnalytics();
    res.render('admin/analytics-enquiries', {
      title: 'Enquiry Analytics | Admin',
      flash: res.locals.flash,
      analytics,
    });
  } catch (err) {
    console.error('[GET /admin/analytics/enquiries]', err.message);
    res.status(500).send('Error loading Enquiry Analytics');
  }
});

router.get('/analytics/payments', requireAdmin, async (req, res) => {
  try {
    const analytics = await analyticsSvc.getPaymentAnalytics();
    res.render('admin/analytics-payments', {
      title: 'Payment Analytics & Reconciliation | Admin',
      flash: res.locals.flash,
      analytics,
    });
  } catch (err) {
    console.error('[GET /admin/analytics/payments]', err.message);
    res.status(500).send('Error loading Payment Analytics');
  }
});

// ── ADMIN REFUND ACTION ──────────────────────────────────────────
router.post('/payments/:id/refund', requireAdmin, async (req, res) => {
  const db = getDB();
  const paymentId = req.params.id;
  const { reason, amount_paise } = req.body;

  try {
    const { data: payment } = await db.from('payments').select('*, payment_orders(*)').eq('id', paymentId).single();
    if (!payment) throw new Error('Payment not found');

    if (payment.status === 'refunded') {
      throw new Error('This payment has already been refunded.');
    }
    if (payment.status !== 'captured') {
      throw new Error(`Only captured payments can be refunded (this one is "${payment.status}").`);
    }
    if (!payment.razorpay_payment_id) {
      throw new Error('This payment has no Razorpay payment id and cannot be refunded automatically.');
    }

    // Clamp to what was actually captured. The amount arrives from a form field, and an
    // unclamped parseInt let a typo (or a crafted POST) refund more than the customer paid.
    const requested = parseInt(amount_paise, 10);
    const refundAmount = Number.isInteger(requested) && requested > 0
      ? Math.min(requested, payment.amount_paise)
      : payment.amount_paise;

    const razorpaySvc = require('../services/razorpayService');
    const refundReason = reason || 'Admin Initiated Refund';
    const adminUser = req.session.adminUser || 'admin';

    const rzpRefund = await razorpaySvc.initiateRazorpayRefund({
      razorpay_payment_id: payment.razorpay_payment_id,
      amount_paise: refundAmount,
      notes: { reason: refundReason, admin: adminUser },
    });

    const refundRow = {
      payment_id: payment.id,
      razorpay_refund_id: rzpRefund.id,
      amount_paise: refundAmount,
      status: rzpRefund.status === 'processed' ? 'processed' : 'pending',
      reason: refundReason,
      initiated_by: adminUser,
      created_at: new Date().toISOString(),
    };

    const insertRes = await db.from('refunds').insert(refundRow);
    if (insertRes.error) {
      // Money has already moved — surface it rather than reporting clean success.
      console.error('[Admin Refund] refunds insert failed after Razorpay refund succeeded:', {
        razorpay_refund_id: rzpRefund.id, error: insertRes.error.message,
      });
    }

    await db.from('payments').update({ status: 'refunded' }).eq('id', payment.id);

    if (payment.payment_orders?.razorpay_order_id) {
      await db.from('payment_orders').update({
        status: 'refund_initiated',
        refund_id: rzpRefund.id,
        refund_amount_paise: refundAmount,
        refund_status: rzpRefund.status || 'pending',
        updated_at: new Date().toISOString(),
      }).eq('razorpay_order_id', payment.payment_orders.razorpay_order_id);
    }

    const refundedRs = (refundAmount / 100).toLocaleString('en-IN');
    req.session.flash = { type: 'ok', msg: `Refund of ₹${refundedRs} initiated: ${rzpRefund.id}` };
  } catch (err) {
    console.error('[Admin Refund Error]:', err.message);
    req.session.flash = { type: 'err', msg: err.message };
  }
  res.redirect('/admin/analytics/payments');
});

// ── AGENT DEEP AUDIT VIEW & CONTROLS ─────────────────────────────
router.get('/agents/:id', requireAdmin, async (req, res) => {
  const agentAuthSvc = require('../services/agentAuthService');
  try {
    const auditData = await agentAuthSvc.getAgentFullAudit(req.params.id);
    if (!auditData || !auditData.agent) {
      req.session.flash = { type: 'err', msg: 'Agent not found.' };
      return res.redirect('/admin?tab=agents');
    }
    res.render('admin/agent-detail', {
      title: `Agent: ${auditData.agent.name} | Admin`,
      flash: res.locals.flash,
      auditData,
    });
  } catch (err) {
    console.error('[GET /admin/agents/:id Error]:', err.message);
    res.status(500).send('Error loading Agent profile & audit details.');
  }
});

// ── ADMIN RESET AGENT PASSWORD ───────────────────────────────────
router.post('/agents/:id/reset-password', requireAdmin, async (req, res) => {
  const agentAuthSvc = require('../services/agentAuthService');
  const { new_password } = req.body;
  if (!new_password || new_password.length < 8) {
    req.session.flash = { type: 'err', msg: 'Password must be at least 8 characters long.' };
    return res.redirect(`/admin/agents/${req.params.id}`);
  }
  try {
    await agentAuthSvc.resetAgentPassword({
      agentId: req.params.id,
      newPassword: new_password,
      adminUser: 'admin',
    });
    req.session.flash = { type: 'ok', msg: 'Agent password reset successfully. All active sessions revoked.' };
  } catch (err) {
    req.session.flash = { type: 'err', msg: err.message };
  }
  res.redirect(`/admin/agents/${req.params.id}`);
});

// ── ADMIN REVOKE ALL AGENT SESSIONS ──────────────────────────────
router.post('/agents/:id/revoke-sessions', requireAdmin, async (req, res) => {
  const agentAuthSvc = require('../services/agentAuthService');
  try {
    await agentAuthSvc.revokeAgentSessions({
      agentId: req.params.id,
      adminUser: 'admin',
    });
    req.session.flash = { type: 'ok', msg: 'All active sessions for this agent have been forcibly revoked.' };
  } catch (err) {
    req.session.flash = { type: 'err', msg: err.message };
  }
  res.redirect(`/admin/agents/${req.params.id}`);
});

// ── MANUAL AGENT STATUS OVERRIDE ─────────────────────────────────
router.post('/agents/:id/status', requireAdmin, async (req, res) => {
  const agentAuthSvc = require('../services/agentAuthService');
  const { new_status, reason } = req.body;
  try {
    await agentAuthSvc.updateAgentStatus(req.params.id, new_status, reason || 'Admin manual override', 'admin');
    req.session.flash = { type: 'ok', msg: `Agent status updated to "${new_status}".` };
  } catch (err) {
    req.session.flash = { type: 'err', msg: err.message };
  }
  res.redirect(`/admin/agents/${req.params.id}`);
});


router.post('/settings/promo-banner', requireAdmin, upload.single('banner_photo'), async (req, res) => {
  const { active, placement, kicker, title, subtitle, bg_img, cta_text, cta_link } = req.body;
  let bannerImg = bg_img;

  if (req.file) {
    const uploadedUrl = await resolveImg(req.file, `promo-ad-banner-${Date.now()}`);
    if (uploadedUrl) bannerImg = uploadedUrl;
  }

  await updatePromoBanner({
    active: active === 'on' || active === 'true' || active === true,
    placement: placement || 'all',
    kicker, title, subtitle,
    bg_img: bannerImg,
    cta_text, cta_link,
  });

  req.session.flash = { type: 'ok', msg: 'Promotional Ad Banner updated successfully!' };
  res.redirect('/admin');
});

// ── TOGGLE DUMMY DATA ────────────────────────────────────────────
router.post('/settings/toggle-dummy-data', requireAdmin, async (req, res) => {
  try {
    const current = await getUseDummyData();
    await setUseDummyData(!current);
    req.session.flash = { type: 'ok', msg: `Dummy data turned ${!current ? 'ON' : 'OFF'}.` };
  } catch (err) {
    console.error('[toggle-dummy-data]', err.message);
    req.session.flash = { type: 'err', msg: err.message };
  }
  res.redirect('/admin');
});

// ── SET HERO PROPERTIES ──────────────────────────────────────────
router.post('/settings/hero', requireAdmin, async (req, res) => {
  try {
    const ids = [].concat(req.body.hero_ids || []).filter(Boolean).slice(0, 6);
    await setHeroPropertyIds(ids);
    req.session.flash = { type: 'ok', msg: 'Hero section updated.' };
  } catch (err) {
    console.error('[set-hero]', err.message);
    req.session.flash = { type: 'err', msg: err.message };
  }
  res.redirect('/admin');
});

module.exports = router;

