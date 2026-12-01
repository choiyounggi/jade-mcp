import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LoginError } from "../src/client.js";
import type { TodayStatus } from "../src/features.js";
import { dispatch, formatToday, type DispatchDeps } from "../src/inbox/dispatch.js";
import { LoginBlockedError } from "../src/inbox/login-gate.js";
import { PunchBlockedError, type PunchPlan } from "../src/punch.js";
import { buildInboxPlist, INBOX_LABEL } from "../src/inbox/launchd.js";
import { emptyState, loadState, saveState } from "../src/inbox/state.js";
import { NeedsOnboardingError, UnsafeRuntimeError } from "../src/runtime.js";

// OS 임시 폴더 대신 git 이 무시하는 node_modules/.cache 아래에 만든다.
const CACHE = join(import.meta.dirname, "..", "node_modules", ".cache");
const dirs: string[] = [];

async function tempDir(): Promise<string> {
  await mkdir(CACHE, { recursive: true });
  const dir = await mkdtemp(join(CACHE, "jade-inbox-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("inbox state", () => {
  it("저장한 상태를 그대로 읽고, 파일은 0600·폴더는 0700 이며 임시 파일이 남지 않는다", async () => {
    const dir = join(await tempDir(), "nested");
    const path = join(dir, "inbox-state.json");
    const state = { cursors: { D1: "1800000000.000100" }, processed: ["D1:1800000000.000100"] };
    await saveState(path, state);
    expect(await loadState(path)).toEqual(state);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect(await readdir(dir)).toEqual(["inbox-state.json"]);
  });

  it("다시 저장하면 앞의 내용을 덮어쓴다", async () => {
    const path = join(await tempDir(), "inbox-state.json");
    await saveState(path, { cursors: { D1: "1.0" }, processed: [] });
    await saveState(path, { cursors: { D1: "2.0" }, processed: ["D1:2.0"] });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ cursors: { D1: "2.0" }, processed: ["D1:2.0"] });
  });

  it("파일이 없거나 JSON 이 깨졌으면 빈 상태로 시작한다", async () => {
    const dir = await tempDir();
    expect(await loadState(join(dir, "none.json"))).toEqual(emptyState());
    const broken = join(dir, "broken.json");
    await writeFile(broken, "{ not json");
    expect(await loadState(broken)).toEqual(emptyState());
  });

  it("형식이 다른 값은 버린다", async () => {
    const path = join(await tempDir(), "odd.json");
    await writeFile(path, JSON.stringify({ cursors: { D1: 5, D2: "3.0" }, processed: ["a", 7, null] }));
    expect(await loadState(path)).toEqual({ cursors: { D2: "3.0" }, processed: ["a"] });
    await writeFile(path, "null");
    expect(await loadState(path)).toEqual(emptyState());
  });
});

const TODAY: TodayStatus = { workDate: "20261201", clockIn: "09:15", clockOut: "", workTime: "--:--", canRecord: true };

const PLAN = { kind: "in", workDate: "20261201", notices: [] } as unknown as PunchPlan;

/** 쓰지 않는 의존성이 불리면 테스트가 실패한다. */
function deps(over: Partial<DispatchDeps> = {}): DispatchDeps & { calls: string[] } {
  const calls: string[] = [];
  const unexpected = (name: string) => async () => {
    throw new Error(`불리면 안 되는 호출: ${name}`);
  };
  const wrap = <K extends keyof DispatchDeps>(name: K): DispatchDeps[K] =>
    (async (...args: unknown[]) => {
      calls.push(`${name} ${args.map((a) => (typeof a === "string" ? a : "plan")).join(" ")}`.trim());
      return ((over[name] ?? unexpected(name)) as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as DispatchDeps[K];
  return { calls, fetchToday: wrap("fetchToday"), preparePunch: wrap("preparePunch"), commitPunch: wrap("commitPunch") };
}

describe("dispatch", () => {
  it("오늘 근태를 요약한다 — 비어 있는 시각은 - 로 쓴다", async () => {
    const reply = await dispatch({ kind: "today" }, deps({ fetchToday: async () => TODAY }));
    expect(reply).toEqual({ ok: true, text: "근무일 2026-12-01\n출근 09:15 · 퇴근 -\n근무시간 --:--" });
  });

  it("근무일 형식이 예상과 다르면 받은 값을 그대로 쓴다", () => {
    expect(formatToday({ ...TODAY, workDate: "" })).toContain("근무일 \n");
    expect(formatToday({ ...TODAY, workDate: "2026.12.01" })).toContain("근무일 2026.12.01");
  });

  it("계정 미설정·로그인 실패·낡은 Node 는 각자의 안내 문구로 답한다", async () => {
    const fail = (e: Error) =>
      dispatch({ kind: "today" }, deps({ fetchToday: async () => Promise.reject(e) }));
    expect(await fail(new NeedsOnboardingError("계정 설정 파일이 없다"))).toMatchObject({ ok: false, text: expect.stringContaining("계정 설정이 필요합니다") });
    expect(await fail(new LoginError("x"))).toMatchObject({ ok: false, text: expect.stringContaining("로그인에 실패했습니다") });
    expect(await fail(new UnsafeRuntimeError("x"))).toMatchObject({ ok: false, text: expect.stringContaining("Node") });
  });

  it("예외 원문은 답글에 옮기지 않는다", async () => {
    const secret = "JSESSIONID=abc123 https://jade.example/internal";
    for (const e of [new Error(secret), new LoginError(secret), new NeedsOnboardingError(secret)]) {
      const reply = await dispatch({ kind: "today" }, deps({ fetchToday: async () => Promise.reject(e) }));
      expect(reply.ok).toBe(false);
      expect(reply.text).not.toContain("JSESSIONID");
      expect(reply.text).not.toContain("jade.example");
    }
  });
});

describe("dispatch 출퇴근", () => {
  const saved = { recordedAt: "2026.12.01 18:31", message: "저장되었습니다" };

  it("출근은 in, 퇴근은 out 으로 검증한 뒤 바로 저장하고 기록 시각을 답한다", async () => {
    const d = deps({ preparePunch: async () => PLAN, commitPunch: async () => saved });
    expect(await dispatch({ kind: "clock_out" }, d)).toEqual({ ok: true, text: "퇴근 기록 완료 — 2026.12.01 18:31\n저장되었습니다" });
    expect(d.calls).toEqual(["preparePunch out", "commitPunch plan"]);

    const d2 = deps({ preparePunch: async () => PLAN, commitPunch: async () => saved });
    expect((await dispatch({ kind: "clock_in" }, d2)).text).toContain("출근 기록 완료");
    expect(d2.calls[0]).toBe("preparePunch in");
  });

  it("검증에서 막히면 사유를 답하고 저장하지 않는다", async () => {
    const d = deps({ preparePunch: async () => Promise.reject(new PunchBlockedError("허용된 IP 에서 접속하지 않아 출퇴근을 기록할 수 없다")) });
    const reply = await dispatch({ kind: "clock_in" }, d);
    expect(reply).toEqual({ ok: false, text: "출근을 기록하지 않았습니다. 허용된 IP 에서 접속하지 않아 출퇴근을 기록할 수 없다" });
    expect(d.calls).toEqual(["preparePunch in"]);
  });

  it("JADE 가 확인을 요구하는 안내가 있으면 저장하지 않고 안내를 보여 준다", async () => {
    const d = deps({ preparePunch: async () => ({ ...PLAN, notices: ["근무계획 시간 전입니다. 저장하시겠습니까?"] }) });
    const reply = await dispatch({ kind: "clock_out" }, d);
    expect(reply.ok).toBe(false);
    expect(reply.text).toContain("퇴근을 기록하지 않았습니다");
    expect(reply.text).toContain("- 근무계획 시간 전입니다. 저장하시겠습니까?");
    expect(d.calls).toEqual(["preparePunch out"]);
  });

  it("저장 직전 재검증에서 막히면 기록 안 됨, 그 밖의 저장 실패는 기록 여부 미확인으로 답한다", async () => {
    const blocked = deps({ preparePunch: async () => PLAN, commitPunch: async () => Promise.reject(new PunchBlockedError("출근 기록을 먼저 해야 한다")) });
    expect(await dispatch({ kind: "clock_out" }, blocked)).toEqual({ ok: false, text: "퇴근을 기록하지 않았습니다. 출근 기록을 먼저 해야 한다" });

    const unknown = deps({ preparePunch: async () => PLAN, commitPunch: async () => Promise.reject(new TypeError("fetch failed https://jade.example")) });
    const reply = await dispatch({ kind: "clock_out" }, unknown);
    expect(reply.ok).toBe(false);
    expect(reply.text).toContain("기록 여부를 확인하지 못했습니다");
    expect(reply.text).not.toContain("jade.example");
  });

  it("검증 단계의 로그인·계정·차단 오류는 기록하지 않았다고 밝히고 원문을 옮기지 않는다", async () => {
    for (const [e, want] of [
      [new LoginError("JSESSIONID=abc"), "로그인에 실패했습니다"],
      [new NeedsOnboardingError("x"), "계정 설정이 필요합니다"],
      [new LoginBlockedError(), "더 시도하지 않습니다"],
      [new Error("JSESSIONID=abc"), "요청에 실패했습니다"],
    ] as const) {
      const reply = await dispatch({ kind: "clock_in" }, deps({ preparePunch: async () => Promise.reject(e) }));
      expect(reply.ok).toBe(false);
      expect(reply.text).toContain("출근을 기록하지 않았습니다");
      expect(reply.text).toContain(want);
      expect(reply.text).not.toContain("JSESSIONID");
    }
  });
});

describe("buildInboxPlist", () => {
  const xml = buildInboxPlist({ programArguments: ["/bin/sh", "/a b/inbox.sh", "inbox", "run"], workingDirectory: "/a b & c", logDir: "/logs" });

  it("비정상 종료일 때만 다시 띄우는 상주 에이전트다", () => {
    expect(xml).toContain(`<key>Label</key><string>${INBOX_LABEL}</string>`);
    expect(xml).toContain("<key>RunAtLoad</key><true/>");
    expect(xml).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key><false\/>\s*<\/dict>/);
    expect(xml).not.toContain("StartCalendarInterval");
  });

  it("인자·경로를 XML 이스케이프하고 gcal 과 다른 로그 파일을 쓴다", () => {
    expect(xml).toContain("<string>/a b/inbox.sh</string>");
    expect(xml).toContain("<string>/a b &amp; c</string>");
    expect(xml).toContain("<string>/logs/inbox.out.log</string>");
    expect(xml).toContain("<string>/logs/inbox.err.log</string>");
  });

  it("plutil 검사를 통과한다", () => {
    expect(() => execFileSync("plutil", ["-lint", "-"], { input: xml })).not.toThrow();
  });
});
