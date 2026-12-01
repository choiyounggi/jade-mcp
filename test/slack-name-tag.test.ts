import { describe, expect, it } from "vitest";
import type { CalendarEntry } from "../src/gcal/plan.js";
import { SlackApiError } from "../src/slack/api.js";
import { cannotEditName, dayTag, desiredDisplayName, stripTag, syncNameTag } from "../src/slack/name-tag.js";

const day = (workType = "선택근무제(IT)", remarks: string[] = [], ymd = "20261201"): CalendarEntry => ({ ymd, workType, workTime: "", remarks });

describe("dayTag", () => {
  it("재택·연차·그 밖의 종일 휴가·반차를 구분한다", () => {
    expect(dayTag(day("재택근무제"))).toBe("재택");
    expect(dayTag(day(undefined, ["연차휴가(8h)"]))).toBe("연차");
    expect(dayTag(day(undefined, ["경조휴가(8h)"]))).toBe("휴가");
    expect(dayTag(day(undefined, ["연차휴가(4h)"]))).toBe("반차");
    expect(dayTag(day(undefined, ["생일반차(오후)(4h)"]))).toBe("오후 반차");
    expect(dayTag(day(undefined, ["연차휴가(오전)(4h)"]))).toBe("오전 반차");
  });

  it("재택인 날의 반차는 함께, 종일 휴가는 휴가만 붙인다", () => {
    expect(dayTag(day("재택근무제", ["연차휴가(4h)"]))).toBe("재택·반차");
    expect(dayTag(day("재택근무제", ["연차휴가(8h)"]))).toBe("연차");
  });

  it("사무실 출근일·출장·외근·교육·시간 단위 휴가는 붙이지 않는다", () => {
    expect(dayTag(day())).toBeUndefined();
    expect(dayTag(day(undefined, ["외근(4h)"]))).toBeUndefined();
    expect(dayTag(day(undefined, ["교육(8h)"]))).toBeUndefined();
    expect(dayTag(day(undefined, ["연차휴가(2h)"]))).toBeUndefined();
    expect(dayTag(day("재택근무제", ["출장(8h)"]))).toBeUndefined();
    expect(dayTag(undefined)).toBeUndefined();
  });
});

describe("stripTag", () => {
  it("이 기능이 붙이는 꼬리표만 뗀다", () => {
    for (const tag of ["재택", "연차", "휴가", "반차", "오전 반차", "오후 반차", "재택·반차", "재택·오후 반차"]) {
      expect(stripTag(`[${tag}] 김민정`), tag).toBe("김민정");
    }
    expect(stripTag("[재택]김민정")).toBe("김민정");
  });

  it("사용자가 붙인 다른 대괄호와 이름 중간의 글자는 그대로 둔다", () => {
    for (const name of ["김민정", "[팀장] 김민정", "[회의중] 김민정", "김민정 [재택]", "[재택중] 김민정", ""]) {
      expect(stripTag(name), name).toBe(name);
    }
  });
});

describe("desiredDisplayName", () => {
  const names = (displayName: string, realName = "김민정") => ({ displayName, realName });

  it("표시 이름 앞에 꼬리표를 붙인다", () => {
    expect(desiredDisplayName(names("민정"), "재택")).toBe("[재택] 민정");
    expect(desiredDisplayName(names("[팀장] 민정"), "연차")).toBe("[연차] [팀장] 민정");
  });

  it("표시 이름을 비워 둔 사람은 실명에 붙이고, 뗄 때 다시 비운다", () => {
    expect(desiredDisplayName(names(""), "재택")).toBe("[재택] 김민정");
    expect(desiredDisplayName(names("[재택] 김민정"), undefined)).toBe("");
  });

  it("근태가 바뀌면 꼬리표를 바꾸고, 없어지면 원래 이름으로 돌린다", () => {
    expect(desiredDisplayName(names("[재택] 민정"), "연차")).toBe("[연차] 민정");
    expect(desiredDisplayName(names("[연차] 민정"), undefined)).toBe("민정");
  });

  it("이미 맞으면 바꾸지 않는다", () => {
    expect(desiredDisplayName(names("[재택] 민정"), "재택")).toBeUndefined();
    expect(desiredDisplayName(names("민정"), undefined)).toBeUndefined();
    expect(desiredDisplayName(names(""), undefined)).toBeUndefined();
    expect(desiredDisplayName(names("김민정"), undefined)).toBeUndefined();
  });

  it("이름을 하나도 모르면 붙이지 않고, 80자를 넘기지 않는다", () => {
    expect(desiredDisplayName(names("", ""), "재택")).toBeUndefined();
    expect(desiredDisplayName(names("가".repeat(90)), "재택")).toHaveLength(80);
  });
});

describe("syncNameTag", () => {
  // 2026-12-01 10:00 KST
  const NOW = new Date("2026-12-01T01:00:00Z");

  function harness(calendar: CalendarEntry[], displayName: string, fail?: Error) {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        now: () => NOW,
        fetchCalendar: async (month: string) => {
          calls.push(`calendar ${month}`);
          return calendar;
        },
        api: {
          getNames: async () => {
            if (fail) throw fail;
            return { displayName, realName: "김민정" };
          },
          setDisplayName: async (name: string) => {
            calls.push(`set "${name}"`);
          },
        },
      },
    };
  }

  it("오늘(KST) 칸만 보고 이름에 꼬리표를 붙인다", async () => {
    const h = harness([day("재택근무제", [], "20261130"), day(undefined, ["연차휴가(8h)"], "20261201"), day("재택근무제", [], "20261202")], "민정");
    expect(await syncNameTag(h.deps)).toBe("연차");
    expect(h.calls).toEqual(["calendar 202612", 'set "[연차] 민정"']);
  });

  it("어제 붙인 꼬리표는 오늘 근태가 없으면 뗀다", async () => {
    const h = harness([day()], "[재택] 민정");
    expect(await syncNameTag(h.deps)).toBe("");
    expect(h.calls.at(-1)).toBe('set "민정"');
  });

  it("바꿀 것이 없거나 달력에 오늘 칸이 없으면 쓰지 않는다", async () => {
    const same = harness([day("재택근무제")], "[재택] 민정");
    expect(await syncNameTag(same.deps)).toBeUndefined();
    expect(same.calls).toEqual(["calendar 202612"]);
    const empty = harness([], "민정");
    expect(await syncNameTag(empty.deps)).toBeUndefined();
  });

  it("Slack 오류는 그대로 던진다", async () => {
    const h = harness([day("재택근무제")], "민정", new SlackApiError("users.profile.get", "missing_scope"));
    await expect(syncNameTag(h.deps)).rejects.toMatchObject({ code: "missing_scope" });
  });
});

describe("cannotEditName", () => {
  it("권한 없음·변경 금지는 다시 시도하지 않고, 일시 오류는 다시 시도한다", () => {
    expect(cannotEditName(new SlackApiError("users.profile.set", "missing_scope"))).toBe(true);
    expect(cannotEditName(new SlackApiError("users.profile.set", "not_allowed"))).toBe(true);
    expect(cannotEditName(new SlackApiError("users.profile.set", "ratelimited", 30))).toBe(false);
    expect(cannotEditName(new SlackApiError("users.profile.set", "http_503"))).toBe(false);
    expect(cannotEditName(new TypeError("fetch failed"))).toBe(false);
  });
});
