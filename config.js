require('dotenv').config();

function required(name, value) {
  if (!value || String(value).startsWith('// FILL')) {
    console.warn(`[config] AVISO: ${name} não preenchido. Defina no .env`);
    return '';
  }
  return value;
}

const config = {
  token: required('DISCORD_TOKEN', process.env.DISCORD_TOKEN),
  clientId: required('CLIENT_ID', process.env.CLIENT_ID),
  // CLIENT_SECRET opcional: o fluxo usa PKCE (sem secret). Preencha só se quiser modo clássico.
  clientSecret: process.env.CLIENT_SECRET && !String(process.env.CLIENT_SECRET).startsWith('// FILL')
    ? process.env.CLIENT_SECRET
    : '',
  guildId: required('GUILD_ID', process.env.GUILD_ID),
  verifiedRoleId: process.env.VERIFIED_ROLE_ID && !process.env.VERIFIED_ROLE_ID.startsWith('// FILL')
    ? process.env.VERIFIED_ROLE_ID
    : '',
  verifiedRoleName: process.env.VERIFIED_ROLE_NAME || 'Verificado',
  baseUrl: (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),
  port: parseInt(process.env.PORT || '3000', 10),
  sessionSecret: process.env.SESSION_SECRET || 'troque-isto-por-uma-string-longa-aleatoria',
  verifyWebhookUrl: required('VERIFY_WEBHOOK_URL', process.env.VERIFY_WEBHOOK_URL),
  logWebhookUrl: required('LOG_WEBHOOK_URL', process.env.LOG_WEBHOOK_URL),
  verifyChannelId: process.env.VERIFY_CHANNEL_ID && !process.env.VERIFY_CHANNEL_ID.startsWith('// FILL')
    ? process.env.VERIFY_CHANNEL_ID
    : '',
  // 'email' necessário para registrar e-mail no log (censurado). 'identify' + 'guilds.join' para verificação.
  oauthScopes: ['identify', 'email', 'guilds.join'],
};

config.redirectUri = `${config.baseUrl}/callback`;

module.exports = config;
