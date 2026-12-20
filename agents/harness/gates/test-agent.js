const { z } = require('zod');
const { POLICY, MAX_AGE, digest, authorized, allowsException } = require('./policy');

const required = ['typecheck', 'build', 'lint', 'agents', 'unit', 'postgres', 'redis'];
const targetSchema = z.object({
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  buildId: z.string().trim().min(1),
  artifactDigest: z.string().regex(/^[a-f0-9]{64}$/),
  environment: z.string().trim().min(1),
  policyVersion: z.literal(POLICY),
}).strict();

const check = z.object({
  name: z.string().trim().min(1),
  status: z.enum(['passed', 'failed', 'skipped']),
  total: z.number().int().positive(),
  failed: z.number().int().nonnegative(),
  skipped: z.literal(0),
}).strict().refine(c => c.failed <= c.total && c.status === (c.failed ? 'failed' : 'passed') &&
  (!required.slice(0, 3).includes(c.name) || c.total === 1));

const reportSchema = targetSchema.extend({
  completedAt: z.string().datetime(),
  checks: z.array(check).min(required.length),
}).strict().refine(r => {
  const names = new Set(r.checks.map(c => c.name));
  return names.size === r.checks.length && required.every(n => names.has(n));
});

// Build the payload only. Signing belongs to the trusted CI issuer and is
// intentionally not available in dev_sync, deploy-hook or a request body.
function testEvidence(report, actor) {
  const checks = reportSchema.parse(report);
  const issuedAt = new Date().toISOString();
  const completed = Date.parse(checks.completedAt);
  if (completed > Date.now() || completed + MAX_AGE <= Date.now()) throw new Error('Stale test evidence');
  return {
    kind: 'test', role: 'test-agent', actor, policyVersion: POLICY, report: checks, issuedAt,
    expiresAt: new Date(completed + MAX_AGE).toISOString(),
  };
}

function reviewBuild(request, expected, trust) {
  const entry = targetSchema.safeParse(expected);
  const target = entry.success ? entry.data : null;
  const key = digest(['reload', target]);
  const original = request?.test;
  const evidenceDigest = digest(original?.payload ?? null);
  const decision = { kind: 'reload', key, target, evidenceDigest, policyVersion: POLICY };
  if (!entry.success) return { ...decision, reason: 'invalid_release_target' };
  if (!authorized(original, 'test-agent', 'test_result', trust) || original.payload.kind !== 'test') {
    return { ...decision, reason: 'missing_or_invalid_test_permit' };
  }
  const parsed = reportSchema.safeParse(original.payload.report);
  if (!parsed.success) return { ...decision, reason: 'invalid_or_incomplete_report' };
  const { completedAt, checks, ...subject } = parsed.data;
  const completed = Date.parse(completedAt);
  if (completed > Date.parse(original.payload.issuedAt) || completed + MAX_AGE <= Date.now() ||
      digest(subject) !== digest(target)) return { ...decision, reason: 'stale_or_mismatched_report' };

  const failures = checks.filter(c => c.failed > 0).map(c => c.name).sort();
  const deadline = Math.min(completed + MAX_AGE, Date.parse(original.payload.expiresAt));
  const review = { ...decision, original, failures, deadline };
  if (!failures.length) return review;
  const exception = request.exception;
  if (!allowsException(exception, 'dev-commander', 'reload', key, evidenceDigest, failures, trust) ||
      Date.parse(exception.payload.issuedAt) < Date.parse(original.payload.issuedAt)) {
    return { ...review, reason: 'test_failed' };
  }
  return { ...review, exception, deadline: Math.min(deadline, Date.parse(exception.payload.expiresAt)) };
}

module.exports = { reviewBuild, testEvidence };
