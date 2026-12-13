export type UnsafeSqlRunner = {
  unsafe(sqlText: string, params?: unknown[]): PromiseLike<unknown>;
};
