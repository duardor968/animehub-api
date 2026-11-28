import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assessAudits,
  auditCommand,
  main,
  parseAudit,
} from './audit-dependencies.mjs';

const advisory = (severity = 'high', id = 'GHSA-dev-only-test') => ({
  severity,
  module_name: 'test-package',
  title: 'Test advisory',
  url: `https://github.com/advisories/${id}`,
});
function defaultCounts(advisories) {
  const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
  for (const entry of Object.values(advisories)) {
    if (entry && Object.hasOwn(counts, entry.severity)) {
      counts[entry.severity] += 1;
    }
  }
  return counts;
}
function result(
  advisories = {},
  status = 0,
  counts = defaultCounts(advisories),
) {
  return {
    status,
    stdout: JSON.stringify({
      advisories,
      metadata: {
        vulnerabilities: {
          info: 0,
          low: 0,
          moderate: 0,
          high: 0,
          critical: 0,
          ...counts,
        },
      },
    }),
  };
}

test('development-only high findings remain visible but do not block', () => {
  const prod = parseAudit(result(), 'production');
  const full = parseAudit(result({ one: advisory() }, 1), 'all');
  const assessed = assessAudits(prod, full);
  assert.equal(assessed.development.length, 1);
  assert.equal(assessed.blocking.length, 0);
});

test('production high and critical findings block even if a tool incorrectly exits zero', () => {
  for (const severity of ['high', 'critical']) {
    const report = parseAudit(
      result({ one: advisory(severity) }),
      'production',
    );
    assert.equal(assessAudits(report, report).blocking.length, 1);
  }
});

test('production lower-severity findings are visible and non-blocking', () => {
  const report = parseAudit(
    result({ one: advisory('moderate') }),
    'production',
  );
  assert.equal(assessAudits(report, report).blocking.length, 0);
});

test('an advisory present in production and dev is classified as production', () => {
  const report = parseAudit(result({ one: advisory() }, 1), 'production');
  assert.equal(assessAudits(report, report).development.length, 0);
});

test('registry, process and malformed-result failures cannot become informational warnings', () => {
  for (const invalid of [
    { status: null, stdout: '', error: new Error('timeout') },
    { status: 2, stdout: '{}' },
    { status: 1, stdout: 'not JSON' },
    {
      status: 1,
      stdout: JSON.stringify({
        error: { code: 'ERR_PNPM_AUDIT_BAD_RESPONSE' },
      }),
    },
    result({}, 1),
    {
      status: 0,
      stdout: JSON.stringify({
        advisories: {},
        metadata: { vulnerabilities: {} },
      }),
    },
    result({ one: { severity: 'high' } }, 1),
    {
      status: 0,
      stdout: JSON.stringify({
        advisories: {},
        metadata: { vulnerabilities: { high: -1 } },
      }),
    },
  ]) {
    assert.throws(() => parseAudit(invalid, 'audit'));
  }
});

test('pre-existing configured exclusions are disclosed instead of called zero findings', () => {
  const report = parseAudit(result({}, 0, { high: 1 }), 'production');
  assert.equal(report.configuredExclusions, 1);
  assert.equal(report.filteredLowerSeverity, 0);
});

test('lower-severity findings omitted by --audit-level high are not reported as workspace exclusions', () => {
  const report = parseAudit(
    result({}, 0, { info: 1, low: 5, moderate: 6 }),
    'production',
  );
  assert.equal(report.configuredExclusions, 0);
  assert.equal(report.filteredLowerSeverity, 12);
});

test('mixed filtered lower-severity findings and genuine high/critical exclusions are counted separately', () => {
  const report = parseAudit(
    result({ one: advisory('high') }, 1, {
      low: 3,
      moderate: 4,
      high: 2,
      critical: 1,
    }),
    'all dependencies',
  );
  assert.equal(report.configuredExclusions, 2);
  assert.equal(report.filteredLowerSeverity, 7);
});

test('main reports filtered lower-severity counts without emitting a false workspace exclusion warning', () => {
  const lines = [];
  const originalLog = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    const code = main(() => result({}, 0, { low: 2, moderate: 3 }));
    assert.equal(code, 0);
  } finally {
    console.log = originalLog;
  }
  assert.ok(
    lines.some((line) =>
      line.includes('5 lower-severity omitted by --audit-level high'),
    ),
  );
  assert.ok(
    !lines.some((line) => line.includes('pre-existing configured exclusion')),
  );
});

test('main warns only for genuine high/critical workspace exclusions when mixed with lower-severity findings', () => {
  const lines = [];
  const originalLog = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    const code = main((production) =>
      production
        ? result({}, 0, { low: 2, moderate: 3 })
        : result({}, 0, { low: 2, moderate: 3, high: 1 }),
    );
    assert.equal(code, 0);
  } finally {
    console.log = originalLog;
  }
  assert.ok(
    lines.some((line) =>
      line.includes(
        'all dependencies: 1 pre-existing configured exclusion(s) remain in pnpm-workspace.yaml.',
      ),
    ),
  );
  assert.ok(
    !lines.some((line) =>
      line.includes('production: 1 pre-existing configured exclusion'),
    ),
  );
});

test('the audit runs pnpm natively or through Node.js depending on its entry point', () => {
  assert.deepEqual(auditCommand('/pnpm/12/pnpm-native', true, '/node'), {
    command: '/pnpm/12/pnpm-native',
    args: ['audit', '--prod', '--audit-level', 'high', '--json'],
  });
  assert.deepEqual(auditCommand('/pnpm/11/bin/pnpm.mjs', false, '/node'), {
    command: '/node',
    args: ['/pnpm/11/bin/pnpm.mjs', 'audit', '--audit-level', 'high', '--json'],
  });
});
