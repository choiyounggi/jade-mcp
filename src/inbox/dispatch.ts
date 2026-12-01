import { LoginError } from "../client.js";
import type { TodayStatus } from "../features.js";
import { NeedsOnboardingError, UnsafeRuntimeError } from "../runtime.js";
import type { Command } from "./parse.js";

/** Slack 스레드에 다는 답글. ok 는 ✅/❌ 리액션을 정한다. */
export interface Reply {
  ok: boolean;
  text: string;
}

export interface DispatchDeps {
  fetchToday(): Promise<TodayStatus>;
}

function formatYmd(ymd: string): string {
  return /^\d{8}$/.test(ymd) ? `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}` : ymd;
}

function orDash(value: string): string {
  return value.trim() || "-";
}

export function formatToday(s: TodayStatus): string {
  return [`근무일 ${formatYmd(s.workDate)}`, `출근 ${orDash(s.clockIn)} · 퇴근 ${orDash(s.clockOut)}`, `근무시간 ${orDash(s.workTime)}`].join("\n");
}

/**
 * 예외를 Slack 에 남겨도 되는 고정 문구로 바꾼다. 원문 메시지는 서버 응답·주소·세션 값을 담을 수 있어
 * 답글에 옮기지 않는다.
 */
function failureText(e: unknown): string {
  if (e instanceof NeedsOnboardingError) return "JADE 계정 설정이 필요합니다. Claude Code 에서 jade 계정을 먼저 설정해 주세요.";
  if (e instanceof UnsafeRuntimeError) return "보안 패치된 Node 가 없어 JADE 에 요청하지 않았습니다. Node 를 업데이트해 주세요.";
  if (e instanceof LoginError) return "JADE 로그인에 실패했습니다. 비밀번호가 바뀌었으면 Claude Code 에서 계정을 다시 설정해 주세요.";
  return "JADE 에서 조회하지 못했습니다. 잠시 뒤 다시 시도해 주세요.";
}

/** 명령을 실행하고 결과를 답글로 바꾼다. 예외를 던지지 않는다. */
export async function dispatch(cmd: Command, deps: DispatchDeps): Promise<Reply> {
  try {
    switch (cmd.kind) {
      case "today":
        return { ok: true, text: formatToday(await deps.fetchToday()) };
    }
  } catch (e) {
    return { ok: false, text: failureText(e) };
  }
}
