import { test } from "node:test";
import assert from "node:assert/strict";
import { isMultiUserEnabled } from "../src/auth.js";
import { isValidUsername, hashPassword, verifyPassword, sha256Hex } from "../src/auth.js";
import { isThrottled } from "../src/auth.js";

test("isMultiUserEnabled: 三者齐备才启用", () => {
  assert.equal(isMultiUserEnabled({}), false);
  assert.equal(isMultiUserEnabled({ DB: {} }), false);
  assert.equal(isMultiUserEnabled({ DB: {}, ADMIN_USERNAME: "admin" }), false);
  assert.equal(isMultiUserEnabled({ DB: {}, ADMIN_PASSWORD: "x" }), false);
  assert.equal(isMultiUserEnabled({ DB: {}, ADMIN_USERNAME: "admin", ADMIN_PASSWORD: "x" }), true);
});

test("isValidUsername 规则", () => {
  assert.equal(isValidUsername("abc"), true);
  assert.equal(isValidUsername("a-b_c123"), true);
  assert.equal(isValidUsername("ab"), false);              // 太短
  assert.equal(isValidUsername("a".repeat(33)), false);    // 太长
  assert.equal(isValidUsername("含中文"), false);
  assert.equal(isValidUsername("has space"), false);
  assert.equal(isValidUsername(""), false);
  assert.equal(isValidUsername(null), false);
});

test("hashPassword/verifyPassword 回环", async () => {
  const stored = await hashPassword("secret123");
  assert.match(stored, /^[0-9a-f]{32}:[0-9a-f]{64}$/);
  assert.equal(await verifyPassword("secret123", stored), true);
  assert.equal(await verifyPassword("wrong", stored), false);
  assert.equal(await verifyPassword("secret123", "garbage"), false);
  const stored2 = await hashPassword("secret123");
  assert.notEqual(stored, stored2); // 随机 salt
});

test("verifyPassword 对畸形 stored 返回 false 而非抛异常", async () => {
  assert.equal(await verifyPassword("x", "z:yy"), false);       // 奇数长度 salt
  assert.equal(await verifyPassword("x", "zz:yy"), false);      // 非 hex
  assert.equal(await verifyPassword("x", ":"), false);
  assert.equal(await verifyPassword("x", ""), false);
  assert.equal(await verifyPassword("x", null), false);
});

test("sha256Hex", async () => {
  assert.equal(await sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("isThrottled: 无记录不拦截", () => {
  const now = Date.parse("2026-08-13T00:00:00Z");
  assert.equal(isThrottled(null, now, 5), false);
  assert.equal(isThrottled(undefined, now, 5), false);
});

test("isThrottled: 计数未达阈值不拦截", () => {
  const now = Date.parse("2026-08-13T00:00:00Z");
  const future = new Date(now + 60_000).toISOString();
  assert.equal(isThrottled({ count: 4, expires_at: future }, now, 5), false);
});

test("isThrottled: 计数达阈值且窗口未过期则拦截", () => {
  const now = Date.parse("2026-08-13T00:00:00Z");
  const future = new Date(now + 60_000).toISOString();
  assert.equal(isThrottled({ count: 5, expires_at: future }, now, 5), true);
  assert.equal(isThrottled({ count: 9, expires_at: future }, now, 5), true);
});

test("isThrottled: 窗口过期后放行（count 归零语义）", () => {
  const now = Date.parse("2026-08-13T00:00:00Z");
  const past = new Date(now - 1000).toISOString();
  assert.equal(isThrottled({ count: 99, expires_at: past }, now, 5), false);
});

test("isThrottled: expires_at 畸形时 fail-open 放行", () => {
  const now = Date.parse("2026-08-13T00:00:00Z");
  assert.equal(isThrottled({ count: 99, expires_at: "not-a-date" }, now, 5), false);
  assert.equal(isThrottled({ count: 99, expires_at: "" }, now, 5), false);
});
