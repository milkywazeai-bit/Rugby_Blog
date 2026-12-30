// Naming a time zone the way a person would: "파리 (UTC+1)".
const CITIES = {
  "Asia/Seoul": "한국", "Asia/Tokyo": "일본", "Asia/Shanghai": "중국", "Asia/Hong_Kong": "홍콩", "Asia/Taipei": "대만", "Asia/Macau": "마카오",
  "Asia/Bangkok": "방콕", "Asia/Ho_Chi_Minh": "베트남", "Asia/Saigon": "베트남", "Asia/Singapore": "싱가포르", "Asia/Kuala_Lumpur": "말레이시아",
  "Asia/Manila": "필리핀", "Asia/Jakarta": "자카르타", "Asia/Makassar": "발리", "Asia/Kolkata": "인도", "Asia/Calcutta": "인도", "Asia/Dubai": "두바이",
  "Asia/Ulaanbaatar": "몽골", "Europe/Istanbul": "이스탄불", "Europe/London": "런던", "Europe/Paris": "파리", "Europe/Berlin": "독일", "Europe/Rome": "이탈리아",
  "Europe/Madrid": "스페인", "Europe/Lisbon": "포르투갈", "Europe/Zurich": "스위스", "Europe/Vienna": "오스트리아", "Europe/Amsterdam": "암스테르담",
  "Europe/Prague": "프라하", "Europe/Athens": "그리스", "Europe/Budapest": "부다페스트", "America/New_York": "뉴욕", "America/Chicago": "시카고",
  "America/Denver": "덴버", "America/Los_Angeles": "로스앤젤레스", "America/Vancouver": "밴쿠버", "America/Toronto": "토론토", "Pacific/Honolulu": "하와이",
  "Pacific/Guam": "괌", "Pacific/Saipan": "사이판", "Pacific/Auckland": "뉴질랜드", "Australia/Sydney": "시드니", "Australia/Melbourne": "멜버른", "Australia/Brisbane": "브리즈번"
};

export function zoneOffset(tz, date = new Date()) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone: tz, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23"
    }).formatToParts(date).map((x) => [x.type, x.value]));
    const min = Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute) - Math.floor(date.getTime() / 60000) * 60000) / 60000);
    const a = Math.abs(min), h = Math.floor(a / 60), m = a % 60;
    return `UTC${min < 0 ? "-" : "+"}${h}${m ? ":" + String(m).padStart(2, "0") : ""}`;
  } catch { return ""; }
}

export function zoneName(tz) {
  return CITIES[tz] || String(tz || "").split("/").pop().replace(/_/g, " ");
}

export function zoneLabel(tz, date) {
  const off = zoneOffset(tz, date);
  return zoneName(tz) + (off ? ` (${off})` : "");
}
