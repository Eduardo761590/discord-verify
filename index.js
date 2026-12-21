require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const {
  Client,
  GatewayIntentBits,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} = require('discord.js');
const config = require('./config');
const { saveVerifiedUser, getVerifiedUser, findUsersByIp, countVerified, DATA_DIR } = require('./storage');

function getMissingConfig() {
  const missing = [];
  if (!config.clientId) missing.push('CLIENT_ID');
  if (!config.token) missing.push('DISCORD_TOKEN');
  if (!config.guildId) missing.push('GUILD_ID');
  if (!config.baseUrl) missing.push('BASE_URL');
  return missing;
}

function ensureConfig(res) {
  const missing = getMissingConfig();
  if (missing.length === 0) return true;
  const msg = 'Configura??o incompleta no servidor (.env): ' + missing.join(', ');
  console.error('[config]', msg);
  try {
    if (res && !res.headersSent) {
      return res.status(500).type('html').send(
        `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<title>Configura??o incompleta</title>` +
        `<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#313338;color:#dbdee1;font-family:gg sans,Noto Sans,Helvetica Neue,Arial,sans-serif}` +
        `.c{max-width:640px;background:#2b2d31;border:1px solid #3f4147;border-radius:8px;padding:28px}` +
        `h1{margin:0 0 10px;font-size:22px;color:#f2f3f5}.b{color:#f23f43;font-weight:700}code{background:#1e1f22;padding:2px 6px;border-radius:4px}` +
        `p{line-height:1.5;margin:10px 0}a{color:#00a8fc}</style></head>` +
        `<body><div class="c"><h1>Configura??o incompleta</h1>` +
        `<p class="b">O servidor est? rodando, mas o .env n?o est? completo.</p>` +
        `<p>Faltando: ${missing.map(m=>'<code>'+m+'</code>').join(' ')}</p>` +
        `<p>Edite o arquivo <code>.env</code> na pasta do projeto, preencha os campos e reinicie o bot.</p>` +
        `<p><a href="/healthz">/healthz</a></p></div></body></html>`
      ), false;
    }
  } catch (_) {}
  return false;
}

const app = express();
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(
  session({
    name: 'verify.sid',
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.baseUrl.startsWith('https://'),
      maxAge: 1000 * 60 * 15,
    },
  })
);
app.use(express.static(path.join(__dirname, 'public')));

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function makeState() {
  return base64url(crypto.randomBytes(16));
}

function makePkce() {
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function getOAuthUrl(state, codeChallenge) {
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: config.oauthScopes.join(' '),
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    prompt: 'consent',
  });
  return `https://discord.com/oauth2/authorize?${params.toString()}`;
}

async function exchangeCode(code, codeVerifier) {
  const body = new URLSearchParams({
    client_id: config.clientId,
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.redirectUri,
    code_verifier: codeVerifier,
  });
  // CLIENT_SECRET opcional: PKCE funciona sem secret para public clients.
  if (config.clientSecret) {
    body.set('client_secret', config.clientSecret);
  }

  const res = await fetch('https://discord.com/api/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(`Token exchange falhou: ${res.status} ${JSON.stringify(data)}`);
  }
  return data;
}

async function getDiscordUser(accessToken) {
  const res = await fetch('https://discord.com/api/users/@me', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`Falha ao obter usuário: ${res.status} ${JSON.stringify(data)}`);
  }
  return data;
}

async function addUserToGuild(userId, accessToken) {
  const res = await fetch(`https://discord.com/api/guilds/${config.guildId}/members/${userId}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bot ${config.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ access_token: accessToken }),
  });

  if (res.status === 201 || res.status === 204) return { status: res.status };
  const text = await res.text();
  throw new Error(`Falha ao adicionar usuário ao servidor: ${res.status} ${text}`);
}

async function resolveVerifiedRole(guild) {
  if (config.verifiedRoleId) {
    const role = guild.roles.cache.get(config.verifiedRoleId) || await guild.roles.fetch(config.verifiedRoleId).catch(() => null);
    if (role) return role;
  }
  const roles = await guild.roles.fetch();
  const role = roles.find((r) => r.name.toLowerCase() === config.verifiedRoleName.toLowerCase());
  if (!role) {
    throw new Error(`Cargo "${config.verifiedRoleName}" não encontrado. Configure VERIFIED_ROLE_ID no .env.`);
  }
  return role;
}

async function resolveUnverifiedRole(guild) {
  if (config.unverifiedRoleId) {
    const role = guild.roles.cache.get(config.unverifiedRoleId) || await guild.roles.fetch(config.unverifiedRoleId).catch(() => null);
    if (role) return role;
  }
  const roles = await guild.roles.fetch();
  const want = (config.unverifiedRoleName || 'Nao verificado').toLowerCase();
  return roles.find((r) => r.name.toLowerCase() === want) || null;
}

async function assignVerifiedRole(userId) {
  const guild = client.guilds.cache.get(config.guildId) || await client.guilds.fetch(config.guildId).catch(() => null);
  if (!guild) throw new Error('Bot n?o est? no servidor (GUILD_ID incorreto ou bot n?o convidado).');

  const role = await resolveVerifiedRole(guild);
  let member = guild.members.cache.get(userId);
  if (!member) member = await guild.members.fetch(userId).catch(() => null);
  if (!member) throw new Error('Usu?rio n?o est? no servidor. Entre no Discord antes de verificar.');

  const unverifiedRole = await resolveUnverifiedRole(guild).catch(() => null);
  if (unverifiedRole && member.roles.cache.has(unverifiedRole.id)) {
    await member.roles.remove(unverifiedRole, 'Verifica??o conclu?da (remove n?o verificado)').catch((e) => {
      console.warn('[role] falha ao remover n?o verificado:', e.message);
    });
  }
  if (!member.roles.cache.has(role.id)) {
    await member.roles.add(role, 'Verifica??o conclu?da via OAuth2');
  }
  return { guild, role, member, unverifiedRole };
}


function cleanIp(raw) {
  if (raw === undefined || raw === null) return '';
  let v = String(raw).trim();
  if (!v) return '';
  // forwarded: for=...;proto=...
  if (v.toLowerCase().startsWith('for=')) v = v.slice(4).trim();
  v = v.replace(/^"|"$/g, '');
  // [::1]:1234
  const mBracket = v.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (mBracket) v = mBracket[1];
  // ipv4:port
  const mIpv4Port = v.match(/^(\d{1,3}(?:\.\d{1,3}){3}):(\d+)$/);
  if (mIpv4Port) v = mIpv4Port[1];
  // strip zone id fe80::1%eth0
  v = v.replace(/%.*$/, '');
  // ::ffff:127.0.0.1
  const mMapped = v.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (mMapped) v = mMapped[1];
  return v.trim();
}

function getClientIp(req) {
  const h = (name) => {
    const v = req.headers[name];
    if (v == null) return '';
    return String(Array.isArray(v) ? v[0] : v).trim();
  };

  const candidates = [];
  const headerOrder = [
    'cf-connecting-ip',
    'true-client-ip',
    'x-real-ip',
    'x-client-ip',
    'x-cluster-client-ip',
    'fastly-client-ip',
    'fly-client-ip',
    'x-forwarded-for',
    'forwarded',
    'x-appengine-user-ip',
  ];

  for (const name of headerOrder) {
    const raw = h(name);
    if (!raw) continue;
    if (name.toLowerCase() === 'forwarded') {
      const parts = raw.split(',');
      for (const part of parts) {
        const m = part.match(/for="?([^;"\]]+)"?/i);
        if (m && m[1]) candidates.push(m[1]);
      }
      continue;
    }
    raw.split(',').forEach((part) => candidates.push(part));
  }

  if (req.ip) candidates.push(req.ip);
  if (Array.isArray(req.ips)) candidates.push(...req.ips);
  if (req.socket?.remoteAddress) candidates.push(req.socket.remoteAddress);
  if (req.connection?.remoteAddress) candidates.push(req.connection.remoteAddress);

  const cleaned = candidates.map(cleanIp).filter(Boolean);

  // 1) primeiro IP p?blico v?lido (real do cliente)
  const publicIp = cleaned.find((ip) => !isPrivateIp(ip));
  if (publicIp) return publicIp;

  // 2) sem p?blico: devolve o primeiro para diagn?stico
  const any = cleaned.find(Boolean);
  return any || LOCAL_FALLBACK_IP;
}

function countryCodeToEmoji(code) {
  const cc = String(code || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) return '';
  const A = 0x1F1E6;
  return String.fromCodePoint(A + (cc.charCodeAt(0) - 65), A + (cc.charCodeAt(1) - 65));
}

function isPrivateIp(ip) {
  const v = cleanIp(ip);
  if (!v) return true;
  if (v === '::1' || v === '0.0.0.0' || v === '::' || v === 'localhost') return true;

  const m = v.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const c = Number(m[3]);
    const d = Number(m[4]);
    if ([a, b, c, d].some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 0) return true;
    return false;
  }

  const lower = v.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (lower.startsWith('fe80:')) return true;
  if (lower.startsWith('::ffff:127.')) return true;
  return false;
}

function isLocalIp(ip) {
  return isPrivateIp(ip);
}

function maskEmail(email) {
  if (!email) return 'N?o informado';
  const [user, domain] = String(email).split('@');
  if (!domain) return 'N?o informado';
  const u = String(user || '');
  const maskedUser = u.length <= 2 ? (u[0] || '*') + '*' : u[0] + '*'.repeat(Math.min(u.length - 2, 5)) + u.slice(-1);
  const dParts = String(domain).split('.');
  const dName = dParts[0] || '';
  const dRest = dParts.slice(1).join('.');
  const maskedDomain = (dName.length <= 1 ? (dName[0] || '*') + '*' : dName[0] + '*'.repeat(Math.min(dName.length - 1, 4))) + (dRest ? '.' + dRest : '');
  return `${maskedUser}@${maskedDomain}`;
}

function formatDateTimeBR(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return 'Desconhecido';
  try {
    return d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch (_) {
    return d.toISOString();
  }
}


function snowflakeToDate(id) {
  try {
    const n = BigInt(String(id));
    const ms = Number((n >> 22n) + 1420070400000n);
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;
    return d;
  } catch (_) {
    return null;
  }
}

function formatDateBR(date) {
  return formatDateLongBR(date);
}
function formatDateLongBR(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return 'Desconhecido';
  try {
    return d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: 'long', year: 'numeric' });
  } catch (_) {
    return d.toISOString().slice(0, 10);
  }
}

function formatRelativeAge(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return 'tempo desconhecido';
  const diffMs = Date.now() - d.getTime();
  const sec = Math.max(0, Math.floor(diffMs / 1000));
  const min = Math.floor(sec / 60);
  const hr = Math.floor(min / 60);
  const day = Math.floor(hr / 24);
  const month = Math.floor(day / 30);
  const year = Math.floor(day / 365);
  if (year >= 1) return `h? ${year} ${year === 1 ? 'ano' : 'anos'}`;
  if (month >= 1) return `h? ${month} ${month === 1 ? 'm?s' : 'meses'}`;
  if (day >= 1) return `h? ${day} ${day === 1 ? 'dia' : 'dias'}`;
  if (hr >= 1) return `h? ${hr} ${hr === 1 ? 'hora' : 'horas'}`;
  if (min >= 1) return `h? ${min} ${min === 1 ? 'minuto' : 'minutos'}`;
  return 'agora';
}

function discordTimestamp(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  return Math.floor(d.getTime() / 1000);
}

async function fetchJson(url, timeoutMs = 4500) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'Accept': 'application/json', 'User-Agent': 'DiscordVerifyBot/1.0' },
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    return { ok: res.ok, status: res.status, data, text };
  } catch (err) {
    return { ok: false, status: 0, data: null, error: err?.message || String(err) };
  } finally {
    clearTimeout(t);
  }
}

function normalizeIpInfo(raw) {
  if (!raw || typeof raw !== 'object') return null;
  // suporta formato ipwho.is e ipapi.co
  const success = raw.success === true || (raw.error !== true && (raw.ip || raw.query));
  const ip = raw.ip || raw.query || '';
  if (!success && !ip) return null;

  const city = raw.city || '';
  const region = raw.region || raw.regionName || raw.region_code || '';
  const country = raw.country || raw.country_name || '';
  const countryCode = raw.country_code || raw.countryCode || '';
  const flag = raw.flag?.emoji || '';

  const conn = raw.connection || {};
  const security = raw.security || {};

  const isp = conn.isp || raw.org || raw.isp || raw.asn?.org || raw.organization || '';
  const org = conn.org || raw.org || raw.organization || '';
  const asn = conn.asn ? `AS${conn.asn}` : (raw.asn ? (String(raw.asn).startsWith('AS') ? raw.asn : `AS${raw.asn}`) : (raw.as || ''));
  const timezone = raw.timezone?.id || raw.timezone || '';

  const proxy = raw.proxy === true || security.proxy === true;
  const vpn = security.vpn === true;
  const tor = security.tor === true;
  const hosting = security.hosting === true || raw.hosting === true;
  const mobile = raw.mobile === true;
  const datacenter = hosting || /hosting|datacenter|cloud|colo/i.test(String(isp + ' ' + org));

  let type = 'Residencial';
  if (tor) type = 'Tor/Relay';
  else if (vpn) type = 'VPN';
  else if (proxy) type = 'Proxy';
  else if (datacenter) type = 'Datacenter/Hosting';
  else if (mobile) type = 'M?vel';

  let vpnProxy = 'N?o detectado';
  if (vpn && proxy) vpnProxy = 'Sim (VPN/Proxy)';
  else if (vpn) vpnProxy = 'Sim (VPN)';
  else if (proxy) vpnProxy = 'Sim (Proxy)';
  else if (tor) vpnProxy = 'Sim (Tor)';
  else if (datacenter) vpnProxy = 'Poss?vel (Hosting/Datacenter)';
  else vpnProxy = 'N?o detectado';

  const parts = [city, region, country].filter(Boolean);
  const location = parts.length ? parts.join(', ') + (flag ? ` ${flag}` : '') : (country || 'Indispon?vel');

  return {
    ok: true,
    ip: String(ip || '').trim(),
    city, region, country, countryCode,
    location,
    isp: isp || 'Indispon?vel',
    org: org || '',
    asn: asn || '',
    timezone: timezone || '',
    proxy, vpn, tor, hosting, mobile, datacenter,
    type,
    vpnProxy,
    rawSource: raw,
  };
}

async function lookupIpInfo(ip) {
  if (!ip || ip === 'Desconhecido') return null;
  if (isPrivateIp(ip)) {
    return {
      ip,
      location: 'Rede local/privada',
      isp: 'N/A',
      detectedType: 'Local/Privado',
      vpnProxy: 'N?o (rede local)',
    };
  }

  const norm = (v) => {
    if (v === null || v === undefined) return '';
    if (typeof v === 'string') return v.trim();
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    return '';
  };
  const isUnknown = (v) => {
    const t = norm(v).toLowerCase();
    return !t || t === 'desconhecido' || t === 'unknown' || t === 'n/a' || t === 'null' || t === 'undefined';
  };

  try {
    const ctrl1 = new AbortController();
    const t1 = setTimeout(() => ctrl1.abort(), 7000);
    const r1 = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}?lang=pt-BR`, {
      signal: ctrl1.signal,
      headers: { 'accept': 'application/json', 'user-agent': 'discord-verify/1.0' },
    });
    clearTimeout(t1);
    if (r1.ok) {
      const d = await r1.json();
      if (d && d.success !== false) {
        const city = norm(d.city);
        const region = norm(d.region) || norm(d.region_code);
        const country = norm(d.country);
        const countryCode = norm(d.country_code);
        const flagEmoji = d.flag && norm(d.flag.emoji);
        const flag = flagEmoji || (countryCode ? countryCodeToEmoji(countryCode) : '');
        const parts = [city, region, country].filter((x) => !isUnknown(x));
        let location = parts.join(', ');
        if (location && flag) location = `${location} ${flag}`.trim();
        if (!location && !isUnknown(countryCode)) location = countryCode;

        const conn = d.connection || {};
        const sec = d.security || {};
        const isp = norm(conn.isp) || norm(conn.org) || norm(conn.domain) || '';
        const org = norm(conn.org) || '';
        const asn = norm(conn.asn);

        const vpn = sec.vpn === true;
        const proxy = sec.proxy === true;
        const tor = sec.tor === true;
        const relay = sec.relay === true;
        const hosting = sec.hosting === true;
        const mobile = d?.connection?.type === 'cellular' || /mobile|cell|lte|4g|5g/i.test(norm(conn.isp) + ' ' + norm(conn.org));

        let type = 'Residencial';
        if (tor) type = 'Tor';
        else if (relay) type = 'Relay (Apple/Cloudflare)';
        else if (vpn) type = 'VPN';
        else if (proxy) type = 'Proxy';
        else if (hosting) type = 'Datacenter/Hosting';
        else if (mobile) type = 'M?vel';

        const reasons = [];
        if (vpn) reasons.push('VPN');
        if (proxy) reasons.push('Proxy');
        if (tor) reasons.push('Tor');
        if (relay) reasons.push('Relay');
        if (hosting) reasons.push('Hosting');
        const vpnProxy = (vpn || proxy || tor || relay)
          ? `Sim (${reasons.join(', ') || 'detectado'})`
          : (hosting ? 'N?o (IP de hosting/datacenter)' : 'N?o');

        return {
          ip: norm(d.ip) || ip,
          location: location || 'Desconhecida',
          isp: isp || 'Desconhecido',
          org: org || isp || '',
          asn,
          type,
          vpn,
          proxy,
          tor,
          relay,
          hosting,
          mobile,
          detectedType: type,
          vpnProxy,
          raw: { provider: 'ipwho.is', countryCode },
        };
      }
    }
  } catch (_) {}

  try {
    const ctrl2 = new AbortController();
    const t2 = setTimeout(() => ctrl2.abort(), 7000);
    const r2 = await fetch(`https://ipapi.co/${encodeURIComponent(ip)}/json/`, {
      signal: ctrl2.signal,
      headers: { 'accept': 'application/json', 'user-agent': 'discord-verify/1.0' },
    });
    clearTimeout(t2);
    if (r2.ok) {
      const d = await r2.json();
      if (d && !d.error) {
        const city = norm(d.city);
        const region = norm(d.region) || norm(d.region_code);
        const country = norm(d.country_name);
        const countryCode = norm(d.country_code);
        const flag = countryCode ? countryCodeToEmoji(countryCode) : '';
        const parts = [city, region, country].filter((x) => !isUnknown(x));
        let location = parts.join(', ');
        if (location && flag) location = `${location} ${flag}`.trim();
        if (!location && !isUnknown(countryCode)) location = countryCode;
        const org = norm(d.org) || norm(d.organic_org) || '';
        const isp = org || norm(d.asn) || '';
        const asn = norm(d.asn).replace(/^AS/i, '');
        const hosting = /hosting|datacenter|cloud|ovh|hetzner|digitalocean|amazon|google|microsoft|azure|oracle|linode|vultr|contabo/i.test(org);
        const type = hosting ? 'Datacenter/Hosting' : 'Residencial';
        return {
          ip: norm(d.ip) || ip,
          location: location || 'Desconhecida',
          isp: isp || 'Desconhecido',
          org,
          asn,
          type,
          vpn: false,
          proxy: false,
          tor: false,
          relay: false,
          hosting,
          mobile: false,
          detectedType: type,
          vpnProxy: hosting ? 'N?o (IP de hosting/datacenter)' : 'N?o identificado (API limitada)',
          raw: { provider: 'ipapi.co', countryCode },
        };
      }
    }
  } catch (_) {}

  // Fallback: IP p?blico conhecido, mas sem geo (falha de consulta)
  return {
    ip,
    location: 'Desconhecida (falha na consulta de geo)',
    isp: 'Desconhecido',
    detectedType: 'Desconhecido',
    vpnProxy: 'Desconhecido',
  };
}


async function postWebhook(url, payload) {
  if (!url) return { ok: false, skipped: true, reason: 'missing_url' };
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(String(url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      throw new Error(`Webhook HTTP ${res.status}${text ? ` - ${text.slice(0, 300)}` : ''}`);
    }
    return { ok: true, status: res.status };
  } finally {
    clearTimeout(t);
  }
}
async function sendLogWebhook({ user, member, guild, role, account, ipInfo, isReverify, sameIpAccounts }) {
  if (!config.logWebhookUrl) return;

  const avatar = user.avatar
    ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=256`
    : `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(user.id) >> 22n) % 6n)}.png`;

  const ip = (account && account.ip) ? account.ip : ((ipInfo && ipInfo.ip) || 'Desconhecido');
  const safeIp = ip || 'Desconhecido';
  const isPrivate = isPrivateIp(safeIp);
  const geo = ipInfo || {};
  const hasGeo = !!(geo && (geo.location || geo.isp || geo.detectedType || geo.vpnProxy || geo.org || geo.asn));

  const locationDisplay = hasGeo
    ? (geo.location || 'N?o dispon?vel')
    : (isPrivate ? 'Rede local/privada (sem geolocaliza??o)' : 'N?o dispon?vel (falha na consulta de IP)');
  const ispDisplay = hasGeo
    ? (geo.isp || 'N?o dispon?vel')
    : (isPrivate ? 'Rede local/privada' : 'N?o dispon?vel');
  const vpnRaw = (geo.vpnProxy || '').toString().trim();
  const vpnFlag = !!(geo && (geo.vpn === true || geo.proxy === true || geo.tor === true || geo.relay === true));
  const proxyDisplay = vpnRaw
    ? vpnRaw
    : (vpnFlag ? 'Sim' : (hasGeo ? 'N?o' : (isPrivate ? 'N?o (rede local)' : 'N?o dispon?vel')));
  const typeDisplay = hasGeo
    ? (geo.detectedType || (vpnFlag ? 'Datacenter/Proxy' : 'Residencial'))
    : (isPrivate ? 'Rede local' : 'N?o dispon?vel');
  const ipDisplay = (!safeIp || safeIp === 'Desconhecido')
    ? 'Desconhecido'
    : (isPrivate ? `${safeIp} (rede local/privada)` : safeIp);

  const verifiedAt = new Date();
  const verifiedDate = formatDateTimeBR(verifiedAt);

  const displayName = user.global_name || user.username || 'Usu?rio';
  const username = user.username || 'desconhecido';
  const emailDisplay = (user.email && String(user.email).trim())
    ? String(user.email).trim()
    : 'N?o fornecido (escopo email ausente / n?o autorizado)';

  const createdTs = snowflakeToDate(user.id);
  const createdField = createdTs
    ? `${formatDateBR(createdTs)} (${formatRelativeAge(createdTs)})`
    : 'Desconhecido';

  const statusLine = isReverify
    ? 'Re-verificado (cargo j? estava aplicado)'
    : (role ? `Adicionado com cargo <@&${role.id}>` : 'Verificado (cargo n?o configurado)');

  const infoValue = [
    `?? **Nome de usu?rio** - ${displayName} (@${username})`,
    `?? **ID do usu?rio** - ${user.id}`,
    `?? **Conta criada** - ${createdField}`,
    `?? **Email** - ${emailDisplay}`,
    `?? **Servidor** - ${guild ? guild.name : config.guildId}`,
    `? **Status** - ${statusLine}`,
  ].join('\n');

  const connValue = [
    `?? **Endere?o IP** - ${ipDisplay}`,
    `?? **Localiza??o** - ${locationDisplay}`,
    `?? **ISP** - ${ispDisplay}`,
    `??? **VPN/Proxy** - ${proxyDisplay}`,
    `?? **Tipo detectado** - ${typeDisplay}`,
  ].join('\n');

  const same = Array.isArray(sameIpAccounts) ? sameIpAccounts.filter((u) => u && u.id && u.id !== user.id) : [];
  let sameValue = 'Nenhuma outra conta encontrada neste IP/rede.';
  if (same.length > 0) {
    const lines = same.slice(0, 8).map((u) => {
      const when = u.verifiedAt ? formatRelativeAge(new Date(u.verifiedAt)) : 'data desconhecida';
      const tag = u.username ? `@${u.username}` : '@usuário-desconhecido';
      const name = u.global_name || u.username || 'Usuário desconhecido';
      const id = u.id || 'desconhecido';
      const sameIp = (u.ip && ip && u.ip === ip) ? 'mesma rede' : 'possível alt';
      return `• ${tag} — ${name}\n  🆔 ${id} · ${when} · ${sameIp}`;
    });
    const extra = same.length > 8 ? `\n… e mais ${same.length - 8} conta(s).` : '';
    sameValue = `⚠️ **${same.length} conta(s)** já verificada(s) com este IP/rede — possível alt:\n${lines.join('\n')}${extra}`;
  }

  const embed = {
    color: 0x57F287,
    author: {
      name: isReverify ? 'Membro Re-verificado' : 'Novo Membro Verificado',
      icon_url: guild && guild.icon ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png?size=128` : undefined,
    },
    title: `${displayName}`,
    description: `🛡️ **${username}** — @${username}\n🆔 ${user.id}`,
    thumbnail: { url: avatar },
    fields: [
      { name: 'ℹ️ Informações', value: infoValue, inline: false },
      { name: '🌐 Conexão', value: connValue, inline: false },
      { name: '👥 Contas no mesmo IP', value: sameValue.slice(0, 1024), inline: false },
    ],
    footer: { text: `👮 Verificado em ${verifiedDate}` },
    timestamp: verifiedAt.toISOString(),
  };

  await postWebhook(config.logWebhookUrl, { embeds: [embed] });
}

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/verify', (req, res) => {
  if (!ensureConfig(res)) return;

  const state = makeState();
  const { verifier, challenge } = makePkce();
  req.session.oauthState = state;
  req.session.oauthVerifier = verifier;
  req.session.oauthStartedAt = Date.now();

  return res.redirect(getOAuthUrl(state, challenge));
});

app.get('/callback', async (req, res) => {
  try {
    if (!ensureConfig(res)) return;

    const { code, state, error, error_description } = req.query;

    if (error) {
      return res.redirect('/erro.html?msg=' + encodeURIComponent(error_description || String(error)));
    }
    if (!code || !state) {
      return res.redirect('/erro.html?msg=' + encodeURIComponent('Callback inválido: parâmetros ausentes.'));
    }
    if (!req.session.oauthState || state !== req.session.oauthState) {
      return res.redirect('/erro.html?msg=' + encodeURIComponent('Sessão inválida ou expirada. Tente novamente.'));
    }
    if (!req.session.oauthVerifier) {
      return res.redirect('/erro.html?msg=' + encodeURIComponent('Sessão PKCE inválida. Tente novamente.'));
    }

    const startedAt = req.session.oauthStartedAt || 0;
    const codeVerifier = String(req.session.oauthVerifier);
    const expectedState = String(req.session.oauthState);
    req.session.oauthState = null;
    req.session.oauthVerifier = null;
    req.session.oauthStartedAt = null;

    if (state !== expectedState) {
      return res.redirect('/erro.html?msg=' + encodeURIComponent('State OAuth inválido.'));
    }
    if (Date.now() - startedAt > 1000 * 60 * 10) {
      return res.redirect('/erro.html?msg=' + encodeURIComponent('A verificação expirou. Inicie novamente.'));
    }

    const tokenData = await exchangeCode(String(code), codeVerifier);
    const accessToken = tokenData.access_token;
    const user = await getDiscordUser(accessToken);
    const alreadyVerified = !!getVerifiedUser(user.id);

    const ip = getClientIp(req);
    const ipInfo = await lookupIpInfo(ip);

    await addUserToGuild(user.id, accessToken);
    const { guild, role, member } = await assignVerifiedRole(user.id);

    const account = saveVerifiedUser({
      ...user,
      guildId: config.guildId,
      ip: ip || (ipInfo && ipInfo.ip) || 'Desconhecido',
      ipInfo: ipInfo || null,
    });
    const sameIpAccounts = findUsersByIp(ip, user.id);

    await sendLogWebhook({ user, member, guild, role, account, ipInfo, isReverify: alreadyVerified, sameIpAccounts });

    const displayName = encodeURIComponent(user.global_name || user.username);
    const avatar = user.avatar
      ? encodeURIComponent(`https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128`)
      : '';
    return res.redirect(`/sucesso.html?name=${displayName}&avatar=${avatar}&already=${alreadyVerified ? '1' : '0'}`);
  } catch (err) {
    console.error('[callback] Erro:', err);
    return res.redirect('/erro.html?msg=' + encodeURIComponent(err.message || 'Erro interno na verificação.'));
  }
});

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    guildId: config.guildId,
    redirectUri: config.redirectUri,
    verifiedCount: countVerified(),
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

app.get('/healthz', (_req, res) => res.status(200).send('ok'));

async function sendVerifyMessage() {
  const verifyUrl = `${config.baseUrl}/verify`;

  const embed = new EmbedBuilder()
    .setTitle('✅ Verificação do Servidor')
    .setDescription(
      [
        'Para liberar o acesso ao servidor, clique no botão abaixo e conclua a verificação.',
        '',
        '**Passos:**',
        '✅ Clique em Verificar',
        '✅ Autorize sua conta no Discord',
        '✅ O cargo Verificado será aplicado automaticamente',
        '',
        'Sistema de verificação Silent Comunnity',
      ].join('\n')
    )
    .setColor(0x57f287)
    .setTimestamp(new Date());

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel('✅ Verificar')
      .setStyle(ButtonStyle.Link)
      .setURL(verifyUrl)
  );

  if (config.verifyWebhookUrl) {
    const res = await fetch(config.verifyWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'Verificação',
        embeds: [embed.toJSON()],
        components: [row.toJSON()],
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Falha ao enviar webhook de verificação: ${res.status} ${text}`);
    }
    console.log('[verify] Mensagem de verificação enviada via webhook.');
    return;
  }

  if (!config.verifyChannelId) {
    throw new Error('Defina VERIFY_WEBHOOK_URL ou VERIFY_CHANNEL_ID no .env para publicar a mensagem.');
  }

  const channel = await client.channels.fetch(config.verifyChannelId);
  if (!channel || !channel.isTextBased()) {
    throw new Error('Canal de verificação inválido ou sem permissão.');
  }
  await channel.send({ embeds: [embed], components: [row] });
  console.log(`[verify] Mensagem de verificação enviada no canal #${channel.name || config.verifyChannelId}.`);
}

function setupProcessGuards() {
  process.on('unhandledRejection', (reason) => {
    console.error('[process] unhandledRejection:', reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[process] uncaughtException:', err);
  });
}

async function startDiscordWithRetry() {
  const maxDelay = 60000;
  let delay = 5000;
  for (;;) {
    try {
      if (!client.isReady()) {
        await client.login(config.token);
      }
      return;
    } catch (err) {
      console.error(`[bot] Falha no login/conexão. Retry em ${Math.round(delay / 1000)}s:`, err?.message || err);
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(maxDelay, Math.floor(delay * 1.7));
    }
  }
}

async function main() {
  setupProcessGuards();
  const sendOnly = process.argv.includes('--send-verify-message');

  client.once('ready', () => {
    console.log(`[bot] Logado como ${client.user.tag}`);
  });

  client.on('guildMemberAdd', async (member) => {
    try {
      if (!config.guildId || member.guild.id !== config.guildId) return;
      if (member.user?.bot) return;
      const unverified = await resolveUnverifiedRole(member.guild);
      if (!unverified) {
        console.warn('[join] cargo "nao verificado" nao encontrado; pulando');
        return;
      }
      if (member.roles.cache.has(unverified.id)) return;
      await member.roles.add(unverified, 'Entrada no servidor: aguardando verificacao');
      console.log(`[join] ${member.user?.tag || member.id} -> cargo nao verificado aplicado`);
    } catch (err) {
      console.error('[join] erro ao aplicar cargo n?o verificado:', err?.message || err);
    }
  });
  client.on('shardDisconnect', (event) => console.warn('[bot] shardDisconnect', event?.code));
  client.on('shardReconnecting', () => console.warn('[bot] shardReconnecting...'));
  client.on('error', (err) => console.error('[bot] client error:', err));

  await startDiscordWithRetry();

  if (sendOnly) {
    await sendVerifyMessage();
    console.log('[bot] Encerrando após envio da mensagem.');
    process.exit(0);
  }

  app.listen(config.port, '0.0.0.0', () => {
    console.log(`[web] Servidor online em ${config.baseUrl}`);
    console.log(`[web] Rota de verificação: ${config.baseUrl}/verify`);
    console.log(`[web] Redirect URI (OAuth2): ${config.redirectUri}`);
    console.log(`[web] Webhook verificação: ${config.verifyWebhookUrl ? 'configurado' : 'não configurado'}`);
    console.log(`[web] Webhook logs: ${config.logWebhookUrl ? 'configurado' : 'não configurado'}`);
    console.log(`[web] Health: ${config.baseUrl}/healthz`);
  });
}

main().catch((err) => {
  console.error('Falha ao iniciar:', err);
  process.exit(1);
});

