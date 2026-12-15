#!/usr/bin/env node
/**
 * Manage API access tokens (run on the server, from the server/ folder, as the service user).
 *
 *   npm run token -- owners
 *       Owner ids that own jobs / folders / files. Records created before access control belong
 *       to "local"; give the person who used the app until now a token for "local".
 *   npm run token -- create --owner local --scope admin --label "Hamza laptop" [--expires-days 90]
 *       Prints the new token ONCE. Only its SHA-256 is stored; it cannot be shown again.
 *   npm run token -- list [--owner local]
 *   npm run token -- revoke <token id>
 *
 * Scopes: read (view and download), write (also create / change / delete / start jobs),
 * admin (also provider switch, mock reset, email registry records, diagnostics).
 */
import 'dotenv/config';
import { loadConfig } from '../src/config.js';
import { openBulkDatabase } from '../src/bulk/db.js';
import { createTokenStore, SCOPES } from '../src/auth.js';

const [cmd, ...rest] = process.argv.slice(2);
const flags = {};
const positional = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) flags[rest[i].slice(2)] = rest[i + 1]?.startsWith('--') || rest[i + 1] === undefined ? true : rest[++i];
  else positional.push(rest[i]);
}

function usage(code = 1) {
  console.log('Usage: npm run token -- owners | create --owner <id> [--scope read|write|admin] [--label text] [--expires-days N] | list [--owner <id>] | revoke <token id>');
  process.exit(code);
}

const config = loadConfig();
const db = openBulkDatabase(config.bulk.dbFile, { busyTimeoutMs: config.bulk.dbBusyTimeoutMs, logger: { error: console.error, warn() {}, info() {} } });
const tokens = createTokenStore(db);

try {
  if (cmd === 'owners') {
    const owners = tokens.owners();
    if (!owners.length) console.log('No jobs, folders or files yet. New data will belong to the owner of the token used.');
    for (const o of owners) console.log(`${o.owner_id}\tjobs=${o.jobs}\tfolders=${o.folders}\tfiles=${o.files}`);
  } else if (cmd === 'create') {
    if (typeof flags.owner !== 'string') usage();
    const scope = typeof flags.scope === 'string' ? flags.scope : 'write';
    if (!SCOPES.includes(scope)) throw new Error(`--scope must be one of ${SCOPES.join(', ')}`);
    let expiresAt = null;
    if (flags['expires-days'] !== undefined) {
      const days = Number(flags['expires-days']);
      if (!Number.isFinite(days) || days <= 0 || days > 3650) throw new Error('--expires-days must be between 1 and 3650');
      expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();
    }
    const known = tokens.owners().some((o) => o.owner_id === flags.owner);
    const { token, record } = tokens.create({ ownerId: flags.owner, scope, label: typeof flags.label === 'string' ? flags.label : null, expiresAt });
    console.log(`Token id:  ${record.id}`);
    console.log(`Owner:     ${record.owner_id}${known ? '' : '  (no existing data for this owner yet)'}`);
    console.log(`Scope:     ${record.scope}`);
    console.log(`Expires:   ${record.expires_at || 'never (revoke it when no longer needed)'}`);
    console.log('');
    console.log('Access token (shown only now; store it in a password manager):');
    console.log(token);
  } else if (cmd === 'list') {
    for (const t of tokens.list({ ownerId: typeof flags.owner === 'string' ? flags.owner : undefined })) {
      const state = t.revoked_at ? `revoked ${t.revoked_at}` : t.expires_at && Date.parse(t.expires_at) <= Date.now() ? `expired ${t.expires_at}` : 'active';
      console.log(`${t.id}\t${t.owner_id}\t${t.scope}\t${state}\tcreated ${t.created_at}\tlast used ${t.last_used_at || 'never'}\t${t.label || ''}`);
    }
  } else if (cmd === 'revoke') {
    if (!positional[0]) usage();
    console.log(tokens.revoke(positional[0]) ? `Revoked ${positional[0]}.` : `No active token ${positional[0]}.`);
  } else {
    usage(cmd ? 1 : 0);
  }
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exitCode = 1;
} finally {
  db.close();
}
