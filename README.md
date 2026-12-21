# Discord Verify - 24/7

## Rodar local (precisa do PC ligado)
1. Copie `.env.example` para `.env` e preencha.
2. Instale e rode:
```bash
npm install
npm start
```
3. No Discord Developer Portal > OAuth2, adicione o Redirect URI:
`https://SEU-DOMINIO/callback`

## Deixar online 24h sem seu PC (recomendado: Render/Railway/Fly)
O PC desligado não consegue hospedar o site. Para ficar 24/7 você precisa hospedar em nuvem.
Este projeto já vem pronto para isso.

### Variáveis de ambiente (em qualquer plataforma)
- `DISCORD_TOKEN` = token do bot
- `CLIENT_ID` = Application ID do Discord
- `GUILD_ID` = ID do servidor
- `VERIFIED_ROLE_ID` ou `VERIFIED_ROLE_NAME` = cargo a dar
- `BASE_URL` = URL pública HTTPS do deploy (ex: https://seu-app.onrender.com)
- `SESSION_SECRET` = string longa aleatória
- `VERIFY_WEBHOOK_URL` = webhook para postar mensagem de verificação (ou use VERIFY_CHANNEL_ID)
- `LOG_WEBHOOK_URL` = webhook para logs
- `PORT` = fornecido pela plataforma (ou 3000)

### Opção A: Render (simples, free tier com limitações)
1. Suba esta pasta para um repositório GitHub (privado).
2. Em https://render.com crie **New > Web Service** conectando o repo.
3. Render detecta `render.yaml` automaticamente (ou configure manualmente):
   - Build: `npm install`
   - Start: `npm start`
4. Configure as variáveis de ambiente no painel.
5. Após deploy, copie a URL pública e:
   - coloque em `BASE_URL`
   - adicione `https://SEU-APP.onrender.com/callback` no Discord OAuth2 Redirects.
6. Envie a mensagem de verificação: rode localmente `npm run send-verify` com o `.env` apontando para o BASE_URL público, ou use o botão do webhook já configurado.

Nota: no plano grátis o Render pode "dormir" por inatividade. Para 24/7 real sem dormir, use plano pago ou Railway/Fly/VPS.

### Opção B: Railway
1. Suba para GitHub.
2. https://railway.app > New Project > Deploy from GitHub repo.
3. Configure variáveis de ambiente.
4. Gere domínio público e defina `BASE_URL`.
5. Ajuste Redirect URI no Discord.

### Opção C: VPS (24/7 real, você controla)
Em uma VPS Linux (Ubuntu/Debian) com Node 18+:
```bash
# copiar projeto para /opt/discord-verify e criar .env
cd /opt/discord-verify
npm install --omit=dev
npm i -g pm2
pm2 start index.js --name discord-verify
pm2 save
pm2 startup
```
Isso mantém online 24/7 e reinicia no boot. Use Nginx + HTTPS (Certbot) e aponte `BASE_URL` para seu domínio.

### Opção D: Docker (VPS/qualquer host)
```bash
docker compose up -d --build
```

## Endpoints
- `GET /verify` - inicia OAuth2
- `GET /callback` - retorno OAuth2
- `GET /healthz` - status

## Observações
- O bot Discord (gateway) e o servidor web rodam no mesmo processo `node index.js`.
- Se o processo cair, a plataforma/PM2 deve reiniciar (já configurado).
- Sessões OAuth são temporárias (memória). Para escala grande, trocar por store persistente.
- Dados de verificados ficam em `data/verified.json` (em hosts efêmeros, prefira disco persistente/volume).
