/**
 * CI step (pull requests only): this tool's `embeddedIpv4s` must be identical to the other tool's, and
 * src/helperDrift.ts itself byte-identical to the other tool's copy. The rules
 * (`main`, or the pull request's branch of the same name for a paired change) and the fetch (contents API, time
 * limit, retries) are in src/helperDrift.ts, where they are tested; this file only wires them up.
 *
 * Run: npm run check:helper-drift (GITHUB_TOKEN, if set, is sent; GITHUB_HEAD_REF names the paired branch)
 */
import { readFileSync } from 'node:fs';
import { checkHelperDrift, githubSource } from '../src/helperDrift.js';

const LOCAL_FILE = 'src/ssrfGuard.ts';
const OTHER_REPO = 'amalitlab/amatool-webfetch';
const OTHER_FILE = 'src/guard.ts';
const MODULE_FILE = 'src/helperDrift.ts'; // the same path in both tools
const token = process.env.GITHUB_TOKEN;

const { ok, message } = await checkHelperDrift({
  local: readFileSync(LOCAL_FILE, 'utf8'),
  otherRepo: OTHER_REPO,
  otherPath: OTHER_FILE,
  headBranch: process.env.GITHUB_HEAD_REF,
  otherSource: githubSource({ repo: OTHER_REPO, path: OTHER_FILE, token }),
  sameFiles: [
    {
      local: readFileSync(MODULE_FILE, 'utf8'),
      otherPath: MODULE_FILE,
      otherSource: githubSource({ repo: OTHER_REPO, path: MODULE_FILE, token }),
    },
  ],
});
if (ok) console.log(message);
else console.error(`${LOCAL_FILE}: ${message}`);
process.exit(ok ? 0 : 1);
