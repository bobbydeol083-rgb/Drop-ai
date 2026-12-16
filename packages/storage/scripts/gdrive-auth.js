#!/usr/bin/env node
// Drop AI — Google Drive one-time OAuth consent helper.
// Copyright by Dork Industry.
//
// Run ONCE on the machine whose Google Drive will hold the assets (the
// boss's machine):
//
//   node packages/storage/scripts/gdrive-auth.js \
//     --client-id <OAUTH_CLIENT_ID> \
//     --client-secret <OAUTH_CLIENT_SECRET> \
//     [--data-dir <DROP_AI_DATA_DIR>] [--port 53682]
//
// What it does:
//   1. Prints a Google consent URL (drive.readonly scope, offline access).
//   2. Listens on http://127.0.0.1:<port>/callback for the OAuth redirect.
//   3. Exchanges the authorization code for a refresh token.
//   4. Writes clientId/clientSecret/refreshToken into
//      <dataDir>/storage/storage.json with 0600 permissions.
//
// After this, the launcher mints short-lived access tokens from the refresh
// token automatically — no further logins unless the token is revoked.
//
// Node builtins only (no npm dependencies).

import http from 'node:http';
import { URL, URLSearchParams } from 'node:url';
import { writeStorageConfig } from '../config.js';
import { DRIVE_TOKEN_URL, DRIVE_READONLY_SCOPE } from '../backends.js';

const DEFAULT_PORT = 53682;

function usage() {
  console.log(
    'Usage: node packages/storage/scripts/gdrive-auth.js --client-id <id> --client-secret <secret> [--data-dir <dir>] [--port <n>]\n' +
      '\nSee docs/STORAGE.md for the full setup walkthrough (creating the OAuth client).'
  );
}

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  if (i === -1 || i + 1 >= process.argv.length) return fallback;
  return process.argv[i + 1];
}

async function main() {
  const clientId = arg('--client-id');
  const clientSecret = arg('--client-secret');
  const dataDir = arg('--data-dir', process.env.DORK_DROP_AI_DATA_DIR || undefined);
  const port = Number(arg('--port', String(DEFAULT_PORT)));
  if (!clientId || !clientSecret) {
    usage();
    process.exitCode = 2;
    return;
  }

  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const authUrl =
    'https://accounts.google.com/o/oauth2/v2/auth?' +
    new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: DRIVE_READONLY_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
    }).toString();

  console.log('\n1) Open this URL in your browser (sign in with the Google account whose');
  console.log('   Drive holds the Drop AI assets) and approve read-only Drive access:\n');
  console.log(`   ${authUrl}\n`);
  console.log(`2) Waiting for the OAuth redirect on ${redirectUri} …\n`);

  const code = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, `http://127.0.0.1:${port}`);
      if (u.pathname !== '/callback') {
        res.writeHead(404).end('not found');
        return;
      }
      const errParam = u.searchParams.get('error');
      const authCode = u.searchParams.get('code');
      if (errParam || !authCode) {
        res.writeHead(200, { 'content-type': 'text/plain' }).end(
          'Authorization failed — you can close this tab and retry.'
        );
        server.close();
        reject(new Error(`OAuth authorization failed: ${errParam || 'no code returned'}`));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' }).end(
        'Drop AI is authorized — you can close this tab.'
      );
      server.close();
      resolve(authCode);
    });
    server.on('error', reject);
    server.listen(port, '127.0.0.1');
  });

  console.log('3) Exchanging the authorization code for a refresh token …');
  // NOTE: token endpoint is HTTPS — use a minimal https POST here.
  const { default: https } = await import('node:https');
  const tokenRes = await new Promise((resolve, reject) => {
    const params = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }).toString();
    const req = https.request(
      DRIVE_TOKEN_URL,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': Buffer.byteLength(params),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') })
        );
      }
    );
    req.on('error', reject);
    req.end(params);
  });

  if (tokenRes.status !== 200) {
    throw new Error(`token exchange failed (HTTP ${tokenRes.status}): ${tokenRes.text.slice(0, 300)}`);
  }
  const tokens = JSON.parse(tokenRes.text);
  if (!tokens.refresh_token) {
    throw new Error(
      'Google did not return a refresh_token (this happens when the account already granted ' +
        'access without prompt=consent). Revoke Drop AI at https://myaccount.google.com/permissions ' +
        'and re-run this script.'
    );
  }

  const written = writeStorageConfig(
    { dataDir },
    {
      backend: 'gdrive',
      gdrive: { clientId, clientSecret, refreshToken: tokens.refresh_token },
    }
  );
  console.log(`\nDone. Credentials stored (0600) at:\n   ${written}`);
  console.log('The launcher will now download Drive assets on demand. See docs/STORAGE.md.');
}

main().catch((err) => {
  console.error(`\nERROR: ${err.message}`);
  process.exitCode = 1;
});
