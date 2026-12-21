# Deploy 24/7 (PC desligado)

Seu PC desligado = processo local morre. Para ficar online 24h, hospede o app em um servidor externo.
Este projeto já está pronto para isso (healthcheck, retry do bot, DATA_DIR persistente, Docker).

## O que já está preparado no projeto
- `GET /healthz` para healthcheck do provedor.
- Reconexão automática do bot Discord com backoff.
- Guards de `unhandledRejection` / `uncaughtException` (log, sem queda silenciosa).
- Sessões OAuth só em memória (curtas, 15 min) — ok para este fluxo.
- `DATA_DIR` configurável para persistir `verified.json` em volume.
- `Dockerfile` + `docker-compose.yml` com `restart: unless-stopped`.
- `trust proxy` habilitado (IP real atrás de proxy/reverse proxy).

## Variáveis obrigatórias (produção)
Defina no painel do provedor (ou no `.env` do servidor):

```env
DISCORD_TOKEN=// FILL: token do bot (Developer Portal > Bot)
CLIENT_ID=// FILL: Application ID
GUILD_ID=// FILL: ID do servidor
VERIFY_WEBHOOK_URL=// FILL: webhook do canal de verificação
LOG_WEBHOOK_URL=// FILL: webhook do canal de logs
BASE_URL=https://SEU-DOMINIO-PUBLICO
PORT=3000
SESSION_SECRET=// FILL: string longa aleatória (32+ chars)
DATA_DIR=/app/data
# Opcional:
# CLIENT_SECRET=// FILL: só se NÃO usar PKCE público
# VERIFIED_ROLE_ID=// FILL: id do cargo Verificado (recomendado)
# VERIFIED_ROLE_NAME=Verificado
# VERIFY_CHANNEL_ID=// FILL: alternativa ao webhook de verificação
```

## Passo obrigatório no Discord Developer Portal
Em `OAuth2 > Redirects`, adicione exatamente:
`https://SEU-DOMINIO-PUBLICO/callback`

O `BASE_URL` deve ser o mesmo domínio público (sem barra no final).
Se mudou scopes (agora inclui `email`), os usuários verão novo pedido de autorização.

## Opção A — Render (simples, 24/7 com plano pago)
1. Suba esta pasta para um repositório Git (GitHub/GitLab).
2. No Render: New > Web Service > conecte o repo.
3. Runtime: Docker (detecta o `Dockerfile`) ou Node.
   - Docker: sem build/start manual.
   - Node: Build `npm install --omit=dev` / Start `node index.js`.
4. Adicione as variáveis de ambiente acima.
5. Adicione um Disk persistente montado em `/app/data` (para não perder `verified.json`).
6. Deploy. Verifique `https://SEU-DOMINIO/healthz` retornando `ok`.
7. Rode uma vez localmente ou via shell do provedor: `npm run send-verify` (com o mesmo `.env`/BASE_URL) para publicar a mensagem.

Notas Render: plano free pode dormir por inatividade; para 24/7 real use instância paga (sempre ativa) + disco.

## Opção B — Railway
1. New Project > Deploy from GitHub.
2. Configure variáveis de ambiente.
3. Adicione Volume montado em `/app/data` e defina `DATA_DIR=/app/data`.
4. Start command: `node index.js` (ou Docker).
5. Gere domínio público e atualize `BASE_URL` + Redirect no Discord.

## Opção C — VPS própria (controle total, 24/7)
Requer um VPS ligado 24/7 (qualquer provedor). No servidor:

```bash
# instalar docker + compose (conforme distro)
git clone <seu-repo> discord-verify
cd discord-verify
cp .env.example .env
# edite .env com valores reais
docker compose up -d --build
docker compose logs -f
```

O `docker-compose.yml` já define `restart: unless-stopped` (sobe após reboot do VPS).
Volume `./data:/app/data` persiste verificações.

Para publicar a mensagem de verificação (uma vez):
```bash
docker compose run --rm discord-verify node index.js --send-verify-message
```

## Opção D — Oracle Cloud Free Tier (sempre grátis, 24/7)
1. Crie VM Always Free (Ampere/AMD) com Ubuntu.
2. Abra porta 80/443 no firewall da VM e no Security List.
3. Instale Docker + compose, clone o repo, configure `.env`.
4. Rode com `docker compose up -d --build`.
5. Coloque um reverse proxy (Caddy/Nginx) com HTTPS apontando para `localhost:3000`.
6. Use o domínio HTTPS no `BASE_URL` e no Redirect do Discord.

## Checklist final
- [ ] `BASE_URL` público HTTPS definido.
- [ ] Redirect `BASE_URL/callback` cadastrado no Discord OAuth2.
- [ ] `DISCORD_TOKEN`, `CLIENT_ID`, `GUILD_ID`, webhooks e `SESSION_SECRET` preenchidos.
- [ ] Bot convidado no servidor com permissão de Gerenciar Cargos (cargo do bot acima do "Verificado").
- [ ] `VERIFIED_ROLE_ID` definido (evita ambiguidade por nome).
- [ ] `/healthz` responde `ok`.
- [ ] Mensagem de verificação publicada (`npm run send-verify`).
- [ ] Teste real: clicar Verificar -> autorizar -> cargo aplicado -> log chegou com IP/localização/ISP/VPN.