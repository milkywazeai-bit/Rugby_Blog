// Sign-up statistics for the admin tab. Pure: the server passes plain user records in.
// users: [{ uid, name, email, created (ms), lastActive (ms|null), provider }]
const DAY = 86400000;
const KST = 9 * 3600000;
const kstDay = (ms) => Math.floor((ms + KST) / DAY);

export function maskEmail(email) {
  const [id, host] = String(email || "").split("@");
  if (!host) return "";
  return (id.length <= 2 ? id[0] + "*" : id.slice(0, 2) + "*".repeat(Math.min(4, id.length - 2))) + "@" + host;
}

export function signupStats({ users, now = Date.now(), familyUsers = 0, families = 0, pushUsers = 0, healthUsers = 0, days = 30 }) {
  const today = kstDay(now);
  const since = (n) => users.filter((u) => u.created && kstDay(u.created) > today - n).length;
  const active = (n) => users.filter((u) => u.lastActive && kstDay(u.lastActive) > today - n).length;
  const daily = [];
  for (let d = today - days + 1; d <= today; d++) {
    daily.push({ day: d, count: users.filter((u) => u.created && kstDay(u.created) === d).length });
  }
  const providers = {};
  for (const u of users) providers[u.provider || "기타"] = (providers[u.provider || "기타"] || 0) + 1;
  const recent = [...users].sort((a, b) => (b.created || 0) - (a.created || 0)).slice(0, 15)
    .map((u) => ({ name: u.name || "이름 없음", email: maskEmail(u.email), created: u.created || null, lastActive: u.lastActive || null }));
  return {
    total: users.length,
    newToday: since(1), new7: since(7), new30: since(30),
    active1: active(1), active7: active(7), active30: active(30),
    daily, providers, families, familyUsers, pushUsers, healthUsers, recent, at: now
  };
}
