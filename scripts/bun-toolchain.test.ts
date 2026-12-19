import { describe, expect, test } from "bun:test";
import { join } from "node:path";

type Asset = Readonly<{
  name: string;
  version: string;
  url: string;
  integrity: string;
}>;
type Toolchain = Readonly<{
  revision: string;
  commit: string;
  assets: readonly Asset[];
}>;

const root = join(import.meta.dir, "..");
const read = (path: string) => Bun.file(join(root, path)).text();
const lock = JSON.parse(await read("ops/bun-toolchain.json")) as Toolchain;
const runtimeVersion = lock.revision.slice(0, lock.revision.indexOf("+"));

// Everything that runs DotRelay (the API image, the web build, the compiled
// CLI, the test suites, `bun fmt` and `bun lint`) uses one stable Bun release.
describe("pinned Bun toolchains", () => {
  test("the runtime toolchain is a stable release", () => {
    expect(lock.revision).toMatch(/^\d+\.\d+\.\d+\+[0-9a-f]{9}$/);
    expect(lock.revision).not.toContain("canary");
    expect(lock.commit.startsWith(lock.revision.split("+")[1] ?? "-")).toBe(
      true,
    );
    for (const asset of lock.assets) {
      expect(asset.version).toBe(runtimeVersion);
      expect(asset.url).toStartWith("https://registry.npmjs.org/@oven/");
      expect(asset.integrity).toStartWith("sha512-");
    }
    expect(lock.assets.map((asset) => asset.name).sort()).toEqual([
      "@oven/bun-darwin-aarch64",
      "@oven/bun-darwin-x64",
      "@oven/bun-linux-aarch64",
      "@oven/bun-linux-x64",
      "@oven/bun-windows-x64",
    ]);
  });

  test("lint runs the stable built-in, with no separate toolchain", async () => {
    expect(Object.keys(lock)).not.toContain("lint");
    for (const path of [
      "package.json",
      "apps/api/package.json",
      "apps/cli/package.json",
      "apps/web/package.json",
      "packages/client/package.json",
      "packages/contracts/package.json",
      "packages/database/package.json",
    ]) {
      const manifest = JSON.parse(await read(path)) as {
        scripts: Record<string, string>;
      };
      // Without --no-script, `bun lint` would run this same script again.
      expect(manifest.scripts.lint).toBe("bun lint --no-script");
    }
  });

  test("the API and web images build and run on the runtime toolchain", async () => {
    for (const path of ["apps/api/Dockerfile", "apps/web/Dockerfile"]) {
      const dockerfile = await read(path);
      expect(dockerfile).not.toContain("canary");
      expect(dockerfile).toContain(`"$(bun --revision)" = "${lock.revision}"`);
      expect(dockerfile).toContain(`oven/bun:${runtimeVersion}@sha256:`);
    }
  });

  test("the API bundle reads NODE_ENV at run time", async () => {
    // Since Bun 1.5, `bun build` defaults to production and inlines
    // NODE_ENV, which would fold the database client's production check
    // into the bundle. The define keeps it a run-time read.
    const api = JSON.parse(await read("apps/api/package.json")) as {
      scripts: Record<string, string>;
    };
    expect(api.scripts.build).toContain(
      "--define process.env.NODE_ENV=process.env.NODE_ENV",
    );
  });

  test("hosted builds, the package manager pin and the runtime matrix agree", async () => {
    const railpack = JSON.parse(await read("railpack.json")) as {
      packages: { bun: string };
    };
    expect(railpack.packages.bun).toBe(runtimeVersion);
    const manifest = JSON.parse(await read("package.json")) as {
      packageManager: string;
      devDependencies: Record<string, string>;
    };
    expect(manifest.packageManager).toBe(`bun@${runtimeVersion}`);
    // bun-types is released in step with Bun; keep the types on the runtime.
    expect(manifest.devDependencies["bun-types"]).toBe(runtimeVersion);
    for (const path of [
      ".github/workflows/ci.yml",
      ".github/workflows/release.yml",
    ])
      expect(await read(path)).toContain(`BUN_VERSION: ${lock.commit}`);
    expect(await read("docs/wiki/crypto.md")).toContain(
      `Bun \`${runtimeVersion}\``,
    );
  });
});
