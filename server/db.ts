// db.ts — Database helpers
//
// This app does NOT use a MySQL/PostgreSQL auxiliary database.
// All data (NF-e XMLs and rate limiting) lives in the SQL Server instance
// at opendc2.ddns.net:63478 (banco clomee).
//
// Rate limiting helpers are in server/sqlserver.ts (dbo.app_login_attempts table).
// NF-e extraction helpers are also in server/sqlserver.ts.
//
// This file is intentionally minimal — kept for template compatibility.

export {};
