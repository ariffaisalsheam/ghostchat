const http = require('http');
const https = require('https');

const DEFAULT_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes (Render free tier sleeps after 15m)
const REQUEST_TIMEOUT_MS = 10000;

/**
 * Resolve the full health-check endpoint URL from a base service URL.
 */
function buildHealthUrl(baseUrl, healthPath = '/health') {
  const trimmed = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (trimmed.endsWith(healthPath)) return trimmed;
  return `${trimmed}${healthPath.startsWith('/') ? healthPath : '/' + healthPath}`;
}

/**
 * Send a single HTTP(S) GET ping and log errors without throwing.
 */
function pingOnce(targetUrl, logger = console) {
  return new Promise(resolve => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (err) {
      logger.error(`[keep-alive] Invalid URL "${targetUrl}": ${err.message}`);
      return resolve(false);
    }

    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(parsed, { timeout: REQUEST_TIMEOUT_MS }, res => {
      res.resume();
      if (res.statusCode >= 400) {
        logger.warn(`[keep-alive] Ping ${targetUrl} returned HTTP ${res.statusCode}`);
        return resolve(false);
      }
      resolve(true);
    });

    req.on('timeout', () => {
      req.destroy(new Error('request timed out'));
    });
    req.on('error', err => {
      logger.warn(`[keep-alive] Ping ${targetUrl} failed: ${err.message}`);
      resolve(false);
    });
  });
}

/**
 * Start a recurring keep-alive pinger against a Render service URL.
 */
function startKeepAlive({ url, intervalMs = DEFAULT_INTERVAL_MS, path = '/health', unref = false, immediate = false, logger = console } = {}) {
  const targetUrl = buildHealthUrl(url, path);
  if (!targetUrl) return null;

  const safeInterval = Number.isFinite(intervalMs) && intervalMs >= 30000 ? intervalMs : DEFAULT_INTERVAL_MS;
  logger.log(`[keep-alive] Pinging ${targetUrl} every ${Math.round(safeInterval / 1000)}s`);

  if (immediate) pingOnce(targetUrl, logger);
  const timer = setInterval(() => pingOnce(targetUrl, logger), safeInterval);
  if (unref && typeof timer.unref === 'function') timer.unref();
  return timer;
}

if (require.main === module) {
  const url = process.argv[2] || process.env.KEEP_ALIVE_URL || process.env.RENDER_EXTERNAL_URL;
  if (!url) {
    console.error('Usage: node keep-alive.js <RENDER_SERVICE_URL>  (or set KEEP_ALIVE_URL / RENDER_EXTERNAL_URL)');
    process.exit(1);
  }
  const intervalMs = Number(process.env.KEEP_ALIVE_INTERVAL_MS) || DEFAULT_INTERVAL_MS;
  startKeepAlive({ url, intervalMs, unref: false, immediate: true });
}

module.exports = { buildHealthUrl, pingOnce, startKeepAlive };
