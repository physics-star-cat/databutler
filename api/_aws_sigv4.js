/**
 * AWS Signature Version 4 for one JSON POST, with no SDK (the repo has no dependencies).
 * Used by api/_telemetry.js to write CloudWatch Logs and by scripts/adoption-report.js to read them.
 */
const crypto = require('node:crypto');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hmac = (key, s) => crypto.createHmac('sha256', key).update(s).digest();

/** The derived signing key (exported for the published AWS test vector in tests/telemetry.test.js). */
function signingKey(secretKey, date, region, service) {
  return hmac(hmac(hmac(hmac('AWS4' + secretKey, date), region), service), 'aws4_request');
}

/** Headers (including Authorization) for a signed POST of `body` to https://{host}/. */
function signedHeaders({ host, region, service, headers = {}, body, accessKey, secretKey, sessionToken, now = new Date() }) {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const h = { host, 'x-amz-date': amzDate };
  for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = String(v).trim();
  if (sessionToken) h['x-amz-security-token'] = sessionToken;
  const names = Object.keys(h).sort();
  const canonical = ['POST', '/', '', names.map((n) => `${n}:${h[n]}\n`).join(''), names.join(';'), sha256(body)].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const signature = crypto.createHmac('sha256', signingKey(secretKey, date, region, service)).update(toSign).digest('hex');
  const out = { ...h, authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
  delete out.host; // fetch sets Host from the URL; it is still part of the signature
  return out;
}

/** One CloudWatch Logs API call (JSON 1.1). Resolves to the parsed body; throws on a non-2xx answer. */
async function logsCall(action, payload, { region, accessKey, secretKey, sessionToken, signal }) {
  const host = `logs.${region}.amazonaws.com`;
  const body = JSON.stringify(payload);
  const headers = signedHeaders({
    host, region, service: 'logs', body, accessKey, secretKey, sessionToken,
    headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': `Logs_20140328.${action}` },
  });
  const res = await fetch(`https://${host}/`, { method: 'POST', headers, body, signal });
  const text = await res.text();
  if (!res.ok) throw new Error(`CloudWatch Logs ${action}: HTTP ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}

module.exports = { signedHeaders, signingKey, logsCall };
