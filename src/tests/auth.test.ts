import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { AuthService } from "../auth.js";
import { createApp } from "../app.js";
import { Store } from "../store.js";

const SECRET = "a-test-only-signing-secret-with-more-than-32-bytes";

function createAuth() {
  return new AuthService([
    {
      username: "candidate-0001",
      password: "a-unique-candidate-password",
      role: "candidate",
      applicantId: "CAND-0001"
    },
    {
      username: "controller",
      password: "a-unique-controller-password",
      role: "controller"
    },
    {
      username: "finance",
      password: "a-unique-finance-password",
      role: "finance"
    }
  ], SECRET);
}

test("login issues signed tokens and protected routes enforce role and candidate ownership", async () => {
  const store = new Store();
  store.seedDemo();
  const auth = createAuth();
  const app = createApp(store, undefined, undefined, undefined, auth);

  const forgedRole = await request(app).post("/api/auth/login").send({ role: "controller" });
  assert.equal(forgedRole.status, 401);

  const anonymous = await request(app).get("/api/events");
  assert.equal(anonymous.status, 401);

  const candidateLogin = await request(app).post("/api/auth/login").send({
    username: "candidate-0001",
    password: "a-unique-candidate-password"
  });
  assert.equal(candidateLogin.status, 200, candidateLogin.text);
  assert.equal(candidateLogin.body.role, "candidate");
  assert.equal(typeof candidateLogin.body.token, "string");
  assert.ok(candidateLogin.body.expiresAt > Math.floor(Date.now() / 1000));

  const ownedResult = await request(app)
    .get("/api/results/CAND-0001")
    .set("Authorization", `Bearer ${candidateLogin.body.token}`);
  assert.equal(ownedResult.status, 404);
  assert.equal(ownedResult.body.error, "result not yet published");

  const otherCandidate = await request(app)
    .get("/api/results/CAND-0002")
    .set("Authorization", `Bearer ${candidateLogin.body.token}`);
  assert.equal(otherCandidate.status, 403);

  const controllerLogin = await request(app).post("/api/auth/login").send({
    username: "controller",
    password: "a-unique-controller-password"
  });
  const controllerEvents = await request(app)
    .get("/api/events")
    .set("Authorization", `Bearer ${controllerLogin.body.token}`);
  assert.equal(controllerEvents.status, 200);

  const financeLogin = await request(app).post("/api/auth/login").send({
    username: "finance",
    password: "a-unique-finance-password"
  });
  const financeScore = await request(app)
    .post("/api/score")
    .set("Authorization", `Bearer ${financeLogin.body.token}`);
  assert.equal(financeScore.status, 403);

  const [payload, signature] = controllerLogin.body.token.split(".");
  const modifiedToken = `${payload}.${signature[0] === "a" ? "b" : "a"}${signature.slice(1)}`;
  const invalidToken = await request(app)
    .get("/api/events")
    .set("Authorization", `Bearer ${modifiedToken}`);
  assert.equal(invalidToken.status, 401);
});

test("login throttles repeated failures by source address", async () => {
  const auth = createAuth();
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal(await auth.login("controller", "wrong-password", "test-address"), undefined);
  }
  assert.deepEqual(
    await auth.login("controller", "a-unique-controller-password", "test-address"),
    { rateLimited: true }
  );
});
