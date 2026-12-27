// Pure app-level Ambient Privacy Guard: skips proactive screen frames and pauses explicit screenshots when a
// sensitive window (password manager, banking portal, auth/wallet prompt, or user-added app/site) is in front.
export const DEFAULT_PRIVACY_RULES = [
  '1password',
  'bitwarden',
  'keepass',
  'keepassxc',
  'dashlane',
  'lastpass',
  'proton pass',
  'keychain access',
  'credential manager',
  'nordpass',
  'enpass',
  'roboform',
  'metamask',
  'phantom',
  'coinbase.com',
  'binance.com',
  'paypal.com',
  'chase.com',
  'bankofamerica.com',
  'wellsfargo.com',
  'citibank.com',
  'hsbc.com',
  'stripe.com/dashboard',
  'online banking',
  'sign in - google accounts',
  'password vault',
];

const cleanEntry = (raw) => String(raw ?? '')
  .trim()
  .toLowerCase()
  .replace(/^https?:\/\//, '')
  .replace(/^www\./, '')
  .slice(0, 80);

const hostAndPath = (url) => {
  try {
    const u = new URL(/^[a-z]+:/i.test(url) ? url : `https://${url}`);
    return { host: u.hostname.replace(/^www\./, '').toLowerCase(), full: `${u.hostname.replace(/^www\./, '').toLowerCase()}${u.pathname.toLowerCase()}` };
  } catch { return { host: '', full: '' }; }
};

export function checkSensitiveWindow(front, rules = DEFAULT_PRIVACY_RULES) {
  if (!front || typeof front !== 'object') return { blocked: false, match: null, reason: '' };
  const app = String(front.app ?? '').toLowerCase();
  const title = String(front.title ?? '').toLowerCase();
  const { host, full } = front.url ? hostAndPath(front.url) : { host: '', full: '' };
  if (/^jarvis$/i.test(app)) return { blocked: false, match: null, reason: '' };

  for (const raw of rules) {
    const rule = cleanEntry(raw);
    if (!rule) continue;
    if (rule.includes('/')) {
      if (full && full.startsWith(rule)) return { blocked: true, match: rule, reason: `Privacy guard blocked capture of "${rule}".` };
      continue;
    }
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(rule)) {
      if (host && (host === rule || host.endsWith(`.${rule}`))) {
        return { blocked: true, match: rule, reason: `Privacy guard blocked capture of "${rule}".` };
      }
      if (!host && title.includes(rule)) {
        return { blocked: true, match: rule, reason: `Privacy guard blocked capture of "${rule}".` };
      }
      continue;
    }
    if (app.includes(rule) || title.includes(rule)) {
      return { blocked: true, match: rule, reason: `Privacy guard blocked capture of "${rule}".` };
    }
  }
  return { blocked: false, match: null, reason: '' };
}

export function createPrivacyGuard({
  getEnabled = () => true,
  setEnabled = () => {},
  getExtra = () => [],
  setExtra = () => {},
} = {}) {
  const custom = () => {
    const seen = new Set();
    const out = [];
    for (const r of Array.isArray(getExtra()) ? getExtra() : []) {
      const c = cleanEntry(r);
      if (c && !seen.has(c)) { seen.add(c); out.push(c); }
    }
    return out;
  };
  const rules = () => [...DEFAULT_PRIVACY_RULES, ...custom()];

  return {
    isEnabled: () => !!getEnabled(),
    isSensitive(front) {
      if (!getEnabled()) return { blocked: false, match: null, reason: '' };
      return checkSensitiveWindow(front, rules());
    },
    status() {
      return { enabled: !!getEnabled(), defaults: DEFAULT_PRIVACY_RULES.length, custom: custom() };
    },
    add(entry) {
      const c = cleanEntry(entry);
      if (!c || c.length < 2) throw new Error('Give an app name, site domain, or window title (at least 2 characters).');
      const cur = custom();
      if (!cur.includes(c) && !DEFAULT_PRIVACY_RULES.includes(c)) {
        cur.push(c);
        setExtra(cur.slice(0, 60));
      }
      return { enabled: !!getEnabled(), custom: custom(), added: c };
    },
    remove(entry) {
      const c = cleanEntry(entry);
      const cur = custom();
      const next = cur.filter((x) => x !== c);
      if (next.length === cur.length) return { enabled: !!getEnabled(), custom: cur, removed: null };
      setExtra(next);
      return { enabled: !!getEnabled(), custom: next, removed: c };
    },
    toggle(on) {
      setEnabled(!!on);
      return { enabled: !!getEnabled(), custom: custom() };
    },
  };
}
