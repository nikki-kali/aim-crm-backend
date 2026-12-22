// The two case-tracking pages (user, 2026-12-22): Kings Highway must never be
// sent to the Aim website to track cases, so KH cases (Evident codes KH...)
// are tracked on KH's own page and Aim cases on aimdentallab.com. Emails link
// to the page of the case's brand, and each page only shows its own brand's
// cases (routes/trackCase.js tells the pages apart by the request's Origin).
const SITES = {
  AIM: {
    url: process.env.TRACK_PAGE_URL || 'https://aimdentallab.com/track-case',
    name: 'AIM Dental Laboratory',
    header: '#207290',
    button: '#06babe',
  },
  KH: {
    // For now the KH pickup app's address (user, 2026-12-22); change with
    // KH_TRACK_PAGE_URL on Render if KH gets its own domain for it.
    url: process.env.KH_TRACK_PAGE_URL || 'https://kh-pickup-scheduler.vercel.app/track-case',
    name: 'Kings Highway Dental Laboratory',
    header: '#404350',
    button: '#31799b',
  },
}

const isKhCode = (code) => /^KH/i.test(String(code || '').trim())
const siteForCode = (code) => (isKhCode(code) ? 'KH' : 'AIM')
const siteForBrand = (brand) => (brand === 'Kings Highway' ? 'KH' : 'AIM')

// The page's address as shown in an email's text ("aimdentallab.com/track-case").
const urlLabel = (site) => SITES[site].url.replace(/^https?:\/\//, '').replace(/\/$/, '')

// Origins of the KH pages: the KH pickup app (and its Vercel previews) and
// khdentallab.com, plus any listed in KH_SITE_ORIGINS (comma-separated).
const KH_ORIGIN = /^https:\/\/(kh-pickup-scheduler(-[a-z0-9-]+)?\.vercel\.app|(www\.)?khdentallab\.com)$/i
function isKhOrigin(origin, env = process.env) {
  const o = String(origin || '').trim().replace(/\/$/, '')
  if (!o) return false
  if (KH_ORIGIN.test(o)) return true
  return String(env.KH_SITE_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean).includes(o)
}

// Which page a browser request came from: KH when its Origin (or, failing
// that, its Referer) is a KH page, otherwise Aim.
function siteOfRequest(req, env = process.env) {
  const get = (h) => (typeof req.get === 'function' ? req.get(h) : req.headers && req.headers[h.toLowerCase()]) || ''
  let origin = get('origin')
  if (!origin) {
    try { origin = new URL(get('referer')).origin } catch { origin = '' }
  }
  return isKhOrigin(origin, env) ? 'KH' : 'AIM'
}

// KH tracking emails (and KH pickups starting tracking) wait until the KH
// page is live: set KH_TRACKING_ENABLED=true on Render once
// KH_TRACK_PAGE_URL opens. Until then KH works as before 2026-12-22's
// pause: no KH tracking emails, nothing deleted.
const khTrackingOn = (env = process.env) => env.KH_TRACKING_ENABLED === 'true'

module.exports = { khTrackingOn, SITES, isKhCode, siteForCode, siteForBrand, urlLabel, isKhOrigin, siteOfRequest }
