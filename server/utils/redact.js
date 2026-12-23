// Keeps one-time secrets out of request logs. A helper join link carries its
// raw token in the path (/join/<token> and /api/auth/join/<token>), and
// anyone who reads a log line could otherwise use an unspent link.
function redactSecrets(url) {
  if (typeof url !== 'string') return url;
  return url
    .replace(/\/join\/[^/?#]+/g, '/join/[redacted]')
    // Signed gallery file links work for 10 minutes for anyone holding them.
    .replace(/(\/api\/gallery\/file\/[^?#]*\?(?:[^#]*&)?s=)[^&#]+/g, '$1[redacted]')
    .replace(/(\/api\/gallery\/owner-file\/\d+\/\d+\/)[^/?#]+/g, '$1[redacted]');
}

// Headers that sign someone or a device in. Use this before logging headers.
const SECRET_HEADERS = ['authorization', 'x-shop-device'];

function redactHeaders(headers) {
  const out = { ...headers };
  for (const name of SECRET_HEADERS) if (out[name] !== undefined) out[name] = '[redacted]';
  return out;
}

module.exports = { redactSecrets, redactHeaders };
