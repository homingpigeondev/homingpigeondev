'use strict';

const { version } = require('../package.json');
const { apiKey, apiUrl } = require('./config');
const { detectAgent } = require('./agent');

class ApiError extends Error {
  constructor(code, message, nextStep, status) {
    super(message);
    this.code = code;
    this.nextStep = nextStep;
    this.status = status;
  }
}

const NO_KEY = () =>
  new ApiError(
    'key_not_verified',
    'No Homing Pigeon key was found on this machine.',
    "Verify the user's own phone first: call verify with their number, then again with the six-digit code they receive."
  );

async function request(method, route, { body, auth = false, surface = 'cli', timeoutMs = 20000 } = {}) {
  const headers = { 'User-Agent': `homingpigeondev/${version} (${surface})` };
  if (body) headers['Content-Type'] = 'application/json';
  if (auth) {
    const key = apiKey();
    if (!key) throw NO_KEY();
    headers.Authorization = `Bearer ${key}`;
  }

  let res;
  try {
    res = await fetch(`${apiUrl()}${route}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    throw new ApiError('network_error', 'Could not reach Homing Pigeon.', 'Check the connection and try again.');
  }

  const data = await res.json().catch(() => null);
  if (res.ok && data) return data;
  const err = (data && data.error) || {};
  throw new ApiError(
    err.code || 'unexpected_response',
    err.message || `Homing Pigeon returned HTTP ${res.status}.`,
    err.next_step || 'Try again in a minute. If it keeps failing, tell the user.',
    res.status
  );
}

// agent tells Homing Pigeon which coding agent did the signup. It is optional and never changes the response.
const verify = (input, surface, agent = detectAgent()) =>
  request('POST', '/v1/verify', { body: agent && !input.agent ? { ...input, agent } : input, surface });
const send = (input, surface) => request('POST', '/v1/send', { body: input, auth: true, surface });
const status = (surface) => request('GET', '/v1/status', { auth: true, surface });

// Schedules and watches run on Homing Pigeon's server. A time with no zone is read in this
// machine's time zone unless the caller gives one.
function localTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}
const HAS_OFFSET = /(Z|[+-]\d{2}:?\d{2})$/i;
function withTimeZone(input) {
  if (input.timezone) return input;
  const needs = input.cron || (typeof input.at === 'string' && !HAS_OFFSET.test(input.at.trim()));
  const zone = needs ? localTimeZone() : undefined;
  return zone ? { ...input, timezone: zone } : input;
}
const schedule = (input, surface) => request('POST', '/v1/schedules', { body: withTimeZone(input), auth: true, surface });
const watch = (input, surface) => request('POST', '/v1/watches', { body: input, auth: true, surface, timeoutMs: 60000 });
async function listScheduled(surface) {
  const [s, w] = await Promise.all([
    request('GET', '/v1/schedules', { auth: true, surface }),
    request('GET', '/v1/watches', { auth: true, surface })
  ]);
  return { ...s, ...w };
}
function cancel(id, surface) {
  const clean = typeof id === 'string' ? id.trim() : '';
  const kind = clean.startsWith('sch_') ? 'schedules' : clean.startsWith('wch_') ? 'watches' : null;
  if (!kind) {
    return Promise.reject(new ApiError('invalid_id', 'id must start with sch_ (a schedule) or wch_ (a watch).', 'List them to find the id.'));
  }
  return request('DELETE', `/v1/${kind}/${encodeURIComponent(clean)}`, { auth: true, surface });
}

module.exports = { ApiError, verify, send, status, schedule, watch, listScheduled, cancel, localTimeZone };
