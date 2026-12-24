/**
 * Password strength rules shared by the main service and the app.
 *
 * Better Auth enforces length only; this adds the minimum composition check both the browser and
 * the server apply so a weak password cannot be accepted by calling the API directly.
 */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

const COMMON_PASSWORDS = new Set([
  "12345678",
  "123456789",
  "1234567890",
  "password",
  "password1",
  "password123",
  "qwerty123",
  "qwertyuiop",
  "11111111",
  "00000000",
  "abc12345",
  "iloveyou",
  "admin123",
  "letmein1",
  "welcome1",
  "chisabot",
]);

export function passwordStrengthProblem(password: unknown): string | null {
  if (typeof password !== "string" || password.length < PASSWORD_MIN_LENGTH) {
    return `密码至少 ${PASSWORD_MIN_LENGTH} 位。`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return `密码不能超过 ${PASSWORD_MAX_LENGTH} 位。`;
  }
  for (let index = 0; index < password.length; index += 1) {
    const code = password.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return "密码不能包含控制字符。";
    }
  }
  const classes = [
    /[a-z]/.test(password),
    /[A-Z]/.test(password),
    /\d/.test(password),
    /[^A-Za-z0-9]/.test(password),
  ].filter(Boolean).length;
  if (classes < 2) {
    return "密码需包含小写字母、大写字母、数字、符号中的至少两类。";
  }
  if (/^(.)\1+$/.test(password)) {
    return "密码不能是重复的同一字符。";
  }
  if (COMMON_PASSWORDS.has(password.toLowerCase())) {
    return "密码过于常见，请换一个更复杂的密码。";
  }
  return null;
}
