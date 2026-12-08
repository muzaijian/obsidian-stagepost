#!/usr/bin/env node
/**
 * Bump the version in the three places Obsidian reads, then commit, tag and push.
 * Pushing the tag triggers .github/workflows/release.yml, which builds the bundle
 * and attaches main.js / manifest.json / styles.css to the GitHub release.
 *
 *   node scripts/release.mjs patch
 *   node scripts/release.mjs minor
 *   node scripts/release.mjs 0.2.3
 */
import { readFileSync, writeFileSync } from "fs";
import { execSync } from "child_process";

const input = process.argv[2];
if (!input) {
  console.error("usage: node scripts/release.mjs <patch|minor|major|x.y.z>");
  process.exit(1);
}

const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const write = (file, data) => writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);

const pkg = read("package.json");
const manifest = read("manifest.json");
const versions = read("versions.json");

const [major, minor, patch] = manifest.version.split(".").map(Number);
const byKeyword = {
  patch: `${major}.${minor}.${patch + 1}`,
  minor: `${major}.${minor + 1}.0`,
  major: `${major + 1}.0.0`,
};

const next = byKeyword[input] ?? input;

if (!/^\d+\.\d+\.\d+$/.test(next)) {
  console.error(`not a semver version: ${next}`);
  process.exit(1);
}
if (versions[next]) {
  console.error(`${next} is already in versions.json`);
  process.exit(1);
}

pkg.version = next;
manifest.version = next;
versions[next] = manifest.minAppVersion;

write("package.json", pkg);
write("manifest.json", manifest);
write("versions.json", versions);

const run = (cmd) => execSync(cmd, { stdio: "inherit" });

run("npm run build");
run("git add package.json manifest.json versions.json");
run(`git commit -m "chore: 发布 ${next}"`);
// Annotated, not lightweight: `git push --follow-tags` ignores lightweight tags,
// so a lightweight tag would silently stay local and no release would be built.
run(`git tag -a ${next} -m "${next}"`);
run("git push origin HEAD --follow-tags");
run(`git push origin ${next}`);

console.log(`\n${next} pushed. The Release workflow is building it now:`);
console.log("https://github.com/muzaijian/obsidian-stagepost/actions");
