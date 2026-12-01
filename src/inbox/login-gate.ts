/** 같은 비밀번호로 로그인이 연속 실패해 더 시도하지 않는 상태. 비밀번호를 다시 저장하면 풀린다. */
export class LoginBlockedError extends Error {
  constructor() {
    super("같은 비밀번호로 로그인이 연속 실패해 요청하지 않았다");
    this.name = "LoginBlockedError";
  }
}

/**
 * 틀린 비밀번호로 JADE 에 계속 로그인하면 계정이 잠길 수 있다. 같은 비밀번호(지문으로 비교)로 limit 번
 * 연속 실패하면 그 비밀번호로는 더 요청하지 않는다. 데몬은 사람이 보고 멈춰 주지 않으므로 스스로 막는다.
 */
export class LoginGate {
  private failures = 0;
  private failedWith: string | undefined;

  constructor(
    private readonly isLoginFailure: (e: unknown) => boolean,
    private readonly limit = 3,
  ) {}

  async run<T>(fingerprint: string, fn: () => Promise<T>): Promise<T> {
    if (this.failures >= this.limit && this.failedWith === fingerprint) throw new LoginBlockedError();
    try {
      const result = await fn();
      this.failures = 0;
      this.failedWith = undefined;
      return result;
    } catch (e) {
      if (this.isLoginFailure(e)) {
        this.failures = this.failedWith === fingerprint ? this.failures + 1 : 1;
        this.failedWith = fingerprint;
      }
      throw e;
    }
  }
}
