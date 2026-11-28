'use strict';

/**
 * Docs index integrity (Refs #220).
 * - docs/README.md and docs/AGENT_CONTEXT_INDEX.md link the July 6 UAT and
 *   audit documents and the agent entry point.
 * - Every relative link in those two files resolves to a file in the repo.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const docsDir = path.resolve(__dirname, '../../docs');
const read = (name) => fs.readFileSync(path.join(docsDir, name), 'utf8');

const REQUIRED = [
  'uat/JULY_6_PRODUCTION_UAT_CHECKLIST.md',
  'audit/JULY_6_DOCS_TO_CODE_CONFORMANCE_AUDIT.md',
  'release/JULY_6_CONTROLLED_PRODUCTION_UAT_PLAN.md',
  'release/STAGING_ENVIRONMENT_AUDIT.md',
];

function relativeLinks(markdown) {
  return [...markdown.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((m) => m[1])
    .filter((href) => !/^(https?:|mailto:|#)/.test(href))
    .map((href) => href.split('#')[0]);
}

test('agent context index exists and README points agents to it', () => {
  assert.ok(fs.existsSync(path.join(docsDir, 'AGENT_CONTEXT_INDEX.md')));
  assert.match(read('README.md'), /\]\(AGENT_CONTEXT_INDEX\.md\)/);
});

test('README and the agent index link every July 6 UAT/audit document', () => {
  for (const file of ['README.md', 'AGENT_CONTEXT_INDEX.md']) {
    const links = relativeLinks(read(file));
    for (const doc of REQUIRED) assert.ok(links.includes(doc), `${file} must link ${doc}`);
  }
});

test('every relative link in README and the agent index resolves', () => {
  for (const file of ['README.md', 'AGENT_CONTEXT_INDEX.md']) {
    const missing = relativeLinks(read(file)).filter((href) => !fs.existsSync(path.resolve(docsDir, href)));
    assert.deepEqual(missing, [], `${file} has broken links`);
  }
});
