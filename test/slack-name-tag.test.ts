import { describe, expect, it } from "vitest";
import type { CalendarEntry } from "../src/gcal/plan.js";
import { SlackApiError } from "../src/slack/api.js";
import { cannotEditName, dayTag, desiredDisplayName, stripTag, syncNameTag, tagPeriod } from "../src/slack/name-tag.js";

const day = (workType = "선택근무제(IT)", remarks: string[] = [], ymd = "20261201"): CalendarEntry => ({ ymd, workType, workTime: "", remarks });

describe("dayTag", () => {
  it("재택인 날에만 붙인다 — 반차가 겹쳐도 재택이다", () => {
    expect(dayTag(day("재택근무제"))).toBe("재택");
    expect(dayTag(day("재택근무제", ["연차휴가(4h)"]))).toBe("재택");
    expect(dayTag(day("재택근무제", ["외근(4h)"]))).toBe("재택");
  });

  it("재택일이라도 종일 휴가·출장이면 붙이지 않는다", () => {
    expect(dayTag(day("재택근무제", ["연차휴가(8h)"]))).toBeUndefined();
    expect(dayTag(day("재택근무제", ["출장(8h)"]))).toBeUndefined();
  });

  it("사무실 출근일과 휴가·반차·출장만 있는 날은 붙이지 않는다", () => {
    expect(dayTag(day())).toBeUndefined();
    expect(dayTag(day(undefined, ["연차휴가(8h)"]))).toBeUndefined();
    expect(dayTag(day(undefined, ["연차휴가(4h)"]))).toBeUndefined();
    expect(dayTag(day(undefined, ["교육(8h)"]))).toBeUndefined();
    expect(dayTag(undefined)).toBeUndefined();
  });
});

describe("stripTag", () => {
  it("이 기능이 붙이는 앞머리만 뗀다", () => {
    expect(stripTag("[재택] 김민정")).toBe("김민정");
    expect(stripTag("[재택]김민정")).toBe("김민정");
  });

  it("사용자가 붙인 다른 대괄호와 이름 중간의 글자는 그대로 둔다", () => {
    for (const name of ["김민정", "[팀장] 김민정", "[연차] 김민정", "김민정 [재택]", "[재택중] 김민정", ""]) {
      expect(stripTag(name), name).toBe(name);
    }
  });
});

describe("desiredDisplayName", () => {
  const names = (displayName: string, realName = "김민정") => ({ displayName, realName });

  it("표시 이름 앞에 앞머리를 붙인다", () => {
    expect(desiredDisplayName(names("민정"), "재택")).toBe("[재택] 민정");
    expect(desiredDisplayName(names("[팀장] 민정"), "재택")).toBe("[재택] [팀장] 민정");
  });

  it("표시 이름을 비워 둔 사람은 실명에 붙이고, 뗄 때 다시 비운다", () => {
    expect(desiredDisplayName(names(""), "재택")).toBe("[재택] 김민정");
    expect(desiredDisplayName(names("[재택] 김민정"), undefined)).toBe("");
  });

  it("재택이 끝나면 원래 이름으로 돌린다", () => {
    expect(desiredDisplayName(names("[재택] 민정"), undefined)).toBe("민정");
    expect(desiredDisplayName(names("[재택] [팀장] 민정"), undefined)).toBe("[팀장] 민정");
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

  function harness(calendar: CalendarEntry[], displayName: string, fail?: Error, today = { workDate: "20261201", clockOut: "--:--" }) {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        now: () => NOW,
        fetchToday: async () => {
          calls.push("today");
          return today;
        },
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

  it("오늘(KST) 칸만 보고 이름에 앞머리를 붙인다", async () => {
    const h = harness([day(undefined, [], "20261130"), day("재택근무제", [], "20261201"), day(undefined, [], "20261202")], "민정");
    expect(await syncNameTag(h.deps)).toBe("재택");
    expect(h.calls).toEqual(["calendar 202612", "today", 'set "[재택] 민정"']);
  });

  it("어제 붙인 앞머리는 오늘 근태가 없으면 뗀다", async () => {
    const h = harness([day()], "[재택] 민정");
    expect(await syncNameTag(h.deps)).toBe("");
    expect(h.calls.at(-1)).toBe('set "민정"');
  });

  it("바꿀 것이 없거나 달력에 오늘 칸이 없으면 쓰지 않는다", async () => {
    const same = harness([day("재택근무제")], "[재택] 민정");
    expect(await syncNameTag(same.deps)).toBeUndefined();
    expect(same.calls).toEqual(["calendar 202612", "today"]);
    const empty = harness([], "민정");
    expect(await syncNameTag(empty.deps)).toBeUndefined();
  });

  it("저녁 7시부터는 재택일에도 앞머리를 떼고 다시 붙이지 않는다", async () => {
    const at = (iso: string, displayName: string) => {
      const h = harness([day("재택근무제")], displayName);
      return { h, run: () => syncNameTag({ ...h.deps, now: () => new Date(iso) }) };
    };
    const before = at("2026-12-01T09:59:00Z", "민정"); // 18:59 KST
    expect(await before.run()).toBe("재택");
    const after = at("2026-12-01T10:00:00Z", "[재택] 민정"); // 19:00 KST
    expect(await after.run()).toBe("");
    expect(after.h.calls.at(-1)).toBe('set "민정"');
    const late = at("2026-12-01T13:00:00Z", "민정"); // 22:00 KST
    expect(await late.run()).toBeUndefined();
  });

  it("퇴근이 기록된 뒤에는 재택일 낮이어도 떼고 다시 붙이지 않는다", async () => {
    const out = { workDate: "20261201", clockOut: "17:20" };
    const tagged = harness([day("재택근무제")], "[재택] 민정", undefined, out);
    expect(await syncNameTag(tagged.deps)).toBe("");
    expect(tagged.calls.at(-1)).toBe('set "민정"');
    const plain = harness([day("재택근무제")], "민정", undefined, out);
    expect(await syncNameTag(plain.deps)).toBeUndefined();
  });

  it("퇴근 시각이 비었거나 다른 근무일의 기록이면 퇴근으로 보지 않는다", async () => {
    for (const today of [{ workDate: "20261201", clockOut: "" }, { workDate: "20261201", clockOut: "--:--" }, { workDate: "20261130", clockOut: "18:30" }]) {
      const h = harness([day("재택근무제")], "민정", undefined, today);
      expect(await syncNameTag(h.deps), JSON.stringify(today)).toBe("재택");
    }
  });

  it("재택일이 아니면 퇴근 여부를 조회하지 않는다", async () => {
    const h = harness([day()], "민정");
    await syncNameTag(h.deps);
    expect(h.calls).toEqual(["calendar 202612"]);
  });

  it("구간 값은 날짜가 바뀌거나 저녁 7시가 되면 달라진다", () => {
    expect(tagPeriod(new Date("2026-12-01T01:00:00Z"))).toBe("20261201");
    expect(tagPeriod(new Date("2026-12-01T09:59:00Z"))).toBe("20261201");
    expect(tagPeriod(new Date("2026-12-01T10:00:00Z"))).toBe("20261201-저녁");
    expect(tagPeriod(new Date("2026-12-01T15:00:00Z"))).toBe("20261202");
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
