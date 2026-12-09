/** API 边界共享的宽容转换：服务端缺字段时不让整页渲染崩溃。 */
export const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};

export const asNumber = (value: unknown, fallback = 0) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};

export const asString = (value: unknown, fallback = '') =>
  typeof value === 'string' ? value : fallback;
