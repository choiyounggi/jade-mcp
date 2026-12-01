import { buildDesired, kstParts, type CalendarEntry, type DesiredEvent } from "../gcal/plan.js";
import { SlackApiError, type SlackApi } from "./api.js";

// 오늘의 근태(재택·연차·반차)를 본인 Slack 표시 이름 앞에 붙인다 — 「[재택] 홍길동」.
// 다른 사람의 근태를 읽지 않는다. 각자의 Mac 이 자기 이름만 고치고, 동료는 Slack 에서 이름으로 본다.

const HALF_DAY_HOURS = 4;
const FULL_DAY_HOURS = 8;
/** 이 기능이 붙이는 꼬리표만 뗀다. 사용자가 직접 붙인 다른 대괄호(「[팀장]」 등)는 이름의 일부로 둔다. */
const OUR_TAG = /^\[(?:재택|연차|휴가|(?:오전 |오후 )?반차)(?:·(?:오전 |오후 )?반차)?\]\s*/;
const MAX_DISPLAY_NAME = 80;

function hoursOf(e: DesiredEvent): number {
  if (e.hours !== undefined) return e.hours;
  return (Date.parse(e.end) - Date.parse(e.start)) / 3_600_000;
}

function halfDayLabel(e: DesiredEvent): string {
  if (e.summary.includes("오전")) return "오전 반차";
  if (e.summary.includes("오후")) return "오후 반차";
  return "반차";
}

/**
 * 하루치 달력 칸에서 이름 앞에 붙일 말을 정한다. 재택·종일 휴가·반차만 다루고 출장·외근·시간 단위 휴가는 붙이지 않는다.
 * 승인된 일정만 달력에 나타나므로 결재 중인 신청은 여기 오지 않는다.
 */
export function dayTag(day: CalendarEntry | undefined): string | undefined {
  if (!day) return undefined;
  const events = buildDesired({ calendar: [day], applications: [], fromYmd: day.ymd, toYmd: day.ymd });
  const leaves = events.filter((e) => e.kind === "leave");
  const fullDay = leaves.find((e) => hoursOf(e) >= FULL_DAY_HOURS);
  if (fullDay) return fullDay.summary.includes("연차") ? "연차" : "휴가";
  const remote = events.some((e) => e.kind === "remote");
  const half = leaves.find((e) => hoursOf(e) === HALF_DAY_HOURS || e.summary.includes("반차"));
  const parts = [...(remote ? ["재택"] : []), ...(half ? [halfDayLabel(half)] : [])];
  return parts.length > 0 ? parts.join("·") : undefined;
}

export function stripTag(name: string): string {
  return name.replace(OUR_TAG, "");
}

/**
 * 있어야 할 표시 이름. 바꿀 필요가 없으면 undefined.
 * 표시 이름을 비워 둔 사용자는 실명에 꼬리표를 붙이고, 꼬리표를 뗄 때는 다시 비운다.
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
}

/** 오늘(KST) 근태에 맞춰 표시 이름을 한 번 맞춘다. 바꿨으면 붙인 꼬리표(뗐으면 빈 문자열)를, 안 바꿨으면 undefined 를 돌려준다. */
export async function syncNameTag(deps: NameTagDeps): Promise<string | undefined> {
  const { ymd } = kstParts(deps.now());
  const tag = dayTag((await deps.fetchCalendar(ymd.slice(0, 6))).find((d) => d.ymd === ymd));
  const want = desiredDisplayName(await deps.api.getNames(), tag);
  if (want === undefined) return undefined;
  await deps.api.setDisplayName(want);
  return tag ?? "";
}

/** 다시 시도해도 풀리지 않는 실패 — 프로필 권한 없이 로그인한 토큰이거나, 워크스페이스가 이름 변경을 막았다. */
export function cannotEditName(e: unknown): boolean {
  return e instanceof SlackApiError && !["ratelimited", "internal_error", "fatal_error", "service_unavailable", "request_timeout"].includes(e.code) && !e.code.startsWith("http_");
}
