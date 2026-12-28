#!/usr/bin/env node
/**
 * Reusable migration script to replace external Unsplash image URLs in the live DB
 * by downloading each image, uploading it through the agency `/api/upload` endpoint
 * (ImageKit), and updating records via the agency `PUT` APIs.
 *
 * Usage:
 *   node scripts/migrate-unsplash-images.js --dry-run
 *   node scripts/migrate-unsplash-images.js --email admin@example.com --password "..."
 *   ADMIN_TOKEN="..." node scripts/migrate-unsplash-images.js --api-url https://agency.kraftyourtrip.com
 */

const DEFAULT_API_URL = 'https://agency.kraftyourtrip.com';
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/gif': '.gif',
};

function parseArgs(argv) {
  const args = {
    apiUrl: process.env.API_URL || DEFAULT_API_URL,
    token: process.env.ADMIN_TOKEN || '',
    email: process.env.ADMIN_EMAIL || '',
    password: process.env.ADMIN_PASSWORD || '',
    dryRun: false,
    only: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      args.dryRun = true;
    } else if (arg === '--api-url' && argv[i + 1]) {
      args.apiUrl = argv[++i];
    } else if (arg === '--token' && argv[i + 1]) {
      args.token = argv[++i];
    } else if (arg === '--email' && argv[i + 1]) {
      args.email = argv[++i];
    } else if (arg === '--password' && argv[i + 1]) {
      args.password = argv[++i];
    } else if (arg === '--only' && argv[i + 1]) {
      args.only = new Set(
        argv[++i].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
      );
    } else if (arg === '--help' || arg === '-h') {
      console.log(`
Usage: node scripts/migrate-unsplash-images.js [options]

Options:
  --api-url <url>     Live backend URL (default: ${DEFAULT_API_URL})
  --token <jwt>       Admin Bearer JWT (or set ADMIN_TOKEN env var)
  --email <email>     Admin email for /api/auth/login (or set ADMIN_EMAIL)
  --password <pass>   Admin password for /api/auth/login (or set ADMIN_PASSWORD)
  --only <targets>    Comma-separated subset: packages,group-departures,
                      speciality-categories,navigation-carousel,
                      corporate-packages,testimonials,settings
  --dry-run           Scan and report Unsplash URLs without uploading or updating
  -h, --help          Show this help message
`);
      process.exit(0);
    }
  }

  args.apiUrl = args.apiUrl.replace(/\/+$/, '');
  return args;
}

export function isUnsplashUrl(value) {
  if (typeof value !== 'string') return false;
  return /^https?:\/\/([^/]*\.)?unsplash\.com\//i.test(value.trim());
}

async function apiRequest(apiUrl, path, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${apiUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!res.ok) {
    const errMsg = data?.error || data?.message || `HTTP ${res.status}`;
    throw new Error(`${method} ${path} failed (${res.status}): ${errMsg}`);
  }
  return data;
}

async function authenticate(apiUrl, { token, email, password }) {
  if (token) return token;
  if (!email || !password) {
    throw new Error(
      'Authentication required for live writes: pass --token <jwt> (or ADMIN_TOKEN) or --email + --password (or ADMIN_EMAIL + ADMIN_PASSWORD).'
    );
  }
  const data = await apiRequest(apiUrl, '/api/auth/login', {
    method: 'POST',
    body: { email, password, portalMode: 'admin' },
  });
  if (!data?.token) {
    throw new Error('Login succeeded without returning a JWT token.');
  }
  return data.token;
}

function buildFilename(sourceUrl, ext) {
  try {
    const parsed = new URL(sourceUrl);
    const rawSlug = parsed.pathname.split('/').filter(Boolean).pop() || 'unsplash-image';
    const cleanSlug = rawSlug.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40) || 'unsplash-image';
    return `${cleanSlug}${ext}`;
  } catch {
    return `unsplash-image${ext}`;
  }
}

async function downloadAndUpload({ apiUrl, token, sourceUrl, folder, cache, dryRun }) {
  if (cache.has(sourceUrl)) {
    return cache.get(sourceUrl);
  }

  if (dryRun) {
    const placeholder = `[DRY-RUN -> ${folder}]`;
    cache.set(sourceUrl, placeholder);
    return placeholder;
  }

  const downloadRes = await fetch(sourceUrl);
  if (!downloadRes.ok) {
    throw new Error(`Failed to download ${sourceUrl} (HTTP ${downloadRes.status})`);
  }

  const rawContentType = (downloadRes.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
  const mimeType = MIME_TO_EXT[rawContentType] ? rawContentType : 'image/jpeg';
  const ext = MIME_TO_EXT[mimeType];

  const arrayBuffer = await downloadRes.arrayBuffer();
  if (arrayBuffer.byteLength > MAX_UPLOAD_BYTES) {
    throw new Error(`Downloaded image ${sourceUrl} exceeds 5MB upload limit (${arrayBuffer.byteLength} bytes)`);
  }

  const filename = buildFilename(sourceUrl, ext);
  const form = new FormData();
  form.append('image', new Blob([arrayBuffer], { type: mimeType }), filename);

  const uploadRes = await fetch(`${apiUrl}/api/upload?folder=${encodeURIComponent(folder)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });

  const uploadData = await uploadRes.json().catch(() => null);
  if (!uploadRes.ok || !uploadData?.imageUrl) {
    throw new Error(`Upload failed for ${sourceUrl}: ${uploadData?.error || `HTTP ${uploadRes.status}`}`);
  }

  cache.set(sourceUrl, uploadData.imageUrl);
  return uploadData.imageUrl;
}

async function migrateValue(value, ctx) {
  if (isUnsplashUrl(value)) {
    const nextUrl = await downloadAndUpload({ ...ctx, sourceUrl: value.trim() });
    return { value: nextUrl, changed: true };
  }
  if (Array.isArray(value)) {
    let anyChanged = false;
    const nextArr = [];
    for (const item of value) {
      const res = await migrateValue(item, ctx);
      if (res.changed) anyChanged = true;
      nextArr.push(res.value);
    }
    return { value: nextArr, changed: anyChanged };
  }
  if (value && typeof value === 'object') {
    let anyChanged = false;
    const nextObj = { ...value };
    for (const key of Object.keys(nextObj)) {
      const res = await migrateValue(nextObj[key], ctx);
      if (res.changed) {
        anyChanged = true;
        nextObj[key] = res.value;
      }
    }
    return { value: nextObj, changed: anyChanged };
  }
  return { value, changed: false };
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  const shouldRun = (name) => !opts.only || opts.only.has(name);

  console.log(`[migrate-unsplash] Target API: ${opts.apiUrl}${opts.dryRun ? ' (DRY RUN)' : ''}`);

  let token = opts.token;
  if (!opts.dryRun) {
    token = await authenticate(opts.apiUrl, opts);
  } else if (!token && opts.email && opts.password) {
    token = await authenticate(opts.apiUrl, opts);
  }

  const cache = new Map();
  const summary = { scanned: 0, updated: 0, uploaded: 0, errors: [] };

  // 1. Packages
  if (shouldRun('packages')) {
    const packages = await apiRequest(opts.apiUrl, '/api/packages', { token });
    for (const pkg of Array.isArray(packages) ? packages : []) {
      summary.scanned += 1;
      const patch = {};
      if (isUnsplashUrl(pkg.heroImage)) {
        patch.heroImage = await downloadAndUpload({ apiUrl: opts.apiUrl, token, sourceUrl: pkg.heroImage, folder: 'packages', cache, dryRun: opts.dryRun });
      }
      if (isUnsplashUrl(pkg.cardImage)) {
        patch.cardImage = await downloadAndUpload({ apiUrl: opts.apiUrl, token, sourceUrl: pkg.cardImage, folder: 'packages', cache, dryRun: opts.dryRun });
      }
      if (Object.keys(patch).length > 0) {
        console.log(`  [packages] ${pkg.id}: updating ${Object.keys(patch).join(', ')}`);
        if (!opts.dryRun) {
          await apiRequest(opts.apiUrl, `/api/packages/${encodeURIComponent(pkg.id)}`, { method: 'PUT', token, body: patch });
        }
        summary.updated += 1;
      }
    }
  }

  // 2. Group Departures
  if (shouldRun('group-departures')) {
    const departures = await apiRequest(opts.apiUrl, '/api/group-departures', { token });
    for (const dep of Array.isArray(departures) ? departures : []) {
      summary.scanned += 1;
      const next = { ...dep };
      let changed = false;
      for (const field of ['heroImage', 'cardImage', 'imageUrl']) {
        if (isUnsplashUrl(dep[field])) {
          next[field] = await downloadAndUpload({ apiUrl: opts.apiUrl, token, sourceUrl: dep[field], folder: 'departures', cache, dryRun: opts.dryRun });
          changed = true;
        }
      }
      if (changed) {
        console.log(`  [group-departures] ${dep.id}: updating images`);
        if (!opts.dryRun) {
          await apiRequest(opts.apiUrl, `/api/group-departures/${encodeURIComponent(dep.id)}`, { method: 'PUT', token, body: next });
        }
        summary.updated += 1;
      }
    }
  }

  // 3. Speciality Categories
  if (shouldRun('speciality-categories')) {
    const categories = await apiRequest(opts.apiUrl, '/api/speciality-categories', { token });
    for (const cat of Array.isArray(categories) ? categories : []) {
      summary.scanned += 1;
      if (isUnsplashUrl(cat.imageUrl)) {
        const nextUrl = await downloadAndUpload({ apiUrl: opts.apiUrl, token, sourceUrl: cat.imageUrl, folder: 'categories', cache, dryRun: opts.dryRun });
        console.log(`  [speciality-categories] ${cat.id}: updating imageUrl`);
        if (!opts.dryRun) {
          await apiRequest(opts.apiUrl, `/api/speciality-categories/${encodeURIComponent(cat.id)}`, { method: 'PUT', token, body: { imageUrl: nextUrl } });
        }
        summary.updated += 1;
      }
    }
  }

  // 4. Navigation Carousel
  if (shouldRun('navigation-carousel')) {
    const carousel = await apiRequest(opts.apiUrl, '/api/navigation/carousel', { token });
    if (Array.isArray(carousel)) {
      summary.scanned += carousel.length;
      let changed = false;
      const nextCarousel = [];
      for (const item of carousel) {
        if (isUnsplashUrl(item.image)) {
          const nextUrl = await downloadAndUpload({ apiUrl: opts.apiUrl, token, sourceUrl: item.image, folder: 'carousel', cache, dryRun: opts.dryRun });
          nextCarousel.push({ ...item, image: nextUrl });
          changed = true;
        } else {
          nextCarousel.push(item);
        }
      }
      if (changed) {
        console.log('  [navigation-carousel] updating carousel items');
        if (!opts.dryRun) {
          await apiRequest(opts.apiUrl, '/api/navigation/carousel', { method: 'PUT', token, body: nextCarousel });
        }
        summary.updated += 1;
      }
    }
  }

  // 5. Corporate Packages
  if (shouldRun('corporate-packages')) {
    const corpPackages = await apiRequest(opts.apiUrl, '/api/corporate-packages', { token });
    for (const cp of Array.isArray(corpPackages) ? corpPackages : []) {
      summary.scanned += 1;
      if (isUnsplashUrl(cp.imageUrl)) {
        const nextUrl = await downloadAndUpload({ apiUrl: opts.apiUrl, token, sourceUrl: cp.imageUrl, folder: 'corporate', cache, dryRun: opts.dryRun });
        console.log(`  [corporate-packages] ${cp.id}: updating imageUrl`);
        if (!opts.dryRun) {
          await apiRequest(opts.apiUrl, `/api/corporate-packages/${encodeURIComponent(cp.id)}`, {
            method: 'PUT',
            token,
            body: { ...cp, imageUrl: nextUrl },
          });
        }
        summary.updated += 1;
      }
    }
  }

  // 6. Testimonials
  if (shouldRun('testimonials')) {
    const testimonials = await apiRequest(opts.apiUrl, '/api/testimonials', { token });
    for (const t of Array.isArray(testimonials) ? testimonials : []) {
      summary.scanned += 1;
      const next = { ...t };
      let changed = false;
      if (isUnsplashUrl(t.avatar)) {
        next.avatar = await downloadAndUpload({ apiUrl: opts.apiUrl, token, sourceUrl: t.avatar, folder: 'testimonials', cache, dryRun: opts.dryRun });
        changed = true;
      }
      if (Array.isArray(t.images)) {
        const imgRes = await migrateValue(t.images, { apiUrl: opts.apiUrl, token, folder: 'testimonials', cache, dryRun: opts.dryRun });
        if (imgRes.changed) {
          next.images = imgRes.value;
          changed = true;
        }
      }
      if (changed) {
        console.log(`  [testimonials] ${t.id}: updating avatar/images`);
        if (!opts.dryRun) {
          await apiRequest(opts.apiUrl, `/api/testimonials/${encodeURIComponent(t.id)}`, { method: 'PUT', token, body: next });
        }
        summary.updated += 1;
      }
    }
  }

  // 7. Settings (heroSlides, ctaBanner, promoBanners, etc.)
  if (shouldRun('settings')) {
    const settings = await apiRequest(opts.apiUrl, '/api/settings', { token });
    if (settings && typeof settings === 'object') {
      summary.scanned += 1;
      const res = await migrateValue(settings, { apiUrl: opts.apiUrl, token, folder: 'settings', cache, dryRun: opts.dryRun });
      if (res.changed) {
        console.log('  [settings] updating agency_settings image URLs');
        if (!opts.dryRun) {
          await apiRequest(opts.apiUrl, '/api/settings', { method: 'PUT', token, body: res.value });
        }
        summary.updated += 1;
      }
    }
  }

  summary.uploaded = cache.size;
  console.log(`\n[migrate-unsplash] Done. Scanned: ${summary.scanned}, Unique Unsplash URLs: ${summary.uploaded}, Records updated: ${summary.updated}`);
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  run().catch((err) => {
    console.error('[migrate-unsplash] Error:', err.message);
    process.exit(1);
  });
}
