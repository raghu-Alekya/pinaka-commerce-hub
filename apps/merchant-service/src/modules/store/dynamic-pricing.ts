import { BadRequestException } from '@nestjs/common';

export type PricingRule = {
  row_id: string;
  type?: string;
  start_day?: string;
  end_day?: string;
  start: string;
  end: string;
  price_type: 'fixed' | 'percentage';
  calculation?: 'adjustment';
  value: string;
  status: 'active' | 'inactive';
  is_deleted?: boolean; // Read compatibility for rules saved before status replaced this flag.
};
export type PricingData = { schedule_type: 'type' | 'date'; rules: PricingRule[] };

export function pricingRuleKey(scheduleType: PricingData['schedule_type'], rule: PricingRule): string {
  return scheduleType === 'type'
    ? JSON.stringify([rule.type, rule.start, rule.end])
    : JSON.stringify([rule.start_day, rule.end_day, rule.start, rule.end]);
}

export function hasDuplicatePricingRule(data: PricingData, other?: PricingData): boolean {
  if (other && data.schedule_type !== other.schedule_type) return false;
  const keys = new Set<string>();
  if (other) for (const rule of Array.isArray(other.rules) ? other.rules : []) {
    if (!rule.is_deleted) keys.add(pricingRuleKey(data.schedule_type, rule));
  }
  for (const rule of data.rules) {
    if (rule.is_deleted) continue;
    const key = pricingRuleKey(data.schedule_type, rule);
    if (keys.has(key)) return true;
    keys.add(key);
  }
  return false;
}

const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;

export function validatePricingData(input: unknown): PricingData {
  const data = input as PricingData;
  if (!data || !['type', 'date'].includes(data.schedule_type) || !Array.isArray(data.rules) || !data.rules.length)
    throw new BadRequestException('schedule_type and at least one rule are required');
  const ids = new Set<string>();
  for (const rule of data.rules) {
    if (!rule || typeof rule.row_id !== 'string' || !rule.row_id.trim() || ids.has(rule.row_id)) throw new BadRequestException('Each rule needs a unique row_id');
    ids.add(rule.row_id);
    if (!timePattern.test(rule.start) || !timePattern.test(rule.end)) throw new BadRequestException('Invalid rule time');
    if (rule.start === rule.end) throw new BadRequestException('Start Time and End Time must be different');
    if (!['fixed', 'percentage'].includes(rule.price_type) || !(rule.price_type === 'percentage' ? /^-?\d+(\.\d{1,2})?$/.test(String(rule.value)) : /^\d+(\.\d{1,2})?$/.test(String(rule.value)))) throw new BadRequestException('Invalid rule price');
    if (rule.calculation !== undefined && rule.calculation !== 'adjustment') throw new BadRequestException('Invalid calculation type');
    if (rule.price_type === 'percentage' && rule.calculation === 'adjustment' && Number(rule.value) < -100) throw new BadRequestException('Percentage change cannot be less than -100');
    if (rule.price_type === 'percentage' && rule.calculation !== 'adjustment' && Number(rule.value) > 100) throw new BadRequestException('Legacy discount cannot exceed 100');
    if (!['active', 'inactive'].includes(rule.status) || (rule.is_deleted !== undefined && typeof rule.is_deleted !== 'boolean')) throw new BadRequestException('Invalid rule status');
    if (data.schedule_type === 'type' && !['Everyday', ...weekdays].includes(rule.type ?? '')) throw new BadRequestException('Invalid weekday');
    if (data.schedule_type === 'date' && (!datePattern.test(rule.start_day ?? '') || !datePattern.test(rule.end_day ?? '') || !validDate(rule.start_day!) || !validDate(rule.end_day!) || rule.start_day! > rule.end_day!)) throw new BadRequestException('Invalid date range');
  }
  if (hasDuplicatePricingRule(data)) throw new BadRequestException(data.schedule_type === 'date'
    ? 'A pricing rule with the same Start Day, End Day, Start Time, and End Time already exists'
    : 'A pricing rule with the same day and time already exists');
  const rules = data.rules.filter((rule) => !rule.is_deleted).map(({ is_deleted: _legacyDeleted, ...rule }) => rule);
  if (!rules.length) throw new BadRequestException('At least one rule is required');
  return { schedule_type: data.schedule_type, rules };
}

function validDate(date: string): boolean {
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === date;
}

function localParts(now: Date, timezone: string): { date: string; day: string; time: string } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'long' }).formatToParts(now);
  } catch {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'long' }).formatToParts(now);
  }
  const part = (key: string) => parts.find((item) => item.type === key)?.value ?? '';
  return { date: `${part('year')}-${part('month')}-${part('day')}`, day: part('weekday'), time: `${part('hour')}:${part('minute')}` };
}

export function effectivePrice(base: string, timezone: string, setups: PricingData[], now = new Date(), decimalPlaces = 2): { price: string; ruleId: string | null } {
  const local = localParts(now, timezone);
  const previous = new Date(`${local.date}T00:00:00Z`);
  previous.setUTCDate(previous.getUTCDate() - 1);
  const previousDate = previous.toISOString().slice(0, 10);
  const previousDay = weekdays[previous.getUTCDay()];
  for (const setup of setups) {
    if (!setup || !Array.isArray(setup.rules)) continue;
    for (const rule of setup.rules) {
      if (rule.status !== 'active' || rule.is_deleted) continue;
      const overnight = rule.start > rule.end;
      const currentWindow = local.time >= rule.start && (overnight || local.time <= rule.end);
      const priorWindow = overnight && local.time <= rule.end;
      const matches = setup.schedule_type === 'date'
        ? (currentWindow && local.date >= (rule.start_day ?? '') && local.date <= (rule.end_day ?? '')) || (priorWindow && previousDate >= (rule.start_day ?? '') && previousDate <= (rule.end_day ?? ''))
        : (currentWindow && (rule.type === 'Everyday' || rule.type === local.day)) || (priorWindow && (rule.type === 'Everyday' || rule.type === previousDay));
      if (!matches) continue;
      const amount = Number(base);
      if (!Number.isFinite(amount)) break;
      const calculated = rule.price_type === 'fixed' ? Number(rule.value) : amount * (rule.calculation === 'adjustment' ? 1 + Number(rule.value) / 100 : 1 - Number(rule.value) / 100);
      return { price: calculated.toFixed(Math.max(0, Math.min(6, decimalPlaces))), ruleId: rule.row_id };
    }
  }
  return { price: base, ruleId: null };
}
