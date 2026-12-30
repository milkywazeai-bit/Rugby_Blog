import { test } from "node:test";
import assert from "node:assert/strict";
import { signupStats, maskEmail } from "../src/admin-stats.js";

const D = 86400000;
const now = Date.UTC(2026, 11, 7, 3, 0); // 12:00 KST
const u = (name, createdDaysAgo, activeDaysAgo) => ({ uid: name, name, email: name + "@gmail.com", provider: "google.com",
  created: now - createdDaysAgo * D, lastActive: activeDaysAgo === null ? null : now - activeDaysAgo * D });

test("maskEmail hides most of the id", () => {
  assert.equal(maskEmail("milkywaze@gmail.com"), "mi****@gmail.com");
  assert.equal(maskEmail("ab@x.com"), "a*@x.com");
  assert.equal(maskEmail(""), "");
});

test("signupStats counts new and active users by KST day", () => {
  const users = [u("a", 0, 0), u("b", 3, 1), u("c", 10, 20), u("d", 40, null)];
  const s = signupStats({ users, now, families: 1, familyUsers: 2, pushUsers: 1 });
  assert.equal(s.total, 4);
  assert.deepEqual([s.newToday, s.new7, s.new30], [1, 2, 3]);
  assert.deepEqual([s.active1, s.active7, s.active30], [1, 2, 3]);
  assert.equal(s.daily.length, 30);
  assert.equal(s.daily[29].count, 1);
  assert.equal(s.daily.reduce((a, x) => a + x.count, 0), 3);
  assert.equal(s.providers["google.com"], 4);
  assert.equal(s.recent[0].name, "a");
  assert.equal(s.recent[0].email, "a*@gmail.com");
});
