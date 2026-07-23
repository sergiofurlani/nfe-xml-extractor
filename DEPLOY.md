# Deploy no Railway — Extrator NF-e XML

Este guia cobre o deploy completo do app no Railway a partir de um repositório GitHub.

---

## Pré-requisitos

- Conta no [Railway](https://railway.app) (plano Hobby — $5/mês)
- Conta no [GitHub](https://github.com)
- Acesso ao banco SQL Server (`opendc2.ddns.net:63478`, banco `clomee`)

---

## Passo 1 — Criar repositório no GitHub

1. Acesse [github.com/new](https://github.com/new)
2. Crie um repositório privado chamado `nfe-xml-extractor`
3. **Não** inicialize com README (o código já tem tudo)

---

## Passo 2 — Enviar o código para o GitHub

No terminal do seu computador (após baixar o ZIP do projeto):

```bash
unzip nfe_xml_extractor.zip -d nfe_xml_extractor
cd nfe_xml_extractor
git init
git add .
git commit -m "Initial commit"
git remote add origin https://github.com/SEU_USUARIO/nfe-xml-extractor.git
git push -u origin main
```

---

## Passo 3 — Criar projeto no Railway

1. Acesse [railway.app/new](https://railway.app/new)
2. Clique em **Deploy from GitHub repo**
3. Autorize o Railway a acessar seu GitHub e selecione o repositório `nfe-xml-extractor`
4. O Railway detectará o `Dockerfile` automaticamente e iniciará o build

---

## Passo 4 — Adicionar banco MySQL

1. No painel do projeto Railway, clique em **+ New** → **Database** → **MySQL**
2. Aguarde o provisionamento (cerca de 30 segundos)
3. Clique no serviço MySQL → aba **Variables** → copie o valor de `DATABASE_URL`

---

## Passo 5 — Configurar variáveis de ambiente

No serviço do app (não no MySQL), vá em **Variables** e adicione:

| Variável | Valor |
|---|---|
| `DATABASE_URL` | Cole o valor copiado do MySQL no passo anterior |
| `JWT_SECRET` | Gere com: `openssl rand -base64 32` |
| `NODE_ENV` | `production` |
| `VITE_APP_ID` | `nfe_xml_extractor` |
| `OAUTH_SERVER_URL` | `https://api.manus.im` |
| `VITE_APP_TITLE` | `Extrator NF-e XML` |

As demais variáveis do `.env.example` podem ser deixadas vazias — elas são herança do template base e não têm função ativa neste app.

---

## Passo 6 — Criar as tabelas no banco MySQL

Após o deploy inicial, o banco precisa das tabelas de rate limiting. Execute o SQL abaixo diretamente no Railway (aba **Data** do serviço MySQL):

```sql
CREATE TABLE `users` (
	`id` int AUTO_INCREMENT NOT NULL,
	`openId` varchar(64) NOT NULL,
	`name` text,
	`email` varchar(320),
	`loginMethod` varchar(64),
	`role` enum('user','admin') NOT NULL DEFAULT 'user',
	`createdAt` timestamp NOT NULL DEFAULT (now()),
	`updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	`lastSignedIn` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `users_id` PRIMARY KEY(`id`),
	CONSTRAINT `users_openId_unique` UNIQUE(`openId`)
);

CREATE TABLE `login_attempts` (
	`id` int AUTO_INCREMENT NOT NULL,
	`ip` varchar(64) NOT NULL,
	`count` int NOT NULL DEFAULT 0,
	`windowStart` timestamp NOT NULL,
	`lockedUntil` timestamp,
	CONSTRAINT `login_attempts_id` PRIMARY KEY(`id`)
);
```

---

## Passo 7 — Acessar o app

1. No painel Railway, vá em **Settings** → **Networking** → **Generate Domain**
2. O Railway gerará um domínio público (ex: `nfe-xml-extractor-production.up.railway.app`)
3. Acesse o link e faça login com suas credenciais do SQL Server

---

## Segurança adicional recomendada

Após o deploy, solicite ao responsável pela infraestrutura que restrinja a porta `63478` do SQL Server para aceitar conexões **somente** do IP de saída do Railway. Para descobrir o IP fixo de saída:

1. No Railway, vá em **Settings** → **Networking**
2. Habilite **Static Outbound IP** (disponível no plano Pro)
3. Use esse IP no firewall do SQL Server

No plano Hobby o IP de saída não é fixo — nesse caso, considere usar o plano Pro ou uma VPS com IP fixo.

---

## Atualizar o app

Qualquer `git push` para a branch `main` dispara um novo deploy automático no Railway.

```bash
git add .
git commit -m "Descrição da mudança"
git push
```
