/** 面向人展示与自然语言交互统一使用的中国上海时区 */
export const SHANGHAI_TIME_ZONE = 'Asia/Shanghai';

const SHANGHAI_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: SHANGHAI_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const ISO_WITH_TZ_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const EXPLICIT_TZ_SUFFIX_RE = /(?:Z|z|[+-]\d{2}:?\d{2})$/;
const NAIVE_SHANGHAI_RE =
  /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?$/;

function trimSubMilliseconds(iso: string): string {
  return iso.replace(/\.(\d{3})\d+/, '.$1');
}

function isIsoWithTzString(value: unknown): value is string {
  return typeof value === 'string' && ISO_WITH_TZ_RE.test(value);
}

/**
 * 把 `Date` 或带时区的日期时间字符串格式化为上海时间 `YYYY-MM-DD HH:mm:ss`。
 * 无法解析的字符串会原样返回。
 *
 * @param input 待格式化的 `Date` 或日期时间字符串
 * @returns 上海时区时间文本（`YYYY-MM-DD HH:mm:ss`）
 */
export function formatShanghaiDateTime(input: Date | string): string {
  const date = input instanceof Date ? input : new Date(trimSubMilliseconds(input));
  if (Number.isNaN(date.getTime())) {
    return typeof input === 'string' ? input : '';
  }

  let year = '';
  let month = '';
  let day = '';
  let hour = '';
  let minute = '';
  let second = '';

  for (const part of SHANGHAI_FORMATTER.formatToParts(date)) {
    switch (part.type) {
      case 'year':
        year = part.value;
        break;
      case 'month':
        month = part.value;
        break;
      case 'day':
        day = part.value;
        break;
      case 'hour':
        hour = part.value;
        break;
      case 'minute':
        minute = part.value;
        break;
      case 'second':
        second = part.value;
        break;
    }
  }

  return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
}

/**
 * 把 `Date` 或带时区的日期时间字符串转换到上海时区的自然月标识（`YYYY-MM`）。
 * 无法解析时返回空串。
 */
export function formatShanghaiYearMonth(input: Date | string): string {
  const formatted = formatShanghaiDateTime(input);
  return /^\d{4}-\d{2}-/.test(formatted) ? formatted.slice(0, 7) : '';
}

/**
 * 把 AI 工具参数或筛选条件中的上海时间（或带时区的 ISO 8601 字符串）转换为发往接口/数据库的 UTC ISO 8601 字符串。
 * 无时区的时间字符串统一按上海时间（`UTC+08:00`）理解；无法识别的值原样返回交由下游校验。
 *
 * @param input 上海时间文本（如 `2026-11-30 15:42:52`）或 ISO 8601 字符串
 * @returns UTC ISO 8601 字符串或原值
 */
export function parseShanghaiOrIsoToUtc(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    return input;
  }

  if (EXPLICIT_TZ_SUFFIX_RE.test(trimmed)) {
    const parsed = new Date(trimSubMilliseconds(trimmed));
    return Number.isNaN(parsed.getTime()) ? input : parsed.toISOString();
  }

  const match = NAIVE_SHANGHAI_RE.exec(trimmed);
  if (!match) {
    return input;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] ? Number(match[4]) : 0;
  const minute = match[5] ? Number(match[5]) : 0;
  const second = match[6] ? Number(match[6]) : 0;
  const ms = match[7] ? Number(match[7].slice(0, 3).padEnd(3, '0')) : 0;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return input;
  }

  // 先在纯 UTC 日历上核对年月日，拦截如 2026-02-31 的无效日历日期
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return input;
  }

  // 上海时间固定为 UTC+8，转 UTC 时小时减 8
  return new Date(Date.UTC(year, month - 1, day, hour - 8, minute, second, ms)).toISOString();
}

/**
 * 递归把 AI 工具返回值中的时间字段统一转换为上海时间 `YYYY-MM-DD HH:mm:ss`（返回新对象，不修改入参）。
 * 对于仅含时间/空值的 `*Utc` 字段，在不与同名键冲突的前提下同步去掉 `Utc` 后缀，避免模型误以为该值仍为 UTC。
 *
 * @param value 工具返回的任意 JSON 值
 * @returns 时间字段已转换为上海时间的新值
 */
export function normalizeToolTimestampsToShanghai(value: unknown): unknown {
  if (value instanceof Date) {
    return formatShanghaiDateTime(value);
  }
  if (typeof value === 'string') {
    return ISO_WITH_TZ_RE.test(value) ? formatShanghaiDateTime(value) : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeToolTimestampsToShanghai(item));
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(obj)) {
      const nextValue = normalizeToolTimestampsToShanghai(entryValue);
      const shouldStripUtcSuffix =
        key.endsWith('Utc') &&
        key.length > 3 &&
        (entryValue === null || entryValue instanceof Date || isIsoWithTzString(entryValue));
      const candidateKey = shouldStripUtcSuffix ? key.slice(0, -3) : key;
      const targetKey =
        shouldStripUtcSuffix && !(candidateKey in obj) && !(candidateKey in normalized)
          ? candidateKey
          : key;
      normalized[targetKey] = nextValue;
    }
    return normalized;
  }
  return value;
}
