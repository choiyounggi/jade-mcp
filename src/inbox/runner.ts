import { setTimeout as sleep } from "node:timers/promises";
import { kstParts } from "../gcal/plan.js";
import { SlackApiError } from "../slack/api.js";
import { SlackAuthError } from "../slack/oauth.js";

export const POLL_INTERVAL_MS = 30_000;
/**
 * 서버가 없어 Slack 이 새 메시지를 알려 주지 못한다 — 확인 간격이 곧 응답 지연이다. 출퇴근을 찍는 시간대(KST)에만
 * 촘촘히 확인하고 나머지는 느슨하게 둬, 하루 호출 수와 절전 방해를 줄인다.
 */
export const FAST_POLL_INTERVAL_MS = 3_000;
const FAST_WINDOWS = [
  { from: 8 * 60 + 50, to: 10 * 60 + 10 },
  { from: 18 * 60, to: 19 * 60 + 10 },
];

export function pollIntervalMs(now: Date): number {
  const { hour, minute } = kstParts(now);
  const at = hour * 60 + minute;
  return FAST_WINDOWS.some((w) => at >= w.from && at < w.to) ? FAST_POLL_INTERVAL_MS : POLL_INTERVAL_MS;
}
export const MAX_DELAY_MS = 5 * 60_000;

/** 다시 시도해도 풀리지 않는 Slack 오류. 사용자가 다시 로그인해야 한다. */
const FATAL = new Set(["invalid_auth", "token_revoked", "token_expired", "account_inactive", "not_authed", "missing_scope"]);
/** 토큰이 더는 쓸 수 없게 된 경우 — Keychain 에서도 지운다. */
const DEAD_TOKEN = new Set(["invalid_auth", "token_revoked", "account_inactive"]);

export type Outcome = { kind: "ok" } | { kind: "retry"; retryAfterSec?: number } | { kind: "stop"; code: string; dropToken: boolean };

export function classify(e: unknown): Outcome {
  if (e instanceof SlackApiError) {
    if (FATAL.has(e.code)) return { kind: "stop", code: e.code, dropToken: DEAD_TOKEN.has(e.code) };
    return { kind: "retry", ...(e.retryAfterSec !== undefined ? { retryAfterSec: e.retryAfterSec } : {}) };
  }
  // refresh 토큰이 만료·폐기됐다 — 저장된 토큰 묶음은 더 쓸 수 없다.
  if (e instanceof SlackAuthError) return { kind: "stop", code: "refresh_rejected", dropToken: true };
  return { kind: "retry" };
}

/**
 * 성공하면 intervalMs 뒤에 다시 확인한다. 실패가 이어지면 시간대와 무관하게 1분부터 2배씩 늘린다(최대 5분) —
 * 촘촘한 시간대의 장애에 Slack 을 몰아치지 않는다. Slack 이 Retry-After 를 줬으면 그보다 짧게 잡지 않는다.
 */
export function nextDelayMs(failures: number, retryAfterSec?: number, intervalMs = POLL_INTERVAL_MS): number {
  if (failures <= 0) return intervalMs;
  const backoff = Math.min(POLL_INTERVAL_MS * 2 ** Math.min(failures, 10), MAX_DELAY_MS);
  return Math.max(backoff, (retryAfterSec ?? 0) * 1000);
}

export interface RunnerDeps {
  poll(): Promise<void>;
  log(line: string): void;
  wait?: (ms: number) => Promise<unknown>;
  now?: () => Date;
  /** 테스트가 반복을 끝내는 자리. 기본은 계속 돈다. */
  keepGoing?: () => boolean;
}

/** 멈춰야 하는 오류가 날 때까지 폴링을 되풀이하고, 그 오류를 돌려준다. */
export async function runLoop(deps: RunnerDeps): Promise<Extract<Outcome, { kind: "stop" }> | undefined> {
  const wait = deps.wait ?? sleep;
  let failures = 0;
  while (deps.keepGoing?.() ?? true) {
    let outcome: Outcome = { kind: "ok" };
    try {
      await deps.poll();
    } catch (e) {
      outcome = classify(e);
      // 오류 원문에는 주소·응답 조각이 섞일 수 있어 Slack 오류 코드나 오류 종류 이름만 남긴다.
      deps.log(`폴링 실패 ${e instanceof SlackApiError ? e.code : e instanceof Error ? e.name : "unknown"}`);
    }
    if (outcome.kind === "stop") return outcome;
    failures = outcome.kind === "ok" ? 0 : failures + 1;
    await wait(nextDelayMs(failures, outcome.kind === "retry" ? outcome.retryAfterSec : undefined, pollIntervalMs(deps.now?.() ?? new Date())));
  }
  return undefined;
}
