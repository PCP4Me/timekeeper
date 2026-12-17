// Wrangler bundles .sql files as plain text (its default module rules).
declare module '*.sql' {
  const sql: string;
  export default sql;
}
