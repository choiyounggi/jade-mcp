import { LoginError } from "../client.js";
import type { TodayStatus } from "../features.js";
import { PunchBlockedError, type PunchKind, type PunchPlan } from "../punch.js";
import { NeedsOnboardingError, UnsafeRuntimeError } from "../runtime.js";
import { LoginBlockedError } from "./login-gate.js";
import type { Command } from "./parse.js";

/** Slack 스레드에 다는 답글. ok 는 ✅/❌ 리액션을 정한다. */
export interface Reply {
  ok: boolean;
  text: string;
}

export interface DispatchDeps {
  fetchToday(): Promise<TodayStatus>;
  /** 저장 직전까지 검증만 한다. */
  preparePunch(kind: PunchKind): Promise<PunchPlan>;
  commitPunch(plan: PunchPlan): Promise<{ recordedAt: string; message: string }>;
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
  if (e instanceof LoginBlockedError) return "JADE 로그인이 연속으로 실패해 같은 비밀번호로는 더 시도하지 않습니다. Claude Code 에서 계정을 다시 설정해 주세요.";
  if (e instanceof LoginError) return "JADE 로그인에 실패했습니다. 비밀번호가 바뀌었으면 Claude Code 에서 계정을 다시 설정해 주세요.";
  return "JADE 요청에 실패했습니다. 잠시 뒤 다시 시도해 주세요.";
}

/**
 * 출퇴근은 입력 자체를 의사표시로 보고 확인 단계 없이 저장한다. 다만 JADE 가 브라우저였다면 확인 창으로
 * 물었을 안내(notices)가 있으면 저장하지 않는다 — 그 확인을 대신 눌러 줄 근거가 없다.
 */
async function punch(kind: PunchKind, deps: DispatchDeps): Promise<Reply> {
  const label = kind === "in" ? "출근" : "퇴근";
  const notSaved = `${label}을 기록하지 않았습니다.`;
  let plan: PunchPlan;
  try {
    plan = await deps.preparePunch(kind);
  } catch (e) {
    // PunchBlockedError 는 사용자에게 보일 사유로 쓴 문구다(회사 IP 아님, 출근 미기록 등).
    return { ok: false, text: `${notSaved} ${e instanceof PunchBlockedError ? e.message : failureText(e)}` };
  }
  if (plan.notices.length > 0) {
    return {
      ok: false,
      text: [`${notSaved} JADE 가 확인을 요구했습니다:`, ...plan.notices.map((n) => `- ${n}`), "Claude Code 나 JADE 화면에서 내용을 확인한 뒤 기록해 주세요."].join("\n"),
    };
  }
  try {
    const saved = await deps.commitPunch(plan);
    return { ok: true, text: `${label} 기록 완료 — ${saved.recordedAt}\n${saved.message}` };
  } catch (e) {
    // 저장 전 재검증에서 막힌 경우만 「기록 안 됨」이 확실하다. 그 밖의 실패는 저장 요청이 나갔을 수 있다.
    if (e instanceof PunchBlockedError) return { ok: false, text: `${notSaved} ${e.message}` };
    return { ok: false, text: `${label} 기록 여부를 확인하지 못했습니다. 잠시 뒤 \`오늘\` 로 확인해 주세요.` };
  }
}

/** 명령을 실행하고 결과를 답글로 바꾼다. 예외를 던지지 않는다. */
export async function dispatch(cmd: Command, deps: DispatchDeps): Promise<Reply> {
  try {
    switch (cmd.kind) {
      case "today":
        return { ok: true, text: formatToday(await deps.fetchToday()) };
      case "clock_in":
        return await punch("in", deps);
      case "clock_out":
        return await punch("out", deps);
    }
  } catch (e) {
    return { ok: false, text: failureText(e) };
  }
}
