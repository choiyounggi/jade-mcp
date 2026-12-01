/** Slack DM 한 줄에서 읽어 낸 명령. 실행기에는 이 고정 필드만 넘기고 메시지 원문은 넘기지 않는다. */
export type Command = { kind: "today" } | { kind: "clock_in" } | { kind: "clock_out" };

const COMMANDS: Record<string, Command> = {
  오늘: { kind: "today" },
  출근: { kind: "clock_in" },
  퇴근: { kind: "clock_out" },
};

/**
 * 앞뒤 공백만 떼고 전체가 일치할 때만 명령으로 본다. 문장 속에 명령어가 섞인 메시지(「오늘 회의 있음」,
 * 「퇴근하고 싶다」)를 실행하지 않기 위해서다.
 */
export function parse(text: string): Command | null {
  const key = text.trim();
  return Object.hasOwn(COMMANDS, key) ? (COMMANDS[key] ?? null) : null;
}
