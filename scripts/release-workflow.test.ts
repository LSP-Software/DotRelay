import { describe, expect, test } from "bun:test";
import { join } from "node:path";

type Step = Readonly<{ run?: string; uses?: string; name?: string }>;
type Job = Readonly<{
  needs?: string | readonly string[];
  permissions?: Readonly<Record<string, string>>;
  environment?: string;
  uses?: string;
  steps?: readonly Step[];
}>;
type Workflow = Readonly<{
  permissions?: Readonly<Record<string, string>>;
  jobs: Readonly<Record<string, Job>>;
}>;

const root = join(import.meta.dir, "..");
const release = Bun.YAML.parse(
  await Bun.file(join(root, ".github/workflows/release.yml")).text(),
) as Workflow;

const ci = Bun.YAML.parse(
  await Bun.file(join(root, ".github/workflows/ci.yml")).text(),
) as Workflow;

const runs = (job: Job | undefined): string =>
  (job?.steps ?? []).map((step) => step.run ?? "").join("\n");

const needs = (job: Job | undefined): readonly string[] =>
  job?.needs === undefined
    ? []
    : typeof job.needs === "string"
      ? [job.needs]
      : job.needs;

const privileged = (job: Job): boolean =>
  Object.entries(job.permissions ?? release.permissions ?? {}).some(
    ([, access]) => access === "write",
  ) || job.environment !== undefined;

describe("release workflow", () => {
  test("the verify job audits dependencies", () => {
    expect(runs(release.jobs.verify)).toContain("bun run security:audit");
  });

  test("the verify job creates the shadow database before verify", () => {
    const steps = runs(release.jobs.verify);
    const shadow = steps.indexOf("bun scripts/create-shadow-database.ts");
    expect(shadow).toBeGreaterThan(-1);
    expect(shadow).toBeLessThan(steps.indexOf("bun run verify"));
  });

  // The release only runs on tags, so a step missing here is found by the
  // first tag rather than by CI. Keep the full-stack e2e job identical.
  test("the full-stack e2e job runs the same commands as CI's", () => {
    expect(runs(release.jobs["e2e-full"])).toBe(runs(ci.jobs["e2e-full"]));
  });

  test("no job that can publish or holds secrets runs the built CLI", () => {
    for (const [name, job] of Object.entries(release.jobs)) {
      if (!privileged(job)) continue;
      expect({ name, runs: runs(job) }).not.toMatchObject({
        runs: expect.stringMatching(/test-cli-package|cli-package-probes/),
      });
    }
  });

  test("an unprivileged job smoke-tests the packaged binaries before publish", () => {
    const smoke = release.jobs["smoke-cli-package"];
    expect(smoke).toBeDefined();
    expect(privileged(smoke as Job)).toBe(false);
    expect(runs(smoke)).toContain("bun scripts/test-cli-package.ts");
    expect(needs(smoke)).toContain("build-cli");
    expect(needs(release.jobs.release)).toContain("smoke-cli-package");
  });

  // GitHub asks for approval once per job, so a second job in the environment
  // is a second approval, and a release that can stop half way.
  test("a release has exactly one approval", () => {
    const gated = Object.entries(release.jobs).filter(
      ([, job]) => job.environment !== undefined || job.uses !== undefined,
    );
    expect(gated.map(([name]) => name)).toEqual(["release"]);
    expect(release.jobs.release?.environment).toBe("security-review");
    expect([...needs(release.jobs.release)].sort()).toEqual([
      "build-cli",
      "build-images",
      "smoke-cli-package",
    ]);
  });

  test("every target is checked, then production deploys before npm publishes", () => {
    const steps = runs(release.jobs.release);
    const order = [
      'test "$SECURITY_REVIEW_APPROVED_SHA" = "$GITHUB_SHA"',
      "bun scripts/publish-cli.ts --check",
      "bash scripts/deploy-hosted.sh check",
      "bash scripts/deploy-hosted.sh deploy",
      "skopeo copy",
      "bun scripts/publish-cli.ts\n",
      "gh release edit",
    ].map((command) => steps.indexOf(command));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((left, right) => left - right));
  });
});
