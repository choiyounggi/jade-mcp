import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LoginError } from "../src/client.js";
import type { TodayStatus } from "../src/features.js";
import { dispatch, formatToday } from "../src/inbox/dispatch.js";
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

describe("dispatch", () => {
  it("오늘 근태를 요약한다 — 비어 있는 시각은 - 로 쓴다", async () => {
    const reply = await dispatch({ kind: "today" }, { fetchToday: async () => TODAY });
    expect(reply).toEqual({ ok: true, text: "근무일 2026-12-01\n출근 09:15 · 퇴근 -\n근무시간 --:--" });
  });

  it("근무일 형식이 예상과 다르면 받은 값을 그대로 쓴다", () => {
    expect(formatToday({ ...TODAY, workDate: "" })).toContain("근무일 \n");
    expect(formatToday({ ...TODAY, workDate: "2026.12.01" })).toContain("근무일 2026.12.01");
  });

  it("계정 미설정·로그인 실패·낡은 Node 는 각자의 안내 문구로 답한다", async () => {
    const fail = (e: Error) =>
      dispatch({ kind: "today" }, { fetchToday: async () => Promise.reject(e) });
    expect(await fail(new NeedsOnboardingError("계정 설정 파일이 없다"))).toMatchObject({ ok: false, text: expect.stringContaining("계정 설정이 필요합니다") });
    expect(await fail(new LoginError("x"))).toMatchObject({ ok: false, text: expect.stringContaining("로그인에 실패했습니다") });
    expect(await fail(new UnsafeRuntimeError("x"))).toMatchObject({ ok: false, text: expect.stringContaining("Node") });
  });

  it("예외 원문은 답글에 옮기지 않는다", async () => {
    const secret = "JSESSIONID=abc123 https://jade.example/internal";
    for (const e of [new Error(secret), new LoginError(secret), new NeedsOnboardingError(secret)]) {
      const reply = await dispatch({ kind: "today" }, { fetchToday: async () => Promise.reject(e) });
      expect(reply.ok).toBe(false);
      expect(reply.text).not.toContain("JSESSIONID");
      expect(reply.text).not.toContain("jade.example");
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
