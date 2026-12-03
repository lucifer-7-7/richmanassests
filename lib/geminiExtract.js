'use strict';

// The REST call is a single POST, so we skip the SDK: @google/generative-ai is
// the deprecated package and its replacement would be another dependency to
// track for one request.
// "-latest" tracks whatever is newest, which is also whatever is busiest. When
// it is overloaded we fall back to a pinned build that carries less traffic.
const MODELS = ['gemini-flash-latest', 'gemini-3.5-flash-lite', 'gemini-3.5-flash'];

const apiUrl = model =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

const TYPES = ['Villa', 'House', 'Estate', 'Apartment', 'Plot', 'Commercial', 'Agricultural'];
const LISTINGS = ['sale', 'rent', 'lease'];

// Every field is nullable on purpose: the model must be able to say "not stated"
// instead of inventing a value to satisfy the schema.
const S = { type: 'STRING', nullable: true };
const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    name: S, loc: S, area: S, subtype: S,
    type: { type: 'STRING', nullable: true, enum: [...TYPES] },
    listing: { type: 'STRING', nullable: true, enum: [...LISTINGS] },
    price: S, price_note: S, beds: S, baths: S, sqft: S, setting_body: S,
    price_val: { type: 'NUMBER', nullable: true },
    amenities: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  // Listed so the model returns each key explicitly (as null when absent) rather
  // than omitting it and leaving us guessing whether it looked.
  required: ['name', 'loc', 'area', 'type', 'listing', 'price', 'price_val', 'amenities'],
};

// Index of the key that last worked, so we don't retry exhausted keys first.
let keyIndex = 0;

function getApiKeys() {
  return (process.env.GEMINI_API_KEYS || '')
    .split(',')
    .map(k => k.trim())
    // Ignore the placeholder values shipped in .env.
    .filter(k => k && !/^your_key/i.test(k));
}

async function extractPropertyFromText(text) {
  if (!text || text.trim().length < 10) {
    throw new Error('Paste a bit more text — there is not enough here to read.');
  }

  const keys = getApiKeys();
  if (keys.length === 0) {
    throw new Error('No Gemini API keys set. Add GEMINI_API_KEYS to .env and restart the server.');
  }

  let lastError = null;
  let overloaded = false;

  // 503s from the flash models come in runs, so give them several tries across
  // both models before giving up. One pass per key on top of that.
  const maxAttempts = keys.length + 5;
  let modelIndex = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const currentKey = keys[keyIndex % keys.length];
    const currentModel = MODELS[modelIndex % MODELS.length];
    try {
      const prompt = `Extract property details from this WhatsApp broker message and return ONLY valid JSON (no markdown, no extra text). If a field is missing or unclear, use null.

Text to parse:
${text}

Return JSON object with these fields:
{
  "name": "SEO listing title, max 50 chars — see title rules below",
  "loc": "location/city",
  "area": "area/locality within the location",
  "type": "one of: Villa, House, Estate, Apartment, Plot, Commercial, Agricultural (or null if unclear)",
  "subtype": "optional subtype or null",
  "listing": "one of: sale, rent, lease (default: sale)",
  "price": "display price string e.g. '₹38 Lac' (or null)",
  "price_val": "numeric value in integer rupees or null",
  "price_note": "suffix like '/month' or null",
  "beds": "number or '3 BHK' or null (for non-Plot types)",
  "baths": "number or null (for non-Plot types)",
  "sqft": "area in sqft or specify unit like '2400 sqft' or null",
  "amenities": ["array", "of", "short", "amenity", "phrases", "or", "empty", "if", "none"],
  "setting_body": "landmark/distance sentences or null"
}

For amenities: extract anything that looks like a feature/facility (CCTV, security guard, solar, parking, water, etc.). Abbreviations OK. Do not repeat the property name, price, or location.

RULES — these matter more than filling every field:
- Copy values from the text. Do NOT invent, guess, infer, or embellish anything.
- If a field is not stated in the text, return null. A null is correct and expected; a plausible-sounding guess is a bug.
TITLE RULES for "name" — this is the page's SEO headline, so it must read like a search query:
- Shape: <specs> <property type> for <sale|rent> in <area>, <city>. Example: "3 BHK Apartment for Sale in Brammagiri, Udupi".
- Drop any part that is not stated in the text rather than guessing it. If the text has no area, use just the city.
- Normalise casing and spacing of specs: "3bhk" becomes "3 BHK", "2bhk" becomes "2 BHK".
- Keep it under 60 characters, front-load the keywords, and use no marketing adjectives ("luxury", "stunning", "prime"), no emoji, no price, no ALL CAPS.
- Every word must trace back to the text or to the type/listing fields above. Do not invent a project or building name.
- Do not convert, round, or "tidy" numbers beyond parsing them.
- Use exactly the field names listed above. Do not add fields, nest objects, or rename anything.`;

      const res = await fetch(apiUrl(currentModel), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-goog-api-key': currentKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            // Force the exact shape we expect. Without this the model is free to
            // invent its own field names and nesting, which parses fine as JSON
            // but silently maps to nothing.
            responseMimeType: 'application/json',
            responseSchema: RESPONSE_SCHEMA,
            // Deterministic: we want transcription, not creative writing.
            temperature: 0,
          },
        }),
      });

      if (!res.ok) {
        // Surface the status so the rotation check below can tell a quota or
        // auth failure (per-key) from anything else (fails on every key).
        const detail = await res.text();
        throw new Error(`${res.status} ${detail.slice(0, 300)}`);
      }

      const payload = await res.json();
      const raw = (payload.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
      if (!raw) throw new Error('Gemini returned an empty response.');

      // The model often wraps JSON in a markdown fence despite the instruction.
      const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
      const jsonStr = fenced ? fenced[1] : raw;

      return cleanExtract(JSON.parse(jsonStr));
    } catch (err) {
      lastError = err;
      const msg = err.message || '';

      // 503/UNAVAILABLE means Google is busy, not that the key is bad. Same key,
      // short backoff, try again.
      if (/\b503\b|UNAVAILABLE|high demand|overloaded/i.test(msg)) {
        overloaded = true;
        // Alternate models: if one is saturated the other often is not.
        modelIndex++;
        const waitMs = 800 * Math.pow(2, Math.min(attempt, 4));
        console.warn(
          `[geminiExtract] ${currentModel} busy — retrying on ` +
          `${MODELS[modelIndex % MODELS.length]} in ${waitMs}ms`
        );
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }

      // A retired or unavailable model is not a bad key: try the next model.
      if (/\b404\b|NOT_FOUND|no longer available/i.test(msg)) {
        modelIndex++;
        console.warn(`[geminiExtract] ${currentModel} unavailable — trying next model`);
        continue;
      }

      // Quota and auth failures are per-key: move on and try the next one.
      // Anything else (bad JSON, network) would fail the same way on every key.
      if (!/RESOURCE_EXHAUSTED|429|quota|401|403|API key|permission/i.test(msg)) {
        // Log the real cause: the message below is deliberately vague for the
        // admin, which makes this the only place the actual failure is visible.
        console.error('[geminiExtract] extraction failed:', msg);
        throw new Error('Could not read that text. Edit the fields by hand, or try again.');
      }
      console.warn(`[geminiExtract] key #${keyIndex} rejected (${msg}) — trying next`);
      keyIndex = (keyIndex + 1) % keys.length;
    }
  }

  if (overloaded) {
    throw new Error('Gemini is busy right now. Wait a moment and hit Extract again.');
  }

  throw new Error(
    keys.length > 1
      ? 'All Gemini keys are out of quota. Add another key or wait for the daily reset.'
      : 'Gemini key is out of quota. Add more keys to GEMINI_API_KEYS or wait for the daily reset.'
  );
}

// Photos can only ever prove two things: which features exist in the frame, and
// what the surroundings look like. Everything else on the form (price, RERA,
// age, facing) is unknowable from pixels, so the schema does not offer a slot
// for it — the model cannot fabricate a field it cannot return.
const PHOTO_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    amenities: { type: 'ARRAY', items: { type: 'STRING' } },
    setting_body: S,
  },
  required: ['amenities'],
};

// Gemini bills and waits per image. Eight is enough to cover a listing's rooms
// without turning one Extract click into a multi-megabyte upload.
const MAX_PHOTOS = 8;
// A padded amenity list is worse than a short one, so cap what we accept.
const MAX_PHOTO_AMENITIES = 12;

const PHOTO_PROMPT = `You are looking at photographs of a property. Report ONLY what is literally visible in these images and return valid JSON.

Return a JSON object with these fields:
{
  "amenities": ["short", "factual", "phrases", "or", "empty", "array"],
  "setting_body": "1-2 plain sentences about the outdoor view/surroundings, or null"
}

RULES — these matter more than producing a long list:
- Report only what is directly visible in the images. Never infer, assume, or embellish.
- Only list a feature if you can point to the specific image showing it. If you cannot, leave it out.
- Never guess anything not determinable from pixels: age of the building, water source, legal or RERA status, ownership, neighbourhood name, distances, price, square footage, facing direction.
- If the photos show little, return few or zero amenities. An empty array is a correct answer; a padded list is a bug.
- No marketing adjectives ("luxurious", "spacious", "premium", "stunning"), no emoji, no sales language.
- Each amenity is a short factual noun phrase of 2-4 words, e.g. "Modular kitchen", "Balcony", "Western WC", "Tiled flooring", "Built-in wardrobes", "Covered parking".
- Do not repeat the same feature in different wording.
- "setting_body": only describe the outdoors, view, or surroundings if a photo actually shows them (for example a balcony overlooking trees). Otherwise return null. Maximum 2 plain factual sentences, no adjectives.
- Use exactly the two field names above. Do not add fields, nest objects, or rename anything.`;

// Photo-only pass: the admin runs this after uploading images, to fill the
// amenity list and setting paragraph that a WhatsApp message rarely carries.
// Deliberately a parallel loop rather than a shared helper — the text path is
// working and is not worth the risk of a refactor for one caller.
async function extractFromPhotos(images) {
  const files = (Array.isArray(images) ? images : [])
    .filter(f => f && f.buffer && f.buffer.length)
    // Only the first MAX_PHOTOS are sent, to bound payload size and latency.
    .slice(0, MAX_PHOTOS);

  if (files.length === 0) {
    throw new Error('Upload at least one photo — there is nothing here to look at.');
  }

  const keys = getApiKeys();
  if (keys.length === 0) {
    throw new Error('No Gemini API keys set. Add GEMINI_API_KEYS to .env and restart the server.');
  }

  const parts = [
    { text: PHOTO_PROMPT },
    ...files.map(f => ({
      inlineData: {
        mimeType: f.mimetype || 'image/jpeg',
        data: f.buffer.toString('base64'),
      },
    })),
  ];

  let lastError = null;
  let overloaded = false;

  // Same budget as the text path: one pass per key, plus room to ride out a run
  // of 503s across the models.
  const maxAttempts = keys.length + 5;
  let modelIndex = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const currentKey = keys[keyIndex % keys.length];
    const currentModel = MODELS[modelIndex % MODELS.length];
    try {
      const res = await fetch(apiUrl(currentModel), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-goog-api-key': currentKey },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: PHOTO_RESPONSE_SCHEMA,
            // Deterministic: we want description, not creative writing.
            temperature: 0,
          },
        }),
      });

      if (!res.ok) {
        const detail = await res.text();
        throw new Error(`${res.status} ${detail.slice(0, 300)}`);
      }

      const payload = await res.json();
      const raw = (payload.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
      if (!raw) throw new Error('Gemini returned an empty response.');

      const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
      const jsonStr = fenced ? fenced[1] : raw;

      return cleanPhotoExtract(JSON.parse(jsonStr));
    } catch (err) {
      lastError = err;
      const msg = err.message || '';

      if (/\b503\b|UNAVAILABLE|high demand|overloaded/i.test(msg)) {
        overloaded = true;
        modelIndex++;
        const waitMs = 800 * Math.pow(2, Math.min(attempt, 4));
        console.warn(
          `[geminiExtract] ${currentModel} busy — retrying photos on ` +
          `${MODELS[modelIndex % MODELS.length]} in ${waitMs}ms`
        );
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }

      if (/\b404\b|NOT_FOUND|no longer available/i.test(msg)) {
        modelIndex++;
        console.warn(`[geminiExtract] ${currentModel} unavailable — trying next model`);
        continue;
      }

      if (!/RESOURCE_EXHAUSTED|429|quota|401|403|API key|permission/i.test(msg)) {
        console.error('[geminiExtract] photo extraction failed:', msg);
        throw new Error('Could not read those photos. Fill the fields by hand, or try again.');
      }
      console.warn(`[geminiExtract] key #${keyIndex} rejected (${msg}) — trying next`);
      keyIndex = (keyIndex + 1) % keys.length;
    }
  }

  if (overloaded) {
    throw new Error('Gemini is busy right now. Wait a moment and hit Extract again.');
  }

  throw new Error(
    keys.length > 1
      ? 'All Gemini keys are out of quota. Add another key or wait for the daily reset.'
      : 'Gemini key is out of quota. Add more keys to GEMINI_API_KEYS or wait for the daily reset.'
  );
}

// Same contract as cleanExtract: never throw, hand the form whatever survived.
function cleanPhotoExtract(obj) {
  const str = v => (v === null || v === undefined) ? '' : String(v).trim();
  const source = (obj && typeof obj === 'object') ? obj : {};

  const seen = new Set();
  const amenities = [];
  for (const item of Array.isArray(source.amenities) ? source.amenities : []) {
    const value = str(item);
    if (!value) continue;
    // Case-insensitive dedupe: "Balcony" and "balcony" are one amenity.
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    amenities.push(value);
    if (amenities.length >= MAX_PHOTO_AMENITIES) break;
  }

  return { amenities, setting_body: str(source.setting_body) };
}

// The admin reviews and corrects every field before saving, so a partial or
// odd extraction is still useful. Never throw here — normalise what we can and
// leave the rest blank for the form.
function cleanExtract(obj) {
  const str = v => (v === null || v === undefined) ? '' : String(v).trim();
  const out = {
    name: str(obj.name),
    loc: str(obj.loc),
    area: str(obj.area),
    subtype: str(obj.subtype),
    price: str(obj.price),
    price_note: str(obj.price_note),
    beds: str(obj.beds),
    baths: str(obj.baths),
    sqft: str(obj.sqft),
    setting_body: str(obj.setting_body),
  };

  const type = str(obj.type);
  out.type = TYPES.find(t => t.toLowerCase() === type.toLowerCase()) || '';

  const listing = str(obj.listing).toLowerCase();
  out.listing = LISTINGS.includes(listing) ? listing : 'sale';

  const priceVal = Number(String(obj.price_val ?? '').replace(/[^0-9.]/g, ''));
  out.price_val = Number.isFinite(priceVal) && priceVal > 0 ? priceVal : '';

  const amenities = Array.isArray(obj.amenities) ? obj.amenities : [];
  out.amenities = amenities.map(str).filter(Boolean);

  return out;
}

// Rewrite pass: cleans up admin-written prose (setting/amenities notes) without
// inventing facts. Same key/model rotation as the extract paths, just a
// different prompt and no response schema (free-text out, not structured data).
async function rewriteText(text, field) {
  if (!text || text.trim().length < 3) {
    throw new Error('Write a little first — there is nothing here to rewrite.');
  }

  const keys = getApiKeys();
  if (keys.length === 0) {
    throw new Error('No Gemini API keys set. Add GEMINI_API_KEYS to .env and restart the server.');
  }

  const fieldHint = field === 'amenities'
    ? 'This is a property amenities/features list. Keep it as short factual phrases, one per line. Fix grammar, spelling, and phrasing. Do not add amenities that are not already present, and do not remove any.'
    : 'This is a property setting/location description for a real-estate listing. Rewrite it as clear, plain, professional prose — 1-4 sentences.';

  const prompt = `Rewrite the following real-estate listing text for clarity and professionalism.

${fieldHint}

RULES:
- Do NOT invent, add, or guess any fact, feature, number, or place name not already in the text.
- Do NOT use marketing adjectives ("luxurious", "stunning", "premium", "must-see"), emoji, or ALL CAPS.
- Keep the same language the input is in.
- Return ONLY the rewritten text — no preamble, no quotes, no markdown, no explanation.

Text to rewrite:
${text}`;

  let lastError = null;
  let overloaded = false;
  const maxAttempts = keys.length + 5;
  let modelIndex = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const currentKey = keys[keyIndex % keys.length];
    const currentModel = MODELS[modelIndex % MODELS.length];
    try {
      const res = await fetch(apiUrl(currentModel), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-goog-api-key': currentKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.3 },
        }),
      });

      if (!res.ok) {
        const detail = await res.text();
        throw new Error(`${res.status} ${detail.slice(0, 300)}`);
      }

      const payload = await res.json();
      const raw = (payload.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
      if (!raw) throw new Error('Gemini returned an empty response.');
      return raw;
    } catch (err) {
      lastError = err;
      const msg = err.message || '';

      if (/\b503\b|UNAVAILABLE|high demand|overloaded/i.test(msg)) {
        overloaded = true;
        modelIndex++;
        const waitMs = 800 * Math.pow(2, Math.min(attempt, 4));
        console.warn(`[geminiExtract] ${currentModel} busy — retrying rewrite on ${MODELS[modelIndex % MODELS.length]} in ${waitMs}ms`);
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }

      if (/\b404\b|NOT_FOUND|no longer available/i.test(msg)) {
        modelIndex++;
        console.warn(`[geminiExtract] ${currentModel} unavailable — trying next model`);
        continue;
      }

      if (!/RESOURCE_EXHAUSTED|429|quota|401|403|API key|permission/i.test(msg)) {
        console.error('[geminiExtract] rewrite failed:', msg);
        throw new Error('Could not rewrite that text right now. Try again.');
      }
      console.warn(`[geminiExtract] key #${keyIndex} rejected (${msg}) — trying next`);
      keyIndex = (keyIndex + 1) % keys.length;
    }
  }

  if (overloaded) {
    throw new Error('Gemini is busy right now. Wait a moment and try again.');
  }

  throw new Error(
    keys.length > 1
      ? 'All Gemini keys are out of quota. Add another key or wait for the daily reset.'
      : 'Gemini key is out of quota. Add more keys to GEMINI_API_KEYS or wait for the daily reset.'
  );
}

module.exports = { extractPropertyFromText, extractFromPhotos, rewriteText };
