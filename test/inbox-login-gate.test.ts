import { describe, expect, it } from "vitest";
import { LoginError } from "../src/client.js";
import { LoginBlockedError, LoginGate } from "../src/inbox/login-gate.js";
import { canRetryPassword } from "../src/setup.js";

const wrongPassword = () => Promise.reject(new LoginError("로그인 사전 확인 실패: JADE 오류: 비밀번호가 일치하지 않습니다"));

async function failTimes(gate: LoginGate, fingerprint: string, times: number): Promise<number> {
  let attempts = 0;
  for (let i = 0; i < times; i++) {
    await gate
      .run(fingerprint, () => {
        attempts++;
        return wrongPassword();
      })
      .catch(() => {});
  }
  return attempts;
}

describe("LoginGate", () => {
  it("같은 비밀번호로 3번 실패하면 4번째부터는 JADE 에 요청하지 않는다", async () => {
    const gate = new LoginGate(canRetryPassword);
    expect(await failTimes(gate, "pw1", 5)).toBe(3);
    await expect(gate.run("pw1", async () => "x")).rejects.toBeInstanceOf(LoginBlockedError);
  });

  it("비밀번호를 다시 저장하면(지문이 바뀌면) 다시 시도한다", async () => {
    const gate = new LoginGate(canRetryPassword);
    await failTimes(gate, "pw1", 3);
    expect(await gate.run("pw2", async () => "ok")).toBe("ok");
    expect(await gate.run("pw1", async () => "ok")).toBe("ok");
  });

  it("중간에 성공하면 실패 횟수를 처음부터 센다", async () => {
    const gate = new LoginGate(canRetryPassword);
    await failTimes(gate, "pw1", 2);
    await gate.run("pw1", async () => "ok");
    expect(await failTimes(gate, "pw1", 2)).toBe(2);
    expect(await gate.run("pw1", async () => "ok")).toBe("ok");
  });

  it("네트워크 오류·일반 오류는 세지 않는다", async () => {
    const gate = new LoginGate(canRetryPassword);
    for (const e of [new LoginError("로그인 사전 확인 실패: fetch failed"), new Error("서버 오류"), new TypeError("fetch failed")]) {
      for (let i = 0; i < 4; i++) await gate.run("pw1", () => Promise.reject(e)).catch(() => {});
    }
    expect(await gate.run("pw1", async () => "ok")).toBe("ok");
  });

  it("차단 오류에는 비밀번호 지문을 싣지 않는다", async () => {
    const gate = new LoginGate(canRetryPassword);
    await failTimes(gate, "fingerprint-abc", 3);
    const error = await gate.run("fingerprint-abc", async () => "x").catch((e: unknown) => e);
    expect(String((error as Error).message)).not.toContain("fingerprint-abc");
  });
});
