# NF-e XML Extractor — TODO

- [x] Inicializar projeto baseado no estoque_data_updater (mesma stack + segurança)
- [x] Instalar jszip para geração de arquivos ZIP no servidor
- [x] Reescrever server/sqlserver.ts para conectar ao banco clomee e extrair XMLs da Nfe_cab
- [x] Reescrever server/routers.ts com auth dinâmica via SQL Server + endpoint de extração
- [x] Reescrever server/db.ts mantendo apenas helpers de rate limiting
- [x] Construir Login.tsx com tema claro
- [x] Construir Dashboard.tsx com filtros de data (hoje pré-carregado) e seleção de UFs
- [x] Gerar um ZIP por estado selecionado com arquivos {CHAVEACESSO}.xml
- [x] Escrever testes vitest cobrindo login, brute force e extração
- [x] Salvar checkpoint e publicar
- [ ] Migrar rate limiting do MySQL para o SQL Server (banco clomee)
- [ ] Remover dependência do MySQL/Drizzle do projeto
- [ ] Atualizar DEPLOY.md e .env.example para refletir deploy sem MySQL
- [ ] Atualizar testes e gerar novo ZIP
