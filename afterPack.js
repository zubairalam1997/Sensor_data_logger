// electron-builder's own node_modules dependency-tree walker has a known
// gap with "diamond" dependencies (same package name needed at two different
// nesting depths) and silently drops files that are still required at
// runtime (see the call-bind-apply-helpers bug this worked around before).
//
// On top of that, a plain-files portable build means thousands of loose
// files get self-extracted into %TEMP% on every first launch — slow, and on
// a machine with no history of those exact files, antivirus / SmartScreen
// is more likely to flag or quietly quarantine some of them mid-extraction,
// which looks exactly like "missing library" errors on a fresh computer.
//
// Fix: build our own known-good app.asar (one single archive file instead
// of ~8000 loose files) from the real node_modules that `npm start` already
// uses successfully, trimmed of dev-only bulk and non-Windows native
// binaries, with only the actual .node files left unpacked on disk (asar
// can't dlopen a native addon directly from inside the archive).
const fs = require("fs");
const path = require("path");
const os = require("os");
const asar = require("@electron/asar");

const EXCLUDE_TOP_LEVEL = new Set(["electron", "electron-builder", ".bin"]);

const SKIP_DIR_NAMES = new Set([
  "test", "tests", "__tests__", ".github", ".git",
  "example", "examples", "coverage", ".nyc_output", "benchmark", "benchmarks",
]);
const SKIP_FILE_PATTERNS = [
  /\.d\.ts$/, /\.(js|cjs|mjs)\.map$/, /\.md$/i, /\.markdown$/i,
  /^LICENSE/i, /^CHANGELOG/i, /^\.nycrc/, /^\.eslintrc/, /^\.npmignore$/,
  /^\.editorconfig$/, /^tsconfig.*\.json$/, /^\.travis\.yml$/,
  /^\.flowconfig$/, /^\.prettierrc/,
];

// modbus-serial's native dependency ships prebuilt binaries for every OS/arch;
// only win32-x64 (electron-builder's default win target) can ever run here.
function isForeignPrebuild(relPath) {
  const parts = relPath.split(path.sep);
  const idx = parts.indexOf("prebuilds");
  if (idx === -1) return false;
  const platformDir = parts[idx + 1];
  return platformDir !== undefined && platformDir !== "win32-x64";
}

function makeNodeModulesFilter(srcNodeModules) {
  return function shouldCopy(srcPath) {
    const rel = path.relative(srcNodeModules, srcPath);
    if (rel === "") return true;
    const base = path.basename(srcPath);
    if (SKIP_DIR_NAMES.has(base)) return false;
    if (isForeignPrebuild(rel)) return false;
    for (const pattern of SKIP_FILE_PATTERNS) {
      if (pattern.test(base)) return false;
    }
    return true;
  };
}

exports.default = async function (context) {
  const projectRoot = __dirname;
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "modbus-dashboard-asar-"));

  try {
    for (const entry of ["main.js", "preload.js", "database", "renderer", "sensors.json", "settings.json", "package.json"]) {
      fs.cpSync(path.join(projectRoot, entry), path.join(stagingDir, entry), { recursive: true });
    }

    const srcNodeModules = path.join(projectRoot, "node_modules");
    const destNodeModules = path.join(stagingDir, "node_modules");
    fs.mkdirSync(destNodeModules, { recursive: true });
    const filter = makeNodeModulesFilter(srcNodeModules);

    for (const entry of fs.readdirSync(srcNodeModules)) {
      if (EXCLUDE_TOP_LEVEL.has(entry)) continue;
      fs.cpSync(path.join(srcNodeModules, entry), path.join(destNodeModules, entry), {
        recursive: true,
        filter,
      });
    }

    const resourcesDir = path.join(context.appOutDir, "resources");
    const destAsar = path.join(resourcesDir, "app.asar");
    const destAsarUnpacked = path.join(resourcesDir, "app.asar.unpacked");
    const plainAppDir = path.join(resourcesDir, "app");

    fs.rmSync(destAsar, { force: true });
    fs.rmSync(destAsarUnpacked, { recursive: true, force: true });
    fs.rmSync(plainAppDir, { recursive: true, force: true });

    await asar.createPackageWithOptions(stagingDir, destAsar, { unpack: "*.node" });
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
};
