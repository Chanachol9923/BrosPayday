// npm run verify:db
//
// Run every migration, then every database suite, against PGlite (real Postgres
// in WebAssembly) with small stand-ins for what Supabase provides: the auth and
// storage schemas, auth.uid(), the anon/authenticated roles and their default
// grants. Logical replication is not available here, so publication statements
// are stripped — they only matter for live updates, not for permissions.
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2] ?? path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '..');
const given = process.argv.slice(3);
// With no suites named, run all of them — except the live-only inventory, which
// reads the real project's catalogue and checks nothing by itself.
const suites = given.length
  ? given
  : fs.readdirSync(path.join(root, 'supabase', 'tests')).filter((f) => f.endsWith('.sql') && f !== 'audit_permissions.sql').sort();

const db = await PGlite.create({ extensions: { pgcrypto } });

const bootstrap = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create role supabase_auth_admin nologin;

create schema auth;
create table auth.users (
  id uuid primary key, instance_id uuid, aud text, role text, email text,
  encrypted_password text, email_confirmed_at timestamptz, created_at timestamptz,
  updated_at timestamptz, raw_app_meta_data jsonb, raw_user_meta_data jsonb
);
create or replace function auth.uid() returns uuid language sql stable as $$
  select nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid
$$;
grant usage on schema auth to anon, authenticated;
grant execute on function auth.uid() to anon, authenticated;

create schema storage;
create table storage.buckets (
  id text primary key, name text, public boolean default false,
  file_size_limit bigint, allowed_mime_types text[]
);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid);
alter table storage.objects enable row level security;
create or replace function storage.foldername(name text) returns text[] language sql immutable as $$
  select (string_to_array(name, '/'))[1:greatest(array_length(string_to_array(name, '/'), 1) - 1, 0)]
$$;
grant usage on schema storage to anon, authenticated;
grant all on storage.objects, storage.buckets to anon, authenticated;

grant usage on schema public to anon, authenticated;
alter default privileges in schema public grant all on tables to anon, authenticated;
alter default privileges in schema public grant all on sequences to anon, authenticated;
alter default privileges in schema public grant execute on functions to anon, authenticated;
`;
await db.exec(bootstrap);

const strip = (sql) =>
  sql
    .replace(/alter publication supabase_realtime add table [^;]+;/gi, '')
    .replace(/create extension if not exists "pgcrypto";/gi, '');

const migDir = path.join(root, 'supabase', 'migrations');
for (const f of fs.readdirSync(migDir).filter((x) => x.endsWith('.sql')).sort()) {
  try {
    await db.exec(strip(fs.readFileSync(path.join(migDir, f), 'utf8')));
    console.log(`  migrated  ${f}`);
  } catch (e) {
    console.log(`  MIGRATION FAILED ${f}: ${e.message}`);
    process.exit(1);
  }
}

let failures = 0;
for (const s of suites) {
  const sql = fs.readFileSync(path.join(root, 'supabase', 'tests', s), 'utf8');
  let results;
  try {
    results = await db.exec(sql);
  } catch (e) {
    console.log(`\n${s}\n  ERROR: ${e.message}`);
    failures++;
    try { await db.exec('rollback'); } catch { /* already out */ }
    continue;
  }
  const report = [...results].reverse().find((r) => r.rows?.length && 'result' in r.rows[0]);
  console.log(`\n${s}`);
  if (!report) {
    console.log('  NO CHECKS RAN');
    failures++;
    continue;
  }
  for (const row of report.rows) {
    console.log(`  ${row.result} ${row.check_name}${row.result.trim() === 'ok' ? '' : '   ← ' + row.detail}`);
    if (row.result.trim() !== 'ok') failures++;
  }
}
console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL DATABASE CHECKS PASSED');
process.exit(failures ? 1 : 0);
