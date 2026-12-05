import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

export function getControllerToken() {
  const script = [
    'const { AuthService } = await import("./dist/auth.js");',
    'const users = JSON.parse(process.env.AUTH_USERS || "[]");',
    'const user = users.find((candidate) => candidate.role === "controller");',
    'if (!user) throw new Error("AUTH_USERS must include a controller account for live scenarios");',
    'const result = await AuthService.fromEnvironment().login(user.username, user.password, "scenario-runner");',
    'if (!result || "rateLimited" in result) throw new Error("could not create controller scenario token");',
    'process.stdout.write(result.token);'
  ].join("\n");
  const result = spawnSync("docker", [
    "compose", "exec", "-T", "api", "node", "--input-type=module", "-e", script
  ], { encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `could not authenticate live scenario: ${result.stderr.trim()}`);
  const token = result.stdout.trim();
  assert.ok(token, "controller token was empty");
  return token;
}

export function scenarioHeaders(token: string) {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${token}`
  };
}
