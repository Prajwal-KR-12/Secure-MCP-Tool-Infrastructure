import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { Database } from '../src/db.js';
import { migrate, openDatabase } from '../src/db.js';
import { hashToken } from '../src/security.js';

export async function seed(db: Database) {
  const tokens: Record<string, string> = {};
  for (const org of ['alpha', 'beta']) {
    await db.query('INSERT INTO organizations (id,name) VALUES ($1,$2) ON CONFLICT DO NOTHING', [org, `${org} support`]);
    await db.query('INSERT INTO accounts (id,organization_id,name,email) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [`acct_${org}`, org, `${org} customer`, `customer@${org}.example`]);
    for (const role of ['analyst', 'operator', 'administrator']) {
      const userId = `${org}_${role}`;
      await db.query('INSERT INTO users (id,organization_id,role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [userId, org, role]);
      const token = randomBytes(32).toString('hex');
      await db.query('UPDATE tokens SET revoked = true WHERE user_id = $1', [userId]);
      await db.query(`INSERT INTO tokens (hash,user_id,expires_at) VALUES ($1,$2,now() + interval '1 day')`, [hashToken(token), userId]);
      tokens[userId] = token;
      if (role === 'analyst') tokens[org] = token; // Preserve the original account demo token names.
    }
    await db.query(`INSERT INTO tickets (id,organization_id,account_id,title,description,created_by)
      VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
    [`ticket_${org}_sample`, org, `acct_${org}`, 'Cannot log in', 'Customer sees an error when signing in.', `${org}_operator`]);
  }
  return tokens;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const db = await openDatabase();
  try { await migrate(db); console.log('Local demo credentials (expire in 24 hours):'); console.log(await seed(db)); }
  finally { await db.close(); }
}
