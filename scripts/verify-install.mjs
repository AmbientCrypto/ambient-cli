import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(
  execFileSync(process.execPath, [join(root, "scripts/npm-package-json.mjs")], {
    encoding: "utf8",
  }),
);
const tarball = join(root, "dist-pack", `${pkg.name}-${pkg.version}.tgz`);
const tarballBytes = readFileSync(tarball);
const tarballSha256 = createHash("sha256").update(tarballBytes).digest("hex");
const tarballShasum = createHash("sha1").update(tarballBytes).digest("hex");
const tarballIntegrity = `sha512-${createHash("sha512").update(tarballBytes).digest("base64")}`;
const scratch = mkdtempSync(join(tmpdir(), "ambient-install-"));
const env = {
  ...process.env,
  NODE_PATH: "",
  AMBIENT_NO_UPDATE_CHECK: "1",
  AMB_HOME: join(scratch, "private"),
  XDG_CONFIG_HOME: join(scratch, "config"),
  XDG_CACHE_HOME: join(scratch, "cache"),
  npm_config_cache: join(scratch, "npm-cache"),
};
const npm = (args) =>
  execFileAsync(process.platform === "win32" ? "npm.cmd" : "npm", args, {
    cwd: scratch,
    env,
    timeout: 120_000,
    maxBuffer: 10 * 1024 * 1024,
    shell: process.platform === "win32",
  });
const upstreamRegistry = (process.env.npm_config_registry || "https://registry.npmjs.org").replace(
  /\/+$/,
  "",
);

// npm ignores npm-shrinkwrap.json inside direct `file:` tarballs because pacote strips `_`-prefixed
// fields and only registry packuments carry `_hasShrinkwrap: true` (set by the registry on publish).
// Serve the packed tarball through an ephemeral loopback registry so verification exercises the real
// published install path and enforces the bundled shrinkwrap even after upstream transitive releases.
async function startRegistry() {
  const tarballPath = "/__verify__/tarball.tgz";
  let servedTarball = 0;
  const server = createServer((req, res) => {
    const rawUrl = req.url ?? "/";
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(rawUrl, "http://127.0.0.1").pathname);
    } catch {
      res.writeHead(400);
      res.end("Bad Request");
      return;
    }
    if (pathname === `/${pkg.name}`) {
      const { port } = server.address();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          name: pkg.name,
          "dist-tags": { latest: pkg.version },
          versions: {
            [pkg.version]: {
              ...pkg,
              _id: `${pkg.name}@${pkg.version}`,
              _hasShrinkwrap: true,
              dist: {
                shasum: tarballShasum,
                integrity: tarballIntegrity,
                tarball: `http://127.0.0.1:${port}${tarballPath}`,
              },
            },
          },
        }),
      );
      return;
    }
    if (pathname === tarballPath) {
      servedTarball += 1;
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": tarballBytes.length,
      });
      res.end(tarballBytes);
      return;
    }
    if (rawUrl.startsWith("/") && !rawUrl.startsWith("//")) {
      res.writeHead(302, { location: `${upstreamRegistry}${rawUrl}` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end("Not Found");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    getServedTarballCount: () => servedTarball,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}
function check(prefix) {
  const installed = join(
    prefix,
    process.platform === "win32" ? "node_modules" : "lib/node_modules",
    pkg.name,
  );
  const entry = join(installed, "dist/amb.js");
  const run = (args) =>
    execFileSync(process.execPath, [entry, ...args], {
      cwd: scratch,
      env,
      encoding: "utf8",
      timeout: 20_000,
    });
  if (run(["--version"]).trim() !== `ambient ${pkg.version}`)
    throw new Error("Installed version drift");
  const health = run(["doctor", "--offline"]);
  if (!health.includes("ink@8.0.0") || !health.includes("built-in tools"))
    throw new Error(`Runtime smoke failed: ${health}`);
  run(["--help"]);
  const probe = join(scratch, "probe.mjs");
  writeFileSync(
    probe,
    `import {createRequire} from 'node:module'; import {pathToFileURL} from 'node:url'; import {Writable} from 'node:stream';
    const require = createRequire(${JSON.stringify(entry)});
    const load = (name) => import(pathToFileURL(require.resolve(name)).href);
    const ink = await load('ink'); const React = await load('react');
    const yaml = await load('yaml'); if (yaml.parse('test: true').test !== true) throw Error('yaml');
    const pdf = await load('unpdf'); if (typeof pdf.extractText !== 'function') throw Error('unpdf');
    const undici = await load('undici'); const agent = new undici.Agent(); await agent.close();
    const spawn = (await load('cross-spawn')).default; const result = spawn.sync(process.execPath, ['-e', 'process.stdout.write("ok")']); if (result.stdout.toString() !== 'ok') throw Error('cross-spawn');
    let output = ''; const stdout = new Writable({write(chunk, encoding, done) {output = (output + chunk.toString()).slice(-4096); done();}});
    const view = ink.render(React.createElement(ink.Text, {}, 'packaged TUI ready'), {stdout, patchConsole: false, exitOnCtrlC: false});
    view.unmount(); if (!output.includes('packaged TUI ready')) throw Error('TUI');
  `,
  );
  execFileSync(process.execPath, [probe], { cwd: scratch, env, stdio: "pipe", timeout: 20_000 });
  const lock = JSON.parse(readFileSync(join(installed, "npm-shrinkwrap.json"), "utf8"));
  if (lock.packages["node_modules/ink"].version !== "8.0.0")
    throw new Error("Release lock was lost");
  for (const [path, locked] of Object.entries(lock.packages)) {
    if (!path) continue;
    const actual = JSON.parse(readFileSync(join(installed, path, "package.json"), "utf8"));
    if (actual.version !== locked.version)
      throw new Error(`Installed dependency drift: ${path} ${actual.version} != ${locked.version}`);
  }
}
const registry = await startRegistry();
try {
  for (const kind of ["fresh", "upgrade"]) {
    const prefix = join(scratch, kind);
    if (kind === "upgrade")
      await npm([
        "install",
        "--global",
        "--prefix",
        prefix,
        `${pkg.name}@1.0.4`,
        "--no-audit",
        "--no-fund",
      ]);
    await npm([
      "install",
      "--global",
      "--prefix",
      prefix,
      `${pkg.name}@${pkg.version}`,
      `--registry=${registry.url}`,
      "--no-audit",
      "--no-fund",
    ]);
    check(prefix);
    process.stdout.write(
      `Verified ${kind}: ${pkg.version}, locked dependencies, TUI and lazy tools\n`,
    );
  }
  if (registry.getServedTarballCount() < 1)
    throw new Error("Packed tarball was not fetched from the verification registry");
  writeFileSync(
    join(root, "dist-pack", `${pkg.name}-${pkg.version}.verified.json`),
    `${JSON.stringify({ version: pkg.version, sha256: tarballSha256, node: process.version })}\n`,
  );
} finally {
  await registry.close();
  rmSync(scratch, { recursive: true, force: true });
}
