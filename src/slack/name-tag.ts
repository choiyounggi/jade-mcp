import { buildDesired, kstParts, type CalendarEntry } from "../gcal/plan.js";
import { SlackApiError, type SlackApi } from "./api.js";

// 재택인 날에는 본인 Slack 표시 이름 앞에 「[재택]」 을 붙인다 — 「[재택] 홍길동」.
// 다른 사람의 근태를 읽지 않는다. 각자의 Mac 이 자기 이름만 고치고, 동료는 Slack 에서 이름으로 본다.
// 휴가는 다루지 않는다 — 쉬는 날에는 Mac 이 꺼져 있어 이름을 고칠 프로그램이 돌지 않는다.

const REMOTE_TAG = "재택";
/** 이 기능이 붙이는 앞머리만 뗀다. 사용자가 직접 붙인 다른 대괄호(「[팀장]」 등)는 이름의 일부로 둔다. */
const OUR_TAG = /^\[재택\]\s*/;
const MAX_DISPLAY_NAME = 80;
/** 이 시각(KST)부터는 재택일에도 앞머리를 뗀다 — 근무가 끝난 저녁과, Mac 을 켜지 않는 다음 날까지 「[재택]」 이 남지 않게 한다. */
export const TAG_END_HOUR = 19;

/**
 * 하루치 달력 칸에서 이름 앞에 붙일 말을 정한다. 승인된 재택만 달력에 나타나므로 결재 중인 신청은 여기 오지 않는다.
 * 재택일이라도 종일 휴가·출장이면 붙이지 않는다(buildDesired 가 그날의 재택을 뺀다).
 */
export function dayTag(day: CalendarEntry | undefined): string | undefined {
  if (!day) return undefined;
  const events = buildDesired({ calendar: [day], applications: [], fromYmd: day.ymd, toYmd: day.ymd });
  return events.some((e) => e.kind === "remote") ? REMOTE_TAG : undefined;
}

export function stripTag(name: string): string {
  return name.replace(OUR_TAG, "");
}

/**
 * 있어야 할 표시 이름. 바꿀 필요가 없으면 undefined.
 * 표시 이름을 비워 둔 사용자는 실명에 앞머리를 붙이고, 앞머리를 뗄 때는 다시 비운다.
 */
export function desiredDisplayName(names: { displayName: string; realName: string }, tag: string | undefined): string | undefined {
  const base = stripTag(names.displayName);
  const person = base || names.realName;
  let want: string;
  if (tag) {
    if (!person) return undefined;
    want = `[${tag}] ${person}`.slice(0, MAX_DISPLAY_NAME);
  } else want = base === names.realName && base !== names.displayName ? "" : base;
  return want === names.displayName ? undefined : want;
}

export interface NameTagDeps {
  api: Pick<SlackApi, "getNames" | "setDisplayName">;
  now(): Date;
  /** month(YYYYMM)의 달력 칸 전부 */
  fetchCalendar(month: string): Promise<CalendarEntry[]>;
  /** 오늘 근무일(YYYYMMDD)과 퇴근 시각 표시(「18:31」, 없으면 「--:--」 나 빈 문자열) */
  fetchToday(): Promise<{ workDate: string; clockOut: string }>;
}

/** 오늘 퇴근이 이미 기록됐는지. Slack 명령뿐 아니라 JADE 웹·앱으로 찍은 퇴근도 여기서 잡힌다. */
async function clockedOut(deps: NameTagDeps, ymd: string): Promise<boolean> {
  const today = await deps.fetchToday();
  return today.workDate === ymd && /^\d{2}:\d{2}$/.test(today.clockOut.trim());
}

/** 지금 시각을 앞머리가 붙는 구간으로 나눈 값. 이 값이 바뀌면 바로 다시 맞춰야 한다. */
export function tagPeriod(now: Date): string {
  const { ymd, hour } = kstParts(now);
  return `${ymd}${hour >= TAG_END_HOUR ? "-저녁" : ""}`;
}

/** 오늘(KST) 근태에 맞춰 표시 이름을 한 번 맞춘다. 바꿨으면 붙인 앞머리(뗐으면 빈 문자열)를, 안 바꿨으면 undefined 를 돌려준다. */
export async function syncNameTag(deps: NameTagDeps): Promise<string | undefined> {
  const { ymd, hour } = kstParts(deps.now());
  let tag = hour >= TAG_END_HOUR ? undefined : dayTag((await deps.fetchCalendar(ymd.slice(0, 6))).find((d) => d.ymd === ymd));
  // 퇴근한 뒤에는 떼고, 그날은 다시 붙이지 않는다 — 저녁 7시 전에 Mac 을 덮어도 「[재택]」 이 남지 않게 한다.
  if (tag && (await clockedOut(deps, ymd))) tag = undefined;
  const want = desiredDisplayName(await deps.api.getNames(), tag);
  if (want === undefined) return undefined;
  await deps.api.setDisplayName(want);
  return tag ?? "";
}

/** 다시 시도해도 풀리지 않는 실패 — 프로필 권한 없이 로그인한 토큰이거나, 워크스페이스가 이름 변경을 막았다. */
export function cannotEditName(e: unknown): boolean {
  return e instanceof SlackApiError && !["ratelimited", "internal_error", "fatal_error", "service_unavailable", "request_timeout"].includes(e.code) && !e.code.startsWith("http_");
}
