require('dotenv').config();

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const { Client, GatewayIntentBits, Partials } = require('discord.js');

const config = require('./config');
const { hasVerified, markVerified, countVerified } = require('./storage');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        "default-src": ["'self'"],
        "img-src": ["'self'", 'https://cdn.discordapp.com', 'data:'],
        "script-src": ["'self'"],
        "style-src": ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        "font-src": ["'self'", 'https://fonts.gstatic.com', 'data:'],
        "connect-src": ["'self'"],
        "base-uri": ["'self'"],
        "form-action": ["'self'"],
        "frame-ancestors": ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  })
);
app.use(express.json({ limit: '10kb' }));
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

async function discordTokenExchange(code, codeVerifier) {
  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.redirectUri,
    code_verifier: codeVerifier,
  });

  const res = await fetch('https://discord.com/api/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error_description || data?.error || `HTTP ${res.status}`;
    throw new Error(`Token exchange falhou: ${msg}`);
  }
  return data;
}

async function discordGetUser(accessToken) {
  const res = await fetch('https://discord.com/api/users/@me', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Falha ao buscar /users/@me: HTTP ${res.status}`);
  }
  return data;
}

async function discordJoinGuild(accessToken, userId) {
  if (!config.botToken || !config.guildId) {
    throw new Error('BOT_TOKEN/GUILD_ID ausentes no .env');
  }
  const url = `https://discord.com/api/guilds/${config.guildId}/members/${userId}`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bot ${config.botToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ access_token: accessToken }),
  });
  if (res.status === 201 || res.status === 204) return { joined: true, status: res.status };
  const data = await res.json().catch(() => ({}));
  const msg = data?.message || `HTTP ${res.status}`;
  throw new Error(`Falha ao adicionar no servidor: ${msg}`);
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  partials: [Partials.GuildMember],
});

async function resolveVerifiedRole(guild) {
  if (config.verifiedRoleId) {
    const role = guild.roles.cache.get(config.verifiedRoleId) || await guild.roles.fetch(config.verifiedRoleId).catch(() => null);
    if (role) return role;
    console.warn(`[role] VERIFIED_ROLE_ID=${config.verifiedRoleId} nÃ£o encontrado no servidor ${guild.id}; tentando por nome.`);
  }
  let role = guild.roles.cache.find((r) => r.name === config.verifiedRoleName);
  if (!role) {
    role = await guild.roles.create({
      name: config.verifiedRoleName,
      color: 0x57f287,
      reason: 'Cargo de membros verificados (auto-criado)',
    });
    console.log(`[role] Cargo criado: ${role.name} (${role.id})`);
  }
  return role;
}

async function assignVerifiedRole(userId) {
  if (!config.guildId) throw new Error('GUILD_ID ausente no .env');
  const guild = await client.guilds.fetch(config.guildId);
  const role = await resolveVerifiedRole(guild);
  const member = await guild.members.fetch(userId);
  if (!member.roles.cache.has(role.id)) {
    await member.roles.add(role, 'VerificaÃ§Ã£o concluÃ­da via OAuth2');
  }
  return { guild, role, member };
}


function cleanIp(raw) {
  if (raw === undefined || raw === null) return '';
  let v = String(Array.isArray(raw) ? raw[0] : raw).trim();
  if (!v) return '';

  // "for=1.2.3.4:1234" / "for=1.2.3.4"
  const mFor = v.match(/for=\"?\[?([^\]\";,\s]+)\]?/i);
  if (mFor && mFor[1]) v = mFor[1];

  v = v.replace(/^\"|\"$/g, '').trim();
  v = v.replace(/^\[|\]$/g, '');
  if (!v) return '';

  // [::1]:1234
  const mBracket = v.match(/^\[([^\]]+)\]:(\d+)$/);
  if (mBracket) v = mBracket[1];

  // 1.2.3.4:1234
  const mIpv4Port = v.match(/^(\d{1,3}(?:\.\d{1,3}){3}):(\d+)$/);
  if (mIpv4Port) v = mIpv4Port[1];

  // ::ffff:1.2.3.4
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
    'x-vercel-forwarded-for',
    'x-real-ip',
    'x-client-ip',
    'fastly-client-ip',
    'fly-client-ip',
    'do-connecting-ip',
    'x-cluster-client-ip',
    'x-forwarded-for',
    'forwarded',
  ];

  for (const name of headerOrder) {
    const raw = h(name);
    if (!raw) continue;
    if (name === 'forwarded') {
      for (const part of raw.split(',')) {
        const m = part.match(/for=\"?\[?([^\]\";,\s]+)\]?/i);
        if (m && m[1]) candidates.push(m[1]);
      }
      continue;
    }
    raw.split(',').forEach((part) => candidates.push(part));
  }

  if (req.ip) candidates.push(req.ip);
  if (req.socket?.remoteAddress) candidates.push(req.socket.remoteAddress);
  if (req.connection?.remoteAddress) candidates.push(req.connection.remoteAddress);

  const cleaned = candidates.map(cleanIp).filter(Boolean);

  // 1) primeiro IP pÃºblico vÃ¡lido (real do cliente)
  const publicIp = cleaned.find((ip) => !isPrivateIp(ip));
  if (publicIp) return publicIp;

  // 2) sem pÃºblico: devolve o primeiro para diagnÃ³stico
  const any = cleaned.find(Boolean);
  return any || LOCAL_FALLBACK_IP;
}

function countryCodeToEmoji(code) {
  const cc = String(code || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) return '';
  const base = 0x1f1e6 - 65;
  return String.fromCodePoint(cc.charCodeAt(0) + base, cc.charCodeAt(1) + base);
}

function isPrivateIp(ip) {
  const v = cleanIp(ip).toLowerCase();
  if (!v) return true;

  if (v.includes('.')) {
    const parts = v.split('.').map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts;
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 0) return true;
    return false;
  }

  if (v === '::1' || v === '::') return true;
  if (v.startsWith('fc') || v.startsWith('fd')) return true; // fc00::/7
  if (v.startsWith('fe80:')) return true; // fe80::/10
  if (v.startsWith('::ffff:127.')) return true;
  return false;
}

function isLocalIp(ip) {
  return isPrivateIp(ip);
}

function maskEmail(email) {
  if (!email) return 'NÃ£o informado';
  const [user, domain] = String(email).split('@');
  if (!domain) return '***';
  if (user.length <= 2) return `${user[0] || '*'}***@${domain}`;
  return `${user.slice(0, 2)}***@${domain}`;
}

function snowflakeToDate(id) {
  try {
    const ms = Number((BigInt(id) >> 22n) + 1420070400000n);
    const d = new Date(ms);
    if (isNaN(d.getTime())) return null;
    return d;
  } catch (_) {
    return null;
  }
}

function formatDateBR(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return 'Desconhecido';
  try {
    return d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: 'long', year: 'numeric' });
  } catch (_) {
    return d.toISOString().slice(0, 10);
  }
}

function formatRelativeAge(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return 'desconhecido';
  const diff = Date.now() - d.getTime();
  const sec = Math.max(0, Math.floor(diff / 1000));
  const min = Math.floor(sec / 60);
  const hr = Math.floor(min / 60);
  const day = Math.floor(hr / 24);
  const yr = Math.floor(day / 365);
  if (yr >= 1) return `hÃ¡ ${yr} ano${yr > 1 ? 's' : ''}`;
  const mo = Math.floor(day / 30);
  if (mo >= 1) return `hÃ¡ ${mo} mÃªs${mo > 1 ? 'es' : ''}`;
  if (day >= 1) return `hÃ¡ ${day} dia${day > 1 ? 's' : ''}`;
  if (hr >= 1) return `hÃ¡ ${hr} hora${hr > 1 ? 's' : ''}`;
  if (min >= 1) return `hÃ¡ ${min} minuto${min > 1 ? 's' : ''}`;
  return 'agora';
}

async function fetchJson(url, timeoutMs = 3500) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'discord-verify/1.0', 'Accept': 'application/json' },
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) return null;
    return data;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function formatLocation(data) {
  if (!data || typeof data !== 'object') return 'Desconhecido';
  const city = data.city || data.city_name || data.town || data.village || '';
  const region = data.region || data.regionName || data.region_name || data.state || data.state_prov || data.region_code || '';
  const country = data.country || data.country_name || data.countryName || '';
  let code = data.countryCode || data.country_code || data.countryCodeIso2 || data.country_iso2 || data.country_code_iso2 || '';
  if (!code && typeof data.country === 'string' && data.country.length === 2) code = data.country;
  const flag = countryCodeToEmoji(code);
  const parts = [city, region, country].filter(Boolean);
  if (!parts.length) return 'Desconhecido';
  return flag ? `${flag} ${parts.join(', ')}` : parts.join(', ');
}

function pickIsp(data) {
  if (!data || typeof data !== 'object') return 'Desconhecido';
  return (
    data.isp ||
    data.org ||
    data.org_name ||
    data.organization ||
    data.organisation ||
    data.asname ||
    data.as_name ||
    data.company?.name ||
    data.connection?.isp ||
    data.connection?.organization ||
    data.connection?.org ||
    'Desconhecido'
  );
}

function isMobileConn(data) {
  if (!data || typeof data !== 'object') return false;
  const conn = data.connection || {};
  return Boolean(
    data.mobile === true ||
    conn.mobile === true ||
    /mobile|cellular|lte|4g|5g/i.test(String(data.connection_type || conn.type || conn.service || ''))
  );
}

function detectType(data) {
  if (!data || typeof data !== 'object') return 'Desconhecido';
  const conn = data.connection || {};
  const sec = data.security || {};
  const company = data.company || {};
  const typeStr = String(data.type || data.usage_type || conn.type || conn.service || company.type || '').toLowerCase();
  const ispStr = String(pickIsp(data)).toLowerCase();

  const isHosting = Boolean(
    data.hosting === true ||
    conn.hosting === true ||
    data.datacenter === true ||
    conn.datacenter === true ||
    sec.is_datacenter === true ||
    company.is_hosting === true ||
    /hosting|datacenter|data center|server|cloud|vps|dedicated|ovh|hetzner|digitalocean|amazon|aws|google|microsoft|azure|oracle|linode|vultr|contabo/.test(typeStr + ' ' + ispStr)
  );
  if (isHosting) return 'Hosting / Datacenter';

  const isMobile = Boolean(
    data.mobile === true ||
    conn.mobile === true ||
    /mobile|cellular|lte|4g|5g/.test(typeStr)
  );
  if (isMobile) return 'MÃ³vel (4G/5G)';

  const isResidential = Boolean(
    /residential|isp|consumer|broadband|fiber|adsl|cable/.test(typeStr) ||
    company.is_isp === true
  );
  if (isResidential) return 'Residencial';

  if (typeStr) return typeStr;
  return 'Residencial (provÃ¡vel)';
}


async function lookupGeo(ip) {
  const result = {
    ip,
    location: 'Desconhecido',
    isp: 'Desconhecido',
    proxy: 'Desconhecido',
    type: 'Desconhecido',
    raw: null,
  };

  if (!ip || isLocalIp(ip)) {
    result.location = 'IP local/privado';
    result.isp = 'Rede local';
    result.proxy = 'NÃ£o';
    result.type = 'Local';
    return result;
  }

  // 1) ipwho.is (rico: connection + security + flag)
  const d1 = await fetchJson(`https://ipwho.is/${encodeURIComponent(ip)}`);
  if (d1 && d1.success !== false) {
    result.raw = d1;
    result.location = formatLocation(d1);
    result.isp = pickIsp(d1);
    const conn = d1.connection || {};
    const sec = d1.security || {};
    const vpn = Boolean(sec.vpn || sec.proxy || sec.tor || sec.relay || conn.proxy || conn.vpn);
    result.proxy = vpn ? 'Sim' : 'NÃ£o';
    result.type = detectType(d1);
    // se jÃ¡ ficou bom, retorna
    if (result.location !== 'Desconhecido' || result.isp !== 'Desconhecido') return result;
  }

  // 2) ipapi.co
  const d2 = await fetchJson(`https://ipapi.co/${encodeURIComponent(ip)}/json/`);
  if (d2 && !d2.error) {
    if (!result.raw) result.raw = d2;
    if (result.location === 'Desconhecido') result.location = formatLocation(d2);
    if (result.isp === 'Desconhecido') result.isp = pickIsp(d2);
    if (result.type === 'Desconhecido') result.type = detectType(d2);
    if (result.proxy === 'Desconhecido') result.proxy = 'NÃ£o';
  }

  // 3) ip-api.com (fallback)
  if (result.location === 'Desconhecido' || result.isp === 'Desconhecido') {
    const d3 = await fetchJson(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,message,country,countryCode,regionName,city,isp,org,as,proxy,hosting,mobile,query`);
    if (d3 && d3.status === 'success') {
      if (!result.raw) result.raw = d3;
      if (result.location === 'Desconhecido') result.location = formatLocation(d3);
      if (result.isp === 'Desconhecido') result.isp = pickIsp(d3);
      if (result.proxy === 'Desconhecido') result.proxy = d3.proxy ? 'Sim' : 'NÃ£o';
      if (result.type === 'Desconhecido') result.type = detectType(d3);
    }
  }

  // 4) ipinfo.io (fallback)
  if (result.location === 'Desconhecido' || result.isp === 'Desconhecido') {
    const d4 = await fetchJson(`https://ipinfo.io/${encodeURIComponent(ip)}/json`);
    if (d4 && !d4.error) {
      if (!result.raw) result.raw = d4;
      if (result.location === 'Desconhecido') {
        const loc = [d4.city, d4.region, d4.country].filter(Boolean).join(', ');
        result.location = loc ? (countryCodeToEmoji(d4.country) ? `${countryCodeToEmoji(d4.country)} ${loc}` : loc) : 'Desconhecido';
      }
      if (result.isp === 'Desconhecido') result.isp = d4.org || d4.company?.name || 'Desconhecido';
    }
  }

  return result;
}

async function postWebhook(payload) {
  if (!config.logWebhookUrl) return;
  try {
    await fetch(config.logWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error('[webhook] falha ao enviar:', err.message);
  }
}

async function sendLogWebhook(payload) {
  const {
    user,
    member,
    guildName,
    guildId,
    roleName,
    accountCreatedAt,
    ipInfo,
    verifiedAt,
    email,
  } = payload;

  const avatar = user.avatar
    ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=256`
    : `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(user.id) >> 22n) % 6n)}.png`;

  const ip = (ipInfo && ipInfo.ip) || 'Desconhecido';
  const safeIp = ip;
  const isPrivate = isLocalIp(ip);
  const geo = ipInfo || {};
  const hasGeo = Boolean(geo && (geo.raw || (geo.location && geo.location !== 'Desconhecido') || (geo.isp && geo.isp !== 'Desconhecido')));

  let locationDisplay = geo.location || 'Desconhecido';
  let ispDisplay = geo.isp || 'Desconhecido';
  const vpnRaw = String(geo.proxy || '').toLowerCase();
  const vpnFlag = (vpnRaw === 'sim' || vpnRaw === 'yes' || vpnRaw === 'true' || vpnRaw === 'detectado') ? 'âš ï¸ Sim (detectado)' : 'NÃ£o detectado';
  let proxyDisplay = vpnFlag;
  let typeDisplay = geo.type || 'Desconhecido';

  if (isPrivate) {
    locationDisplay = (locationDisplay && locationDisplay !== 'Desconhecido') ? locationDisplay : 'IP local/privado (sem geolocalizaÃ§Ã£o)';
    ispDisplay = (ispDisplay && ispDisplay !== 'Desconhecido') ? ispDisplay : 'Rede local / privado';
    proxyDisplay = 'NÃ£o (rede local)';
    typeDisplay = (typeDisplay && typeDisplay !== 'Desconhecido') ? typeDisplay : 'Local';
  } else if (!hasGeo) {
    locationDisplay = 'IndisponÃ­vel (lookup falhou)';
    ispDisplay = 'IndisponÃ­vel (lookup falhou)';
    proxyDisplay = 'IndisponÃ­vel (lookup falhou)';
    typeDisplay = 'IndisponÃ­vel (lookup falhou)';
  }

  const ipDisplay = ip;

  const createdTs = accountCreatedAt ? Math.floor(accountCreatedAt.getTime() / 1000) : null;
  const createdField = createdTs
    ? `${formatDateBR(accountCreatedAt)} (<t:${createdTs}:R>)`
    : 'Desconhecido';

  const verifiedDate = formatDateBR(verifiedAt || new Date());
  const emailMasked = maskEmail(email || user.email);

  const embed = {
    title: 'âœ… VerificaÃ§Ã£o ConcluÃ­da',
    color: 0x57f287,
    author: {
      name: `${user.global_name || user.username} (@${user.username})`,
      icon_url: avatar,
    },
    thumbnail: { url: avatar },
    fields: [
      { name: 'ðŸ‘¤ UsuÃ¡rio', value: `@${user.username}`, inline: true },
      { name: 'ðŸ†” ID do UsuÃ¡rio', value: `\`${user.id}\``, inline: true },
      { name: 'ðŸ“§ E-mail', value: emailMasked, inline: false },
      { name: 'ðŸ“… Conta criada', value: createdField, inline: false },
      { name: 'ðŸ  Servidor', value: `${guildName} (${guildId})`, inline: false },
      { name: 'ðŸŒ EndereÃ§o IP', value: `\`${ipDisplay}\``, inline: true },
      { name: 'ðŸ“ LocalizaÃ§Ã£o', value: String(locationDisplay || 'Desconhecido'), inline: true },
      { name: 'ðŸ¢ ISP', value: String(ispDisplay || 'Desconhecido'), inline: true },
      { name: 'ðŸ›¡ï¸ VPN/Proxy', value: String(proxyDisplay || 'Desconhecido'), inline: true },
      { name: 'ðŸ”Ž Tipo detectado', value: String(typeDisplay || 'Desconhecido'), inline: true },
      { name: 'ðŸ“† Data de VerificaÃ§Ã£o', value: verifiedDate, inline: false },
    ],
    footer: { text: 'Sistema de VerificaÃ§Ã£o OAuth2' },
    timestamp: (verifiedAt || new Date()).toISOString(),
  };

  await postWebhook({
    username: 'VerificaÃ§Ã£o',
    avatar_url: avatar,
    embeds: [embed],
  });
}


app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/api/me', (req, res) => {
  if (!req.session.oauth) return res.status(401).json({ ok: false, error: 'not_authenticated' });
  return res.json({ ok: true, user: req.session.oauth.user, verified: Boolean(req.session.oauth.verified) });
});

app.get('/verify', (req, res) => {
  const state = makeState();
  const { verifier, challenge } = makePkce();
  req.session.oauth = { state, verifier, createdAt: Date.now() };
  res.redirect(buildOAuthUrl(state, challenge));
});

app.get('/callback', async (req, res) => {
  const { code, state, error, error_description } = req.query;
  const oauth = req.session.oauth;

  if (error) {
    return res.redirect(`/erro.html?reason=${encodeURIComponent(error_description || error)}`);
  }
  if (!code || !state || !oauth || oauth.state !== state) {
    return res.redirect('/erro.html?reason=Estado%20inv%C3%A1lido%20ou%20sess%C3%A3o%20expirada.%20Tente%20novamente.');
  }

  try {
    const token = await exchangeCodeForToken(code, oauth.verifier);
    if (!token.access_token) {
      return res.redirect(`/erro.html?reason=${encodeURIComponent(token.error_description || 'Falha ao obter token')}`);
    }

    const user = await fetchDiscordUser(token.access_token);
    if (!user || !user.id) {
      return res.redirect('/erro.html?reason=Falha%20ao%20obter%20dados%20do%20usu%C3%A1rio.');
    }

    const ip = getClientIp(req);
    let geo = { ip, location: 'Desconhecido', isp: 'Desconhecido', proxy: 'Desconhecido', type: 'Desconhecido' };
    try {
      geo = await lookupGeo(ip);
    } catch (e) {
      console.error('[geo] erro:', e.message);
    }

    const already = Boolean(isVerified(user.id));
    let roleResult = null;
    try {
      roleResult = await applyVerifiedRole(user.id);
    } catch (e) {
      console.error('[role] erro ao aplicar cargo:', e);
      // continua mesmo que nÃ£o consiga dar cargo, pra logar
    }

    upsertUser(user.id, {
      id: user.id,
      username: user.username,
      globalName: user.global_name || null,
      discriminator: user.discriminator || null,
      email: user.email || null,
      avatar: user.avatar || null,
      verifiedAt: nowIso(),
      ip,
      geo,
      userAgent: String(req.headers['user-agent'] || ''),
    });

    req.session.oauth = {
      user: {
        id: user.id,
        username: user.username,
        global_name: user.global_name || null,
        avatar: user.avatar || null,
      },
      verified: true,
    };

    const accountCreatedAt = snowflakeToDate(user.id);
    const guildName = roleResult?.guild?.name || (config.guildId ? `Servidor (${config.guildId})` : 'Servidor');
    const guildId = roleResult?.guild?.id || config.guildId || '';
    const roleName = roleResult?.role?.name || 'Verificado';
    const member = roleResult?.member || null;

    await sendLogWebhook({
      user,
      member,
      guildName,
      guildId,
      roleName,
      accountCreatedAt,
      ipInfo: geo,
      verifiedAt: new Date(),
      email: user.email || null,
    }).catch((e) => console.error('[webhook] erro:', e.message));

    const qs = new URLSearchParams({
      name: user.global_name || user.username || 'membro',
      avatar: user.avatar
        ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128`
        : `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(user.id) >> 22n) % 6n)}.png`,
      already: already ? '1' : '0',
    });
    return res.redirect(`/sucesso.html?${qs.toString()}`);
  } catch (err) {
    console.error('[callback] erro geral:', err);
    return res.redirect(`/erro.html?reason=${encodeURIComponent('Erro interno na verificaÃ§Ã£o. Tente novamente.')}`);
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

async function postVerifyPanel() {
  if (!config.verifyChannelId) {
    console.log('[verify] VERIFY_CHANNEL_ID nÃ£o definido; pulando envio automÃ¡tico.');
    return;
  }
  if (!client.isReady()) {
    console.log('[verify] Bot nÃ£o estÃ¡ pronto; pulando envio automÃ¡tico.');
    return;
  }
  try {
    const channel = await client.channels.fetch(config.verifyChannelId);
    if (!channel || !channel.isTextBased()) {
      console.log('[verify] Canal de verificaÃ§Ã£o invÃ¡lido ou nÃ£o Ã© texto.');
      return;
    }

    // remove painÃ©is antigos do prÃ³prio bot para evitar duplicata/bugada
    try {
      const msgs = await channel.messages.fetch({ limit: 20 });
      const mine = msgs.filter((m) => m.author?.id === client.user.id);
      for (const msg of mine.values()) {
        await msg.delete().catch(() => null);
      }
    } catch (_) {}

    const verifyUrl = config.baseUrl;
    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('ðŸ” VerificaÃ§Ã£o NecessÃ¡ria')
      .setDescription(
        [
          'Para liberar o acesso ao servidor, clique no botÃ£o abaixo e faÃ§a a verificaÃ§Ã£o.',
          '',
          '**Como funciona:**',
          '1. Clique em **Verificar**',
          '2. Autorize com sua conta do Discord',
          '3. Pronto! Seu cargo serÃ¡ aplicado automaticamente',
          '',
          `ðŸ”— Link direto: ${verifyUrl}`,
        ].join('\n')
      )
      .setFooter({ text: 'Sistema de VerificaÃ§Ã£o â€¢ Seguro via OAuth2' })
      .setTimestamp(new Date());

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setLabel('âœ… Verificar')
        .setStyle(ButtonStyle.Link)
        .setURL(verifyUrl)
    );

    await channel.send({ embeds: [embed], components: [row] });
    console.log(`[verify] Painel enviado em #${channel.name} (${channel.id})`);
  } catch (err) {
    console.error('[verify] Falha ao enviar painel:', err.message);
  }
}

async function main() {
  setupProcessGuards();
  const sendOnly = process.argv.includes('--send-verify-message');

  await client.login(config.token);

  if (sendOnly) {
    await new Promise((resolve) => {
      if (client.isReady()) return resolve();
      client.once('ready', resolve);
    });
    await postVerifyPanel();
    console.log('[verify] Envio Ãºnico concluÃ­do. Encerrando.');
    process.exit(0);
  }

  client.once('ready', async () => {
    console.log(`[bot] Logado como ${client.user.tag}`);
    try { client.user.setActivity('VerificaÃ§Ã£o de membros', { type: 3 }); } catch (_) {}
    await postVerifyPanel();
  });

  app.listen(config.port, () => {
    console.log(`[http] Servidor ouvindo na porta ${config.port}`);
    console.log(`[http] BASE_URL=${config.baseUrl}`);
    console.log(`[http] REDIRECT_URI=${config.redirectUri}`);
  });
}

main().catch((err) => {
  console.error('Falha ao iniciar:', err);
  process.exit(1);
});

