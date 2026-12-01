import { describe, expect, it } from "vitest";
import { closeInterrupted, pollOnce, REACTION, type PollDeps } from "../src/inbox/loop.js";
import type { Reply } from "../src/inbox/dispatch.js";
import { emptyState, PROCESSED_LIMIT, type InboxState } from "../src/inbox/state.js";
import type { InboxMessage } from "../src/inbox/verify.js";
import { SlackApiError, type SlackApi } from "../src/slack/api.js";

const NOW_SEC = 1_800_000_600;
const CURSOR = "1800000000.000000";

function msg(offsetSec: number, over: Partial<InboxMessage> = {}): InboxMessage {
  return { channel: "D1", ts: `${NOW_SEC + offsetSec}.000100`, user: "U1", text: "오늘", ...over };
}

interface Harness {
  deps: PollDeps;
  calls: string[];
  runs: string[];
  saved: InboxState[];
  logs: string[];
}

function harness(opts: { messages?: InboxMessage[]; state?: InboxState; reacted?: string[]; reply?: Reply; failOn?: string } = {}): Harness {
  const calls: string[] = [];
  const runs: string[] = [];
  const saved: InboxState[] = [];
  const logs: string[] = [];
  const reacted = new Set(opts.reacted ?? []);
  const fail = (method: string) => {
    if (opts.failOn === method) throw new SlackApiError(method, "invalid_auth");
  };
  const api: SlackApi = {
    async authTest() {
      return { userId: "U1" };
    },
    async history(channel, oldest, limit) {
      calls.push(`history ${channel} ${oldest} ${limit}`);
      fail("history");
      return opts.messages ?? [];
    },
    async postMessage(channel, text, threadTs) {
      calls.push(`post ${threadTs} ${text}`);
      fail("post");
      return { channel, ts: "9.9" };
    },
    async addReaction(_channel, ts, name) {
      calls.push(`react+ ${ts} ${name}`);
      if (reacted.has(`${ts} ${name}`)) return "already";
      reacted.add(`${ts} ${name}`);
      return "added";
    },
    async removeReaction(_channel, ts, name) {
      calls.push(`react- ${ts} ${name}`);
    },
    async getNames() {
      return { displayName: "", realName: "" };
    },
    async setDisplayName() {},
  };
  const deps: PollDeps = {
    api,
    state: opts.state ?? { cursors: { D1: CURSOR }, processed: [] },
    selfUserId: "U1",
    selfDm: "D1",
    now: () => new Date(NOW_SEC * 1000),
    run: async (cmd) => {
      runs.push(cmd.kind);
      return opts.reply ?? { ok: true, text: "결과" };
    },
    save: async (state) => {
      saved.push(structuredClone(state));
    },
    log: (line) => logs.push(line),
  };
  return { deps, calls, runs, saved, logs };
}

describe("pollOnce", () => {
  it("처음 실행이면 커서를 지금으로 잡고 Slack 을 읽지 않는다", async () => {
    const h = harness({ state: emptyState(), messages: [msg(-30)] });
    await pollOnce(h.deps);
    expect(h.calls).toEqual([]);
    expect(h.runs).toEqual([]);
    expect(h.saved).toEqual([{ cursors: { D1: `${NOW_SEC}.000000` }, processed: [] }]);
  });

  it("새 명령을 선점하고 실행한 뒤 스레드에 답하고 ✅ 로 바꾼다", async () => {
    const m = msg(-5);
    const h = harness({ messages: [m] });
    await pollOnce(h.deps);
    expect(h.runs).toEqual(["today"]);
    expect(h.calls).toEqual([
      `history D1 ${CURSOR} 20`,
      `react+ ${m.ts} ${REACTION.claimed}`,
      `post ${m.ts} 결과`,
      `react- ${m.ts} ${REACTION.claimed}`,
      `react+ ${m.ts} ${REACTION.done}`,
    ]);
    expect(h.saved.at(-1)).toEqual({ cursors: { D1: m.ts }, processed: [`D1:${m.ts}`] });
  });

  it("실행이 실패 답글을 돌려주면 ❌ 를 단다", async () => {
    const m = msg(-5);
    const h = harness({ messages: [m], reply: { ok: false, text: "실패" } });
    await pollOnce(h.deps);
    expect(h.calls).toContain(`post ${m.ts} 실패`);
    expect(h.calls.at(-1)).toBe(`react+ ${m.ts} ${REACTION.failed}`);
  });

  it("새 메시지가 없으면 읽기만 하고 상태를 그대로 저장한다", async () => {
    const h = harness({ messages: [] });
    await pollOnce(h.deps);
    expect(h.calls).toEqual([`history D1 ${CURSOR} 20`]);
    expect(h.saved).toEqual([{ cursors: { D1: CURSOR }, processed: [] }]);
  });

  it("명령이 아닌 메시지는 건너뛰되 커서는 전진한다", async () => {
    const m = msg(-5, { text: "오늘 점심 뭐 먹지" });
    const h = harness({ messages: [m] });
    await pollOnce(h.deps);
    expect(h.runs).toEqual([]);
    expect(h.calls).toHaveLength(1);
    expect(h.saved.at(-1)?.cursors.D1).toBe(m.ts);
  });

  it("다른 기기가 이미 ⏳ 를 달았으면 실행도 답글도 하지 않는다", async () => {
    const m = msg(-5);
    const h = harness({ messages: [m], reacted: [`${m.ts} ${REACTION.claimed}`] });
    await pollOnce(h.deps);
    expect(h.runs).toEqual([]);
    expect(h.calls.filter((c) => c.startsWith("post"))).toEqual([]);
    expect(h.saved.at(-1)?.processed).toEqual([]);
  });

  it("이미 처리한 메시지는 리액션도 시도하지 않는다", async () => {
    const m = msg(-5);
    const h = harness({ messages: [m], state: { cursors: { D1: CURSOR }, processed: [`D1:${m.ts}`] } });
    await pollOnce(h.deps);
    expect(h.runs).toEqual([]);
    expect(h.calls).toHaveLength(1);
  });

  it("발신자 검증에 실패하면 실행하지 않고 사유만 남긴다 — 본문은 남기지 않는다", async () => {
    const m = msg(-5, { user: "U2" });
    const h = harness({ messages: [m] });
    await pollOnce(h.deps);
    expect(h.runs).toEqual([]);
    expect(h.calls).toHaveLength(1);
    expect(h.logs).toEqual([`거절 D1 ${m.ts} sender`]);
    expect(h.logs.join("\n")).not.toContain("오늘");
  });

  it("10분이 지난 명령은 실행하지 않고 만료 답글과 ❌ 를 단다", async () => {
    const m = msg(-601);
    const h = harness({ messages: [m] });
    await pollOnce(h.deps);
    expect(h.runs).toEqual([]);
    expect(h.calls.find((c) => c.startsWith("post"))).toContain("만료된 명령입니다");
    expect(h.calls.at(-1)).toBe(`react+ ${m.ts} ${REACTION.failed}`);
    expect(h.saved.at(-1)?.processed).toEqual([`D1:${m.ts}`]);
  });

  it("최신순으로 와도 오래된 것부터 처리하고 커서는 가장 최근 ts 가 된다", async () => {
    const older = msg(-20);
    const newer = msg(-5);
    const h = harness({ messages: [newer, older] });
    await pollOnce(h.deps);
    expect(h.calls.filter((c) => c.startsWith("post")).map((c) => c.split(" ")[1])).toEqual([older.ts, newer.ts]);
    expect(h.saved.at(-1)?.cursors.D1).toBe(newer.ts);
  });

  it("답글 전송이 실패하면 오류를 던지되 커서는 저장하고, 다음 폴링은 ⏳ 때문에 다시 실행하지 않는다", async () => {
    const m = msg(-5);
    const h = harness({ messages: [m], failOn: "post" });
    await expect(pollOnce(h.deps)).rejects.toMatchObject({ name: "SlackApiError", code: "invalid_auth" });
    expect(h.runs).toEqual(["today"]);
    expect(h.saved.at(-1)).toEqual({ cursors: { D1: m.ts }, processed: [] });

    const again = harness({ messages: [m], state: { cursors: { D1: CURSOR }, processed: [] }, reacted: [`${m.ts} ${REACTION.claimed}`] });
    await pollOnce(again.deps);
    expect(again.runs).toEqual([]);
  });

  it("읽기가 실패하면 상태를 바꾸지 않고 오류를 던진다", async () => {
    const h = harness({ failOn: "history" });
    await expect(pollOnce(h.deps)).rejects.toBeInstanceOf(SlackApiError);
    expect(h.saved).toEqual([]);
    expect(h.deps.state.cursors.D1).toBe(CURSOR);
  });

  it("처리 기록은 최근 것만 남긴다", async () => {
    const processed = Array.from({ length: PROCESSED_LIMIT }, (_, i) => `D1:${i}`);
    const m = msg(-5);
    const h = harness({ messages: [m], state: { cursors: { D1: CURSOR }, processed } });
    await pollOnce(h.deps);
    const after = h.saved.at(-1)?.processed ?? [];
    expect(after).toHaveLength(PROCESSED_LIMIT);
    expect(after[0]).toBe("D1:1");
    expect(after.at(-1)).toBe(`D1:${m.ts}`);
  });
});

describe("closeInterrupted", () => {
  const by = (name: string, users = ["U1"]) => ({ name, users });

  it("⏳ 만 남은 내 명령을 다시 실행하지 않고 ❌ 로 닫는다", async () => {
    const stuck = msg(-300, { text: "퇴근", reactions: [by(REACTION.claimed)] });
    const h = harness({ messages: [stuck] });
    expect(await closeInterrupted(h.deps)).toBe(1);
    expect(h.runs).toEqual([]);
    expect(h.calls[0]).toBe(`history D1 ${(NOW_SEC - 86400).toFixed(6)} 50`);
    expect(h.calls[1]).toContain(`post ${stuck.ts} 중단됨`);
    expect(h.calls.slice(2)).toEqual([`react- ${stuck.ts} ${REACTION.claimed}`, `react+ ${stuck.ts} ${REACTION.failed}`]);
    expect(h.logs).toEqual([`중단 정리 D1 ${stuck.ts}`]);
  });

  it("결과가 이미 달렸거나, 남이 단 ⏳ 이거나, 리액션이 없는 메시지는 건드리지 않는다", async () => {
    const h = harness({
      messages: [
        msg(-300, { reactions: [by(REACTION.claimed), by(REACTION.done)] }),
        msg(-310, { reactions: [by(REACTION.claimed), by(REACTION.failed)] }),
        msg(-320, { reactions: [by(REACTION.claimed, ["U2"])] }),
        msg(-330, { user: "U2", reactions: [by(REACTION.claimed)] }),
        msg(-340),
      ],
    });
    expect(await closeInterrupted(h.deps)).toBe(0);
    expect(h.calls).toHaveLength(1);
  });

  it("방금 선점된 명령은 다른 Mac 이 실행 중일 수 있어 2분이 지나야 닫는다", async () => {
    const recent = harness({ messages: [msg(-119, { reactions: [by(REACTION.claimed)] })] });
    expect(await closeInterrupted(recent.deps)).toBe(0);
    const old = harness({ messages: [msg(-121, { reactions: [by(REACTION.claimed)] })] });
    expect(await closeInterrupted(old.deps)).toBe(1);
  });
});
