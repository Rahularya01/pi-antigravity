import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_AGY_PROFILE,
  agyBrainRootForHome,
  agySettingsPathForHome,
  buildAgyProfileEnv,
  computeScopedAccountHash,
  getActiveAgyProfile,
  getAgyLoginStatus,
  getSharedAcpHost,
  isValidAgyProfileName,
  listAgyProfiles,
  loadSavedAgyProfile,
  loginAgyProfile,
  removeAgyProfile,
  resetActiveAgyProfileForTests,
  resolveAgyProfileHome,
  saveActiveAgyProfile,
  setActiveAgyProfile,
  shutdownAllSharedAcpHosts,
  snapshotActiveAgyProfile,
} from "../src/acp/index.js";

const scratch = mkdtempSync(join(tmpdir(), "pi-agy-profiles-"));
try {
  const baseHome = join(scratch, "home");
  mkdirSync(baseHome, { recursive: true });
  const statePath = join(scratch, "agent", "antigravity-profile.json");

  // 1. Validation & platform rules
  assert.equal(isValidAgyProfileName("default"), true);
  assert.equal(isValidAgyProfileName("work_2-prod"), true);
  assert.equal(isValidAgyProfileName("../escape"), false);
  assert.equal(isValidAgyProfileName("has space"), false);
  assert.equal(isValidAgyProfileName("a".repeat(65)), false);

  assert.equal(resolveAgyProfileHome("default", { baseHome, platform: "linux" }), baseHome);
  assert.equal(
    resolveAgyProfileHome("work", { baseHome, platform: "linux" }),
    join(baseHome, ".agy-profiles", "work"),
  );
  assert.throws(
    () => resolveAgyProfileHome("work", { baseHome, platform: "darwin" }),
    /Linux only/i,
  );
  assert.equal(resolveAgyProfileHome("default", { baseHome, platform: "darwin" }), baseHome);

  // 2. Scoped account hashes isolate profiles even when email hash matches
  const hashWork = computeScopedAccountHash("work", "abc");
  const hashPersonal = computeScopedAccountHash("personal", "abc");
  assert.ok(hashWork && hashPersonal && hashWork !== hashPersonal);
  assert.equal(computeScopedAccountHash("default", "abc"), "abc");

  // 3. Env & profile-scoped paths
  const workHome = join(baseHome, ".agy-profiles", "work");
  const workEnv = buildAgyProfileEnv(workHome, { PATH: "/usr/bin" }, baseHome);
  assert.equal(workEnv.HOME, workHome);
  assert.equal(
    agyBrainRootForHome(workHome),
    join(workHome, ".gemini", "antigravity-cli", "brain"),
  );
  assert.equal(
    agySettingsPathForHome(workHome),
    join(workHome, ".gemini", "antigravity-cli", "settings.json"),
  );

  // 4. Discovery & persistence
  mkdirSync(join(baseHome, ".agy-profiles", "zebra"), { recursive: true });
  mkdirSync(join(baseHome, ".agy-profiles", "alpha"), { recursive: true });
  writeFileSync(join(baseHome, ".agy-profiles", "not-a-dir"), "x");
  assert.deepEqual(
    listAgyProfiles({ baseHome, platform: "linux" }).map((p) => p.name),
    ["default", "alpha", "zebra"],
  );
  assert.deepEqual(
    listAgyProfiles({ baseHome, platform: "darwin" }).map((p) => p.name),
    ["default"],
  );

  assert.equal(loadSavedAgyProfile(statePath), DEFAULT_AGY_PROFILE);
  saveActiveAgyProfile("alpha", statePath);
  if (process.platform === "linux") {
    assert.equal(loadSavedAgyProfile(statePath), "alpha");
    const savedEnv = process.env.ANTIGRAVITY_ACP_PROFILE;
    try {
      resetActiveAgyProfileForTests();
      delete process.env.ANTIGRAVITY_ACP_PROFILE;
      assert.equal(getActiveAgyProfile({ statePath, platform: "linux" }), "alpha");
      process.env.ANTIGRAVITY_ACP_PROFILE = "zebra";
      assert.equal(getActiveAgyProfile({ statePath, platform: "linux" }), "zebra");
      setActiveAgyProfile("default", { persist: true, statePath, platform: "linux" });
      assert.equal(getActiveAgyProfile({ statePath, platform: "linux" }), "default");
      assert.equal(loadSavedAgyProfile(statePath), "default");
    } finally {
      resetActiveAgyProfileForTests();
      if (savedEnv === undefined) delete process.env.ANTIGRAVITY_ACP_PROFILE;
      else process.env.ANTIGRAVITY_ACP_PROFILE = savedEnv;
    }

    // 5. Shared AcpHost isolates hosts per profile
    const hostDefault = getSharedAcpHost({ cwd: scratch, profile: "default" });
    const hostWork = getSharedAcpHost({ cwd: scratch, profile: "alpha" });
    assert.notEqual(hostDefault, hostWork);
    assert.equal(hostWork, getSharedAcpHost({ cwd: scratch, profile: "alpha" }));
    await shutdownAllSharedAcpHosts();
  }

  // 6. Fake `agy` binary testing loginAgyProfile (success + failure cleanup + login --status + remove)
  if (process.platform === "linux") {
    const fakeAgy = join(scratch, "fake-agy.mjs");
    writeFileSync(
      fakeAgy,
      `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "login" && rest.includes("--status")) {
  if (existsSync(join(homedir(), "signed-in"))) {
    console.log("Signed in as work.user@example.org");
    process.exit(0);
  }
  process.exit(1);
}
if (cmd === "login") {
  console.log("Open: https://accounts.google.com/o/oauth2/v2/auth?client=fake");
  if (homedir().endsWith("failme")) {
    process.exit(1);
  }
  writeFileSync(join(homedir(), "signed-in"), "ok");
  process.exit(0);
}
if (cmd === "logout") {
  writeFileSync(join(homedir(), "logged-out"), "ok");
  process.exit(0);
}
process.exit(0);
`,
    );
    chmodSync(fakeAgy, 0o755);

    // Failed login cleans up newly created directory
    await assert.rejects(
      loginAgyProfile({
        profile: "failme",
        binary: fakeAgy,
        baseHome,
        platform: "linux",
        suppressBrowserLaunch: true,
      }),
      /sign-in failed/i,
    );
    assert.equal(existsSync(join(baseHome, ".agy-profiles", "failme")), false);

    // Successful login captures Google URL, preserves profile dir, and passes getAgyLoginStatus
    const seenUrls: string[] = [];
    const loggedIn = await loginAgyProfile({
      profile: "team-a",
      binary: fakeAgy,
      baseHome,
      platform: "linux",
      suppressBrowserLaunch: true,
      onAuthUrl: (url) => seenUrls.push(url),
    });
    assert.equal(loggedIn.profile, "team-a");
    assert.equal(loggedIn.home, join(baseHome, ".agy-profiles", "team-a"));
    assert.deepEqual(seenUrls, ["https://accounts.google.com/o/oauth2/v2/auth?client=fake"]);

    const snap = snapshotActiveAgyProfile({ profile: "team-a", baseHome, platform: "linux" });
    const status = await getAgyLoginStatus({ binary: fakeAgy, profileSnapshot: snap });
    assert.equal(status.signedIn, true);
    assert.equal(status.profile, "team-a");
    assert.equal(status.email, "work.user@example.org");
    assert.ok(status.accountHash);

    // Remove refuses default and deletes isolated profile
    await assert.rejects(
      removeAgyProfile("default", { binary: fakeAgy, baseHome, platform: "linux" }),
      /Cannot remove/i,
    );
    await removeAgyProfile("team-a", { binary: fakeAgy, baseHome, platform: "linux" });
    assert.equal(existsSync(loggedIn.home), false);
  }
} finally {
  resetActiveAgyProfileForTests();
  rmSync(scratch, { recursive: true, force: true });
}

console.log("acp multi-account profile tests: passed");
