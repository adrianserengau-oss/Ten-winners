const enabled = (value) => typeof value === 'string' && value.trim().toLowerCase() === 'true';
const sandboxRequested = (env = process.env) => enabled(env.PI_SANDBOX) || enabled(env.PI_SANDBOX_PURCHASES);

function sandboxDeployment(env = process.env) {
  if (!enabled(env.PI_SANDBOX)) return false;
  if (env.VERCEL_ENV || env.VERCEL || env.VERCEL_TARGET_ENV || env.VERCEL_URL) {
    return ['preview', 'development'].includes(env.VERCEL_ENV) &&
      (!env.VERCEL_TARGET_ENV || env.VERCEL_TARGET_ENV === env.VERCEL_ENV);
  }
  return env.NODE_ENV === 'development';
}

const hostname = (url) => URL.parse(url?.trim() || '')?.hostname.replace(/\.$/, '');

function sandboxStorage(env = process.env) {
  const raw = env.PI_SANDBOX_REDIS_URL?.trim();
  const token = env.PI_SANDBOX_REDIS_TOKEN?.trim();
  if (!raw || !token) return { blocker: 'missing_redis' };
  const url = URL.parse(raw);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search ||
      url.hash || !/^\/+$/u.test(url.pathname)) return { blocker: 'invalid_redis' };
  const sharedHost = [env.KV_REST_API_URL, env.UPSTASH_REDIS_REST_URL].some((value) =>
    hostname(value) === hostname(raw));
  const sharedToken = [env.KV_REST_API_TOKEN, env.UPSTASH_REDIS_REST_TOKEN].some((value) =>
    value?.trim() === token);
  if (sharedHost || sharedToken) return { blocker: 'shared_redis' };
  return { url: url.origin, token };
}

function purchaseBlocker(env = process.env) {
  if (!sandboxDeployment(env)) return 'outside_sandbox';
  const { blocker } = sandboxStorage(env);
  if (blocker) return blocker;
  if (!enabled(env.PI_SANDBOX_PURCHASES)) return 'disabled';
  const key = env.PI_SANDBOX_API_KEY?.trim();
  if (!key) return 'missing_pi_key';
  if (key === env.PI_API_KEY?.trim()) return 'shared_pi_key';
  return null;
}

const purchasesEnabled = (env) => purchaseBlocker(env) === null;

module.exports = { sandboxRequested, sandboxDeployment, sandboxStorage, purchasesEnabled, purchaseBlocker };
