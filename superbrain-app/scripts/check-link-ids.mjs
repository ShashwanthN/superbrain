#!/usr/bin/env node
/**
 * Checks the phone's parseLink (src/services/linkId.ts) against the shared
 * link-ID cases generated from the server's validate_link.
 *
 * Compiles linkId.ts with the project's own TypeScript into a temp directory,
 * runs parseLink over every case, and compares shortcode, url and contentType.
 * Cases marked "private": true are invalid on the server only because the
 * address is private; the phone does not block private addresses, so those
 * cases are skipped and counted separately.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(appDir, '..');
const casesPath = path.join(repoRoot, 'shared', 'link_ids.json');

const { cases } = JSON.parse(fs.readFileSync(casesPath, 'utf8'));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'superbrain-link-ids-'));
let exitCode = 0;

try {
  const tsc = path.join(appDir, 'node_modules', 'typescript', 'bin', 'tsc');
  const src = path.join(appDir, 'src', 'services', 'linkId.ts');
  const compile = spawnSync(
    process.execPath,
    [
      tsc,
      src,
      '--outDir',
      tmpDir,
      '--module',
      'commonjs',
      '--target',
      'es2020',
      '--skipLibCheck',
      '--esModuleInterop',
    ],
    { encoding: 'utf8' },
  );

  if (compile.error) {
    throw compile.error;
  }
  if (compile.status !== 0) {
    process.stderr.write(compile.stdout || '');
    process.stderr.write(compile.stderr || '');
    throw new Error(`tsc exited with status ${compile.status}`);
  }

  const compiled = path.join(tmpDir, 'linkId.js');
  if (!fs.existsSync(compiled)) {
    throw new Error(`Compiled output not found at ${compiled}`);
  }
  const require = createRequire(import.meta.url);
  const { parseLink } = require(compiled);

  let compared = 0;
  let skippedPrivate = 0;
  let mismatches = 0;

  for (const c of cases) {
    if (c.private) {
      skippedPrivate += 1;
      continue;
    }
    compared += 1;
    const got = parseLink(c.input);
    const diffs = [];
    if (got.shortcode !== c.link_id) {
      diffs.push(`shortcode: expected ${JSON.stringify(c.link_id)}, got ${JSON.stringify(got.shortcode)}`);
    }
    if (got.url !== c.url) {
      diffs.push(`url: expected ${JSON.stringify(c.url)}, got ${JSON.stringify(got.url)}`);
    }
    if (got.contentType !== c.content_type) {
      diffs.push(`contentType: expected ${JSON.stringify(c.content_type)}, got ${JSON.stringify(got.contentType)}`);
    }
    if (diffs.length > 0) {
      mismatches += 1;
      console.log(`MISMATCH input=${JSON.stringify(c.input)}`);
      for (const d of diffs) console.log(`  ${d}`);
    }
  }

  console.log(
    `link-id check: ${cases.length} cases, ${compared} compared, ${skippedPrivate} private skipped, ${mismatches} mismatch${mismatches === 1 ? '' : 'es'}`,
  );
  if (mismatches > 0) exitCode = 1;
} catch (err) {
  console.error(`check-link-ids failed: ${err.message}`);
  exitCode = 1;
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

process.exit(exitCode);
