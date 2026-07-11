// 계약서 텍스트에서 주민등록번호, 전화번호, 이메일 등 개인정보로 추정되는 패턴을 탐지하고 마스킹한다.
// 외부(Claude API)로 전송하거나 이력/캐시에 저장하기 전에 적용하여 민감정보 노출을 최소화한다.

const PATTERNS = [
  {
    type: "주민등록번호",
    // 900101-1234567 형태 (뒷자리 첫 숫자 1~4가 일반적인 성별 코드)
    regex: /\d{6}-?[1-4]\d{6}/g,
    mask: (m) => `${m.slice(0, 6)}-${m.includes("-") ? m[7] : m[6]}******`,
  },
  {
    type: "휴대전화번호",
    regex: /01[016789]-?\d{3,4}-?\d{4}/g,
    mask: (m) => {
      const digits = m.replace(/-/g, "");
      return `${digits.slice(0, 3)}-****-${digits.slice(-4)}`;
    },
  },
  {
    type: "이메일",
    regex: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
    mask: (m) => {
      const [local, domain] = m.split("@");
      return `${local.slice(0, 2)}***@${domain}`;
    },
  },
];

export function scanPII(text) {
  if (!text) return { found: false, matches: [] };
  const matches = [];
  for (const p of PATTERNS) {
    const found = text.match(p.regex);
    if (found && found.length > 0) {
      matches.push({ type: p.type, count: found.length });
    }
  }
  return { found: matches.length > 0, matches };
}

export function maskPII(text) {
  if (!text) return text;
  let result = text;
  for (const p of PATTERNS) {
    result = result.replace(p.regex, (m) => p.mask(m));
  }
  return result;
}
