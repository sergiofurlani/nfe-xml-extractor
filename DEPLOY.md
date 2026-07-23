# Deploy no Railway — Extrator NF-e XML

Este guia cobre o deploy completo do app no Railway a partir de um repositório GitHub. O app usa **exclusivamente o SQL Server** (`opendc2.ddns.net:63478`, banco `clomee`) — não é necessário nenhum banco de dados adicional.

---

## Pré-requisitos

- Conta no [Railway](https://railway.app) (plano Hobby — $5/mês)
- Conta no [GitHub](https://github.com)
- Acesso ao banco SQL Server (`opendc2.ddns.net:63478`, banco `clomee`)
- Um usuário SQL Server com permissão de `SELECT/INSERT/UPDATE/DELETE` na tabela `dbo.app_login_attempts` (criada no Passo 1)

---

## Passo 1 — Criar a tabela de controle de brute force no SQL Server

Execute o SQL abaixo no banco `clomee` com um usuário que tenha permissão de DDL (ex: `sa` ou DBA):

```sql
CREATE TABLE dbo.app_login_attempts (
    id           INT IDENTITY(1,1) PRIMARY KEY,
    ip           VARCHAR(64)  NOT NULL,
    attempt_count INT         NOT NULL DEFAULT 0,
    window_start DATETIME     NOT NULL,
    locked_until DATETIME     NULL
);

CREATE INDEX IX_app_login_attempts_ip ON dbo.app_login_attempts (ip);
```

Após criar a tabela, conceda permissões ao usuário de serviço que o app usará para o rate limiting:

```sql
GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.app_login_attempts TO [nome_do_usuario];
```

---

## Passo 2 — Criar repositório no GitHub

1. Acesse [github.com/new](https://github.com/new)
2. Crie um repositório **privado** chamado `nfe-xml-extractor`
3. **Não** inicialize com README

---

## Passo 3 — Enviar o código para o GitHub

No terminal do seu computador (após extrair o ZIP do projeto):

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

## Passo 4 — Criar projeto no Railway

1. Acesse [railway.app/new](https://railway.app/new)
2. Clique em **Deploy from GitHub repo**
3. Autorize o Railway e selecione o repositório `nfe-xml-extractor`
4. O Railway detectará o `Dockerfile` automaticamente e iniciará o build

---

## Passo 5 — Configurar variáveis de ambiente

No serviço do app no Railway, vá em **Variables** e adicione:

| Variável | Valor |
|---|---|
| `JWT_SECRET` | Gere com: `openssl rand -base64 32` |
| `SQLSERVER_USER` | Usuário SQL Server para o rate limiting (com acesso a `app_login_attempts`) |
| `SQLSERVER_PASSWORD` | Senha desse usuário |
| `NODE_ENV` | `production` |
| `VITE_APP_ID` | `nfe_xml_extractor` |
| `OAUTH_SERVER_URL` | `https://api.manus.im` |
| `VITE_APP_TITLE` | `Extrator NF-e XML` |

As demais variáveis do `.env.example` podem ser deixadas vazias.

---

## Passo 6 — Acessar o app

1. No painel Railway, vá em **Settings** → **Networking** → **Generate Domain**
2. O Railway gerará um domínio público (ex: `nfe-xml-extractor-production.up.railway.app`)
3. Acesse o link e faça login com suas credenciais do SQL Server

---

## Segurança adicional recomendada

Após o deploy, solicite ao responsável pela infraestrutura que restrinja a porta `63478` do SQL Server para aceitar conexões **somente** do IP de saída do Railway. Para obter o IP fixo de saída:

1. No Railway, vá em **Settings** → **Networking**
2. Habilite **Static Outbound IP** (disponível no plano Pro)
3. Use esse IP no firewall do SQL Server

No plano Hobby o IP de saída não é fixo — nesse caso, considere usar o plano Pro ou uma VPS com IP fixo para habilitar o whitelist de IP.

---

## Atualizar o app

Qualquer `git push` para a branch `main` dispara um novo deploy automático no Railway:

```bash
git add .
git commit -m "Descrição da mudança"
git push
```
