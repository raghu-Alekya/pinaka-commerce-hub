import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';

type ReportQuery = Pick<DataSource, 'query'>;
import { PosRepository } from './pos.repository';
import { shiftCloseVariance } from './shift.types';
import {
  CashbackSettings,
  ReportOrder,
  ReportPayment,
  SafeDropRow,
  VendorPayoutRow,
  formatTimestamp,
  prepareShiftData,
  roundMoney,
  dailyShiftSummary,
} from './shift-report.calculations';
import { shiftDebug } from './shift-debug.log';

const SHIFT_ORDERS_SQL = `
      SELECT order_id::text AS order_id, client_order_id, status, total::float8 AS total,
             customer_name, payment_method_title, line_items, fee_lines, created_at
        FROM public.store_orders
       WHERE shift_id = $1 OR local_shift_id = $1
          OR shift_id = (
            SELECT COALESCE(NULLIF(CASE WHEN lower(meta.meta_name) IN ('shift_number', 'shiftnumber') THEN meta.meta_value #>> '{}' END, ''), meta.meta_value->>'shift_num', meta.meta_value->>'shiftNumber', meta.meta_value->>'shift_number', to_jsonb(shift)->>'shift_number', to_jsonb(shift)->>'shiftNumber')
              FROM public.pos_shifts shift
              LEFT JOIN public.pos_shift_meta meta
                ON meta.shift_id = shift.id
               AND lower(meta.meta_name) IN ('shift_number', 'shiftnumber', 'shift_timing')
               AND meta.status = 'ACTIVE'
             WHERE shift.id::text = $1
             ORDER BY CASE WHEN lower(meta.meta_name) = 'shift_timing' THEN 1 ELSE 0 END, meta.meta_name
             LIMIT 1
          )
          OR local_shift_id = (
            SELECT COALESCE(NULLIF(CASE WHEN lower(meta.meta_name) IN ('shift_number', 'shiftnumber') THEN meta.meta_value #>> '{}' END, ''), meta.meta_value->>'shift_num', meta.meta_value->>'shiftNumber', meta.meta_value->>'shift_number', to_jsonb(shift)->>'shift_number', to_jsonb(shift)->>'shiftNumber')
              FROM public.pos_shifts shift
              LEFT JOIN public.pos_shift_meta meta
                ON meta.shift_id = shift.id
               AND lower(meta.meta_name) IN ('shift_number', 'shiftnumber', 'shift_timing')
               AND meta.status = 'ACTIVE'
             WHERE shift.id::text = $1
             ORDER BY CASE WHEN lower(meta.meta_name) = 'shift_timing' THEN 1 ELSE 0 END, meta.meta_name
             LIMIT 1
          )
          OR EXISTS (
            SELECT 1
              FROM public.store_orders_meta order_meta
             WHERE order_meta.order_id = store_orders.order_id
               AND lower(order_meta.meta_key) IN ('shift_id', 'local_shift_id', '_pos_shift_id')
               AND order_meta.meta_value #>> '{}' IN (
                 $1,
                 (SELECT COALESCE(NULLIF(CASE WHEN lower(meta.meta_name) IN ('shift_number', 'shiftnumber') THEN meta.meta_value #>> '{}' END, ''), meta.meta_value->>'shift_num', meta.meta_value->>'shiftNumber', meta.meta_value->>'shift_number', to_jsonb(shift)->>'shift_number', to_jsonb(shift)->>'shiftNumber')
                    FROM public.pos_shifts shift
                    LEFT JOIN public.pos_shift_meta meta
                      ON meta.shift_id = shift.id
                     AND lower(meta.meta_name) IN ('shift_number', 'shiftnumber', 'shift_timing')
                     AND meta.status = 'ACTIVE'
                   WHERE shift.id::text = $1
                   ORDER BY CASE WHEN lower(meta.meta_name) = 'shift_timing' THEN 1 ELSE 0 END, meta.meta_name
                   LIMIT 1)
               )
          )
          OR EXISTS (
            SELECT 1
              FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(to_jsonb(store_orders)->'meta_data') = 'array'
                     THEN to_jsonb(store_orders)->'meta_data' ELSE '[]'::jsonb END
              ) AS order_meta(value)
             WHERE order_meta.value->>'key' IN ('shift_id', 'local_shift_id', '_pos_shift_id')
               AND order_meta.value->>'value' IN (
                 $1,
                 (SELECT COALESCE(NULLIF(CASE WHEN lower(meta.meta_name) IN ('shift_number', 'shiftnumber') THEN meta.meta_value #>> '{}' END, ''), meta.meta_value->>'shift_num', meta.meta_value->>'shiftNumber', meta.meta_value->>'shift_number', to_jsonb(shift)->>'shift_number', to_jsonb(shift)->>'shiftNumber')
                    FROM public.pos_shifts shift
                    LEFT JOIN public.pos_shift_meta meta
                      ON meta.shift_id = shift.id
                     AND lower(meta.meta_name) IN ('shift_number', 'shiftnumber', 'shift_timing')
                     AND meta.status = 'ACTIVE'
                   WHERE shift.id::text = $1
                   ORDER BY CASE WHEN lower(meta.meta_name) = 'shift_timing' THEN 1 ELSE 0 END, meta.meta_name
                   LIMIT 1)
               )
          )
       ORDER BY created_at ASC, order_id ASC
    `;

type ShiftRow = {
  id: string;
  store_id: string;
  device_id: string | null;
  created_by: string | null;
  status: string | null;
  opening_balance: string | number | null;
  closing_balance: string | number | null;
  over_short: string | number | null;
  opened_at: Date | string | null;
  closed_at: Date | string | null;
};

type EmployeeRow = {
  id: string;
  user_id: string | null;
  first_name: string | null;
  last_name: string | null;
};

type QueryError = { code?: string; driverError?: { code?: string } };

/**
 * WordPress `Pinaka_Shifts_Api_Controller::get_shifts_by_id_callback`.
 *
 * WooCommerce posts are stored in this service as:
 * shifts            -> pos_shifts + pos_shift_meta
 * shop orders       -> store_orders.line_items
 * payments          -> store_pos_payments (entry_type payment)
 * safedrops         -> pos_safe_drop_transactions, then pos_shift_transactions SAFE_DROP
 * vendor_payments   -> store_pos_payments payment_type vendor_payment, then VENDOR_PAYMENT transactions
 * void_items        -> store_orders line items flagged void
 * cashback settings -> store_pos_configurations cashback_settings
 * users             -> employees
 */
@Injectable()
export class ShiftReportService {
  constructor(@Inject(PosRepository) private readonly shifts: Pick<PosRepository, 'requireDataSource' | 'getShiftView'>) {}

  /** Calculate the current till without persisting a report, using the caller's transaction. */
  static async readTillAmount(reader: ReportQuery, shiftId: string, dataSource: DataSource): Promise<number> {
    const reports = new ShiftReportService({
      requireDataSource: () => dataSource,
      getShiftView: async () => { throw new Error('Shift view is unavailable in the till reader'); },
    });
    const { tillAmount } = await reports.assembleShiftReport(shiftId, undefined, reader);
    return roundMoney(tillAmount);
  }

  async getEmployeeName(employeeId: string | null | undefined): Promise<string | null> {
    const id = String(employeeId || '').trim();
    if (!id) return null;
    const employee = await this.loadEmployee(this.shifts.requireDataSource(), id);
    return this.employeeName(employee) || null;
  }

  async getCurrentShift(merchantId: string, storeId: string) {
    const db = this.shifts.requireDataSource();
    const [selected]: Array<{
      id: string; timezone: string | null; is_restaurant: boolean; shift_emp: string[] | null; shift_absent_emp: string[] | null;
    }> = await db.query(
      `SELECT shift.id, store.timezone, shift.shift_emp, shift.shift_absent_emp,
              lower(btrim(store_type.name)) = 'restaurant' AS is_restaurant
         FROM public.stores store
         JOIN public.merchants merchant ON merchant.id = store.merchant_id
         LEFT JOIN public.store_types store_type ON store_type.id = store.store_type_id
         JOIN public.pos_shifts shift
           ON shift.store_id IN (store.id::text, store.store_code)
          AND shift.merchant_id IN (merchant.id::text, merchant.merchant_code)
        WHERE store.id::text = $1 AND merchant.id::text = $2
        ORDER BY shift.created_at DESC NULLS LAST, shift.opened_at DESC NULLS LAST, shift.id DESC
        LIMIT 1`,
      [storeId, merchantId],
    );
    if (!selected) throw new NotFoundException('No shift found for this store');

    const { shift, report, meta } = await this.assembleShiftReport(selected.id);
    const formatter = new Intl.DateTimeFormat('sv-SE', {
      timeZone: selected.timezone || 'UTC',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    const startTime = shift.opened_at ? formatter.format(new Date(shift.opened_at)) : '';
    const endTime = shift.closed_at ? formatter.format(new Date(shift.closed_at)) : '';
    const timing = meta.get('shift_timing') as
      { shift_num?: number; name?: string; start?: string; end?: string } | undefined;

    const response = { ...report };
    if (selected.is_restaurant) {
      delete response.till_amount;
      delete response.opening_balance;
    }

    return {
      ...response,
      shift_date: this.metaText(meta, 'shift_date') || startTime.slice(0, 10),
      start_time: startTime,
      end_time: endTime,
      shift_status: shift.status?.toLowerCase() || 'open',
      shift_emp: selected.shift_emp ?? [],
      shift_absent_emp: selected.shift_absent_emp ?? [],
      shift_timings: timing ? {
        id: timing.shift_num,
        name: timing.name,
        start_time: timing.start,
        end_time: timing.end,
      } : [],
    };
  }

  async getShiftById(shiftId: string | undefined, employeeId?: string): Promise<Record<string, unknown>> {
    const { shift, report, tillAmount } = await this.assembleShiftReport(shiftId, employeeId);
    // Use the close formula whenever a counted cash value is available.
    const view = await this.shifts.getShiftView(shift.id);
    const countedCash = view?.closing_balance ?? view?.declared_cash;
    if (view && countedCash != null) {
      report.over_short = shiftCloseVariance(countedCash, view.expected_cash_in_drawer, view.opening_safe_cash);
    }
    if (tillAmount > 0) {
      shiftDebug('db', { action: 'getShiftById', table: 'pos_shift_meta', op: 'upsert', shift_id: shift.id, meta_name: 'shift_post_till_amount_value', till_amount: tillAmount });
      await this.saveTillAmount(this.shifts.requireDataSource(), shift.id, tillAmount);
    }
    return report;
  }

  /**
   * Read-only close check. Uses the same till as get-shift and does not write.
   * Over/short compares all counted cash with the drawer till plus safe cash.
   */
  async previewClose(shiftId: string, actualClosingCash: number): Promise<{
    shiftId: string;
    actualClosingCash: number;
    expectedTillAmount: number;
    expectedClosingCash: number;
    overShort: number;
    payoutTotal: number;
    tubeTotalAmount: number;
  }> {
    const actual = roundMoney(Number(actualClosingCash));
    if (!Number.isFinite(actual)) throw new BadRequestException('closing_cash_actual must be a number');
    const { shift, report, tillAmount, meta } = await this.assembleShiftReport(shiftId);
    const expectedTillAmount = roundMoney(tillAmount);
    const openingSafeCash = roundMoney(this.metaNumber(meta, 'opening_safe_cash'));
    const expectedClosingCash = roundMoney(expectedTillAmount + openingSafeCash);
    const tubeTotalAmount = roundMoney(this.metaNumber(meta, 'tube_total_amount'));
    return {
      shiftId: shift.id,
      actualClosingCash: actual,
      expectedTillAmount,
      expectedClosingCash,
      overShort: roundMoney(actual - expectedClosingCash),
      payoutTotal: roundMoney(Number(report.payout_total) || 0),
      tubeTotalAmount,
    };
  }

  async getDailyShiftSummary(storeId: string | undefined, pageInput?: string, perPageInput?: string) {
    const id = storeId?.trim();
    if (!id) throw new BadRequestException('store_id or x-store-id is required');
    const db = this.shifts.requireDataSource();
    const [store] = await db.query('SELECT timezone FROM public.stores WHERE id::text=$1', [id]);
    if (!store) throw new NotFoundException('Store not found');
    let formatter: Intl.DateTimeFormat;
    try { formatter = new Intl.DateTimeFormat('en-CA', { timeZone: store.timezone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }); }
    catch { throw new BadRequestException('Store timezone is invalid'); }
    const parsePage = (value: string | undefined, fallback: number, name: string) => {
      if (value === undefined) return fallback;
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1)
        throw new BadRequestException(`${name} must be a positive integer`);
      return Number(value);
    };
    const page = parsePage(pageInput, 1, 'page');
    const per_page = parsePage(perPageInput, 10, 'per_page');
    const offset = (page - 1) * per_page;
    if (!Number.isSafeInteger(offset)) throw new BadRequestException('Pagination offset is too large');
    const timeZone = store.timezone || 'UTC';
    // Page by store-local day to keep each day's totals complete.
    const [count] = await db.query(
      `SELECT count(DISTINCT (created_at AT TIME ZONE $2)::date)::text AS total
         FROM public.pos_shifts WHERE store_id::text=$1`, [id, timeZone]);
    const total = Number(count.total);
    const shifts = await this.rows<ShiftRow & { created_at: Date | string }>(db,
      `WITH days AS (
         SELECT DISTINCT (created_at AT TIME ZONE $2)::date AS day
           FROM public.pos_shifts WHERE store_id::text=$1
          ORDER BY day DESC LIMIT $3 OFFSET $4
       )
       SELECT s.id, s.store_id, s.device_id, s.created_by, s.status, s.opening_balance, s.closing_balance,
              s.over_short, s.opened_at, s.closed_at, s.created_at
         FROM public.pos_shifts s JOIN days d ON (s.created_at AT TIME ZONE $2)::date=d.day
        WHERE s.store_id::text=$1 ORDER BY s.created_at DESC, s.id DESC`, [id, timeZone, per_page, offset]);
    const records: Array<{ date: string; report: Record<string, unknown>; orders: ReportOrder[]; payments: ReportPayment[] }> = [];
    // Match orders once for the full shift set to avoid rescanning legacy order metadata per batch.
    const orderRows = shifts.length ? await this.rows<ReportOrder & {shift_id: string}>(db,
          `WITH keys AS MATERIALIZED (
             SELECT shift.id AS shift_id, legacy.number AS legacy_number
               FROM public.pos_shifts shift
               LEFT JOIN LATERAL (
                 SELECT COALESCE(NULLIF(CASE WHEN lower(meta.meta_name) IN ('shift_number','shiftnumber') THEN meta.meta_value #>> '{}' END, ''),
                   meta.meta_value->>'shift_num', meta.meta_value->>'shiftNumber', meta.meta_value->>'shift_number',
                   to_jsonb(shift)->>'shift_number', to_jsonb(shift)->>'shiftNumber') AS number
                   FROM public.pos_shifts source
                   LEFT JOIN public.pos_shift_meta meta ON meta.shift_id=source.id
                    AND lower(meta.meta_name) IN ('shift_number','shiftnumber','shift_timing') AND meta.status='ACTIVE'
                  WHERE source.id=shift.id
                  ORDER BY CASE WHEN lower(meta.meta_name)='shift_timing' THEN 1 ELSE 0 END, meta.meta_name LIMIT 1
               ) legacy ON true
              WHERE shift.id=ANY($1::text[]) AND shift.store_id::text=$2
           ), refs AS (
             SELECT shift_id, shift_id AS ref FROM keys
             UNION SELECT shift_id, legacy_number FROM keys WHERE legacy_number IS NOT NULL
           ), scoped AS NOT MATERIALIZED (
             SELECT id, order_id, shift_id, local_shift_id, meta_data, client_order_id, status,
                    total, customer_name, payment_method_title, line_items, fee_lines, created_at
               FROM public.store_orders
           ), matches AS (
             SELECT o.id AS row_id, r.shift_id FROM scoped o
               CROSS JOIN LATERAL (VALUES (o.shift_id), (o.local_shift_id)) v(ref)
               JOIN refs r ON r.ref=v.ref
             UNION
             SELECT o.id AS row_id, r.shift_id FROM scoped o
               JOIN public.store_orders_meta m ON m.order_id=o.order_id
               JOIN refs r ON r.ref=m.meta_value #>> '{}'
              WHERE lower(m.meta_key) IN ('shift_id','local_shift_id','_pos_shift_id')
             UNION
             SELECT o.id AS row_id, r.shift_id FROM scoped o
               CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(o.meta_data)='array'
                 THEN o.meta_data ELSE '[]'::jsonb END) m(value)
               JOIN refs r ON r.ref=m.value->>'value'
              WHERE m.value->>'key' IN ('shift_id','local_shift_id','_pos_shift_id')
           )
           SELECT m.shift_id, o.order_id::text AS order_id, o.client_order_id, o.status,
                  o.total::float8 AS total, o.customer_name, o.payment_method_title, o.line_items, o.fee_lines, o.created_at
             FROM matches m JOIN scoped o ON o.id=m.row_id
            ORDER BY o.created_at, o.order_id`, [shifts.map(shift => shift.id), id]) : [];
    const ordersByShift = new Map<string, typeof orderRows>();
    for (const row of orderRows) {
      const rows = ordersByShift.get(row.shift_id) || [];
      rows.push(row);
      ordersByShift.set(row.shift_id, rows);
    }
    if (shifts.length) {
      const ids = shifts.map(shift => shift.id);
      const [metaRows, paymentRows, drawerRows, dropRows, voidRows] = await Promise.all([
        this.rows<{shift_id: string; meta_name: string; meta_value: unknown}>(db,
          `SELECT shift_id, meta_name, meta_value FROM public.pos_shift_meta
             WHERE shift_id=ANY($1::text[])
             ORDER BY CASE WHEN status='ACTIVE' THEN 1 ELSE 0 END, meta_name`, [ids]),
        this.rows<ReportPayment & {shift_id: string}>(db,
          `SELECT shift_id, id::text AS id, order_id::text AS order_id, client_order_id,
                   payment_type::text AS payment_type, payment_method, payment_method_title,
                   amount::float8 AS amount, refund_amount::float8 AS refund_amount, metadata,
                   payment_at, entry_type, is_void, status
              FROM public.store_pos_payments WHERE shift_id=ANY($1::text[]) AND deleted_at IS NULL
              ORDER BY payment_at, created_at, id`, [ids]),
        this.rows<{shift_id: string; id: string; transaction_type: string; total_sum: number; json_payload: Record<string, unknown> | null; status: string; created_at: Date}>(db,
          `SELECT shift_id, id::text AS id, transaction_type, total_sum::float8 AS total_sum, json_payload, status, created_at
              FROM public.pos_shift_transactions WHERE shift_id=ANY($1::text[]) AND status='ACTIVE'
              ORDER BY created_at, id`, [ids]),
        this.rows<{shift_id: string; id: string; safe_data: Record<string, unknown> | null; created_at: Date}>(db,
          `SELECT shift_id, id::text AS id, safe_data, created_at FROM public.pos_safe_drop_transactions
             WHERE shift_id=ANY($1::text[]) ORDER BY created_at, id`, [ids]),
        this.rows<{shift_id: string; client_order_id: string; item_id: string; item_qty: string}>(db,
          `SELECT lower(shift_id) AS shift_id, client_order_id, item_id, item_qty::text AS item_qty
             FROM public.pos_void_items_events WHERE store_id::text=$1 AND lower(shift_id)=ANY($2::text[])`, [id, ids.map(v => v.toLowerCase())]),
      ]);
      for (const shift of shifts) {
        const meta = new Map(metaRows.filter(r => r.shift_id === shift.id).map(r => [r.meta_name, r.meta_value]));
        const orders = (ordersByShift.get(shift.id) || []).map(r => ({ ...r, total: Number(r.total || 0), refunded: 0, fee_lines: r.fee_lines ?? [] }));
        const payments = paymentRows.filter(r => r.shift_id === shift.id).map(r => ({ ...r, amount: Number(r.amount || 0), refund_amount: Number(r.refund_amount || 0) }));
        const drawer = drawerRows.filter(r => r.shift_id === shift.id);
        const drops = dropRows.filter(r => r.shift_id === shift.id).map(r => this.safeDropFromRecord(r.id, r.safe_data, r.created_at));
        const seen = new Set(drops.map(r => r.id));
        for (const row of drawer.filter(r => r.transaction_type === 'SAFE_DROP')) {
          const payload = row.json_payload || {};
          const linked = String(payload.safe_drop_id || '');
          if ((linked && seen.has(linked)) || seen.has(row.id)) continue;
          drops.push(this.safeDropFromRecord(linked || row.id, { ...payload, total_cash: payload.total_cash ?? row.total_sum }, row.created_at));
        }
        const opening = this.metaText(meta, 'shift_updated') === 'shift_updated'
          ? this.metaNumber(meta, 'shift_updated_balance')
          : this.metaNumber(meta, 'opening_balance', this.number(shift.opening_balance));
        const { report } = prepareShiftData({
          shiftId: shift.id, title: '', userId: '', userName: '', assignedStaff: '',
          startTime: '', endTime: '', openingBalance: opening,
          openingSafeCash: this.metaNumber(meta, 'opening_safe_cash'),
          closingBalance: this.metaNumber(meta, 'closing_balance', this.number(shift.closing_balance)),
          notes: '', closingNotes: '', shiftStatus: '', overShort: 0, openedAt: shift.opened_at,
          orders, payments, safeDrops: drops, vendorPayouts: [], cashbackSettings: null, drawerTransactions: drawer,
        });
        const inline = Array.isArray(report.void_items) ? report.void_items as Array<Record<string, unknown>> : [];
        const voidKeys = new Set(inline.map(v => `${v.order_id}|${v.item_id}|${v.quantity}`));
        let voidCount = inline.length;
        for (const v of voidRows.filter(r => r.shift_id === shift.id.toLowerCase())) {
          const key = `${v.client_order_id}|${v.item_id}|${v.item_qty}`;
          if (!voidKeys.has(key)) voidCount++;
          voidKeys.add(key);
        }
        report.void_items_count = voidCount;
        const parts = formatter.formatToParts(new Date(shift.created_at));
        const part = (type: string) => parts.find(p => p.type === type)?.value;
        records.push({ date: `${part('year')}-${part('month')}-${part('day')}`, report, orders, payments });
      }
    }
    return { success: true, page, per_page, total, total_pages: Math.ceil(total / per_page), data: dailyShiftSummary(records) };
  }

  async getShiftsByDate(storeId: string | undefined, date: string | undefined) {
    const id = storeId?.trim();
    if (!id) throw new BadRequestException('store_id or x-store-id is required');
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
      throw new BadRequestException('date must be a valid YYYY-MM-DD date');
    }
    const db = this.shifts.requireDataSource();
    const [store] = await db.query('SELECT timezone FROM public.stores WHERE id::text=$1', [id]);
    if (!store) throw new NotFoundException('Store not found');
    const timeZone = store.timezone || 'UTC';
    try { new Intl.DateTimeFormat('en', { timeZone }).format(); }
    catch { throw new BadRequestException('Store timezone is invalid'); }
    const shifts: Array<{ id: string }> = await db.query(
      `SELECT id FROM public.pos_shifts WHERE store_id::text=$1
       AND (created_at AT TIME ZONE $3)::date=$2::date ORDER BY created_at DESC,id DESC`, [id,date,timeZone],
    );
    const data: Record<string, unknown>[] = [];
    for (let index = 0; index < shifts.length; index += 3) {
      data.push(...await Promise.all(shifts.slice(index, index + 3).map(async shift => {
        const result = await this.assembleShiftReport(shift.id);
        if (result.shift.store_id !== id) throw new ForbiddenException('Shift does not belong to this store');
        const report = result.report;
        const summary = dailyShiftSummary([{ date, report, orders: result.orders, payments: result.payments }])[0];
        const cash = Number(summary.cash), card = Number(summary.card), ebt = Number(summary.ebt);
        return {
          shift_id: shift.id, user_name: report.user_name,
          start_time: report.start_time, end_time: report.end_time,
          orders_count: summary.total_orders, cancelled_orders: summary.cancelled_orders,
          total_sale_amount: roundMoney(cash + card + ebt),
          opening_balance: summary.opening_balance, closing_balance: summary.closing_balance,
          cash_total: cash, ebt_total: ebt, card_total: card,
          refund_total: summary.refund, payout_total: summary.payouts,
          void_items_count: summary.void_items, shift_status: report.shift_status,
        };
      })));
    }
    return { success: true, count: data.length, data };
  }

  private async assembleShiftReport(shiftId: string | undefined, employeeId?: string, reader?: ReportQuery): Promise<{
    db: ReportQuery;
    shift: ShiftRow;
    report: Record<string, unknown>;
    meta: Map<string, unknown>;
    tillAmount: number;
    orders: ReportOrder[];
    payments: ReportPayment[];
  }> {
    const id = shiftId?.trim() || '';
    if (!id) throw new BadRequestException('Shift ID is required');
    const employee = employeeId?.trim() || '';
    const db = reader ?? this.shifts.requireDataSource();
    const shift = await this.loadShift(db, id);
    if (!shift) throw new NotFoundException('Shift not found');

    const meta = await this.loadMeta(db, shift.id);
    if (employee && !await this.shiftBelongsToEmployee(db, shift, meta, employee)) {
      throw new ForbiddenException('Shift is not associated with this employee');
    }

    const orders = await this.getShiftOrders(db, shift.id);
    const payments = await this.getShiftPayments(db, shift.id);
    await this.attachRefunds(db, orders);
    const safeDrops = await this.getShiftSafeDrops(db, shift.id);
    const vendorPayouts = await this.getShiftVendorPayoutsTotal(db, shift.id);
    const drawerTransactions = await this.getShiftDrawerTransactions(db, shift.id);
    const settings = await this.loadCashbackSettings(db, shift.store_id);
    const user = await this.loadEmployee(db, this.metaText(meta, 'user_id') || shift.created_by || '');
    const updated = this.metaText(meta, 'shift_updated') === 'shift_updated';
    const opening = updated
      ? this.metaNumber(meta, 'shift_updated_balance')
      : this.metaNumber(meta, 'opening_balance', this.number(shift.opening_balance));
    const status = (this.metaText(meta, 'status') || shift.status || 'open').toLowerCase();
    const { report, tillAmount } = prepareShiftData({
      shiftId: shift.id,
      title: this.metaText(meta, 'title') || `Shift ${shift.id}`,
      userId: this.metaText(meta, 'user_id') || shift.created_by || '',
      userName: this.employeeName(user) || this.metaText(meta, 'cashier_name'),
      assignedStaff: this.metaText(meta, 'assigned_staff'),
      startTime: this.metaText(meta, 'start_time') || formatTimestamp(shift.opened_at),
      endTime: this.metaText(meta, 'end_time') || formatTimestamp(shift.closed_at),
      openingBalance: opening,
      openingSafeCash: this.metaNumber(meta, 'opening_safe_cash'),
      closingBalance: this.metaNumber(meta, 'closing_balance', this.number(shift.closing_balance)),
      notes: this.metaText(meta, 'opening_note') || this.metaText(meta, 'notes') || this.metaText(meta, 'start_notes'),
      closingNotes: this.metaText(meta, 'closing_note') || this.metaText(meta, 'shift_closing_notes'),
      shiftStatus: status === 'closed' ? 'closed' : status,
      overShort: this.metaNumber(meta, 'over_short', this.number(shift.over_short)),
      openedAt: shift.opened_at,
      orders,
      payments,
      safeDrops,
      vendorPayouts,
      cashbackSettings: settings,
      drawerTransactions,
    });
    report.tube_total_amount = roundMoney(this.metaNumber(meta, 'tube_total_amount'));
    const recordedVoids = await this.getShiftVoidItems(db, shift.id, shift.store_id);
    const cancelledOrders = await this.getShiftCancelledOrders(db, shift.id);
    const cancelledOrderKeys = new Set(cancelledOrders.map(order => String(order.order_id ?? order.client_order_id ?? '')));
    for (const order of orders) {
      const status = String(order.status ?? '').trim().toLowerCase().replace(/^wc-/, '');
      const key = String(order.order_id ?? order.client_order_id ?? '');
      if (['cancelled', 'canceled'].includes(status) && key && !cancelledOrderKeys.has(key)) {
        cancelledOrders.push(order as unknown as Record<string, unknown>);
        cancelledOrderKeys.add(key);
      }
    }
    report.cancelled_orders = cancelledOrders;
    report.cancelled_orders_count = cancelledOrders.length;
    if (recordedVoids.length) {
      const inlineVoids = Array.isArray(report.void_items) ? report.void_items as Array<Record<string, unknown>> : [];
      const combined = [...inlineVoids];
      const keys = new Set(inlineVoids.map((item) => `${item.order_id}|${item.item_id}|${item.quantity}`));
      for (const item of recordedVoids) {
        const key = `${item.order_id}|${item.item_id}|${item.quantity}`;
        if (!keys.has(key)) combined.push(item);
        keys.add(key);
      }
      report.void_items = combined;
      report.void_items_count = combined.length;
    }
    return { db, shift, report, meta, tillAmount, orders, payments };
  }

  private async getShiftVoidItems(db: ReportQuery, shiftId: string, storeId: string): Promise<Array<Record<string, unknown>>> {
    const rows = await this.rows<{
      id: string; client_order_id: string; item_id: string; item_qty: string | number;
      event_timestamp: Date | string | null; product_name: string | null;
    }>(db, `
      SELECT event.id::text AS id, event.client_order_id, event.item_id,
             event.item_qty::text AS item_qty, event.event_timestamp,
             COALESCE(product.name, '') AS product_name
        FROM public.pos_void_items_events event
        LEFT JOIN LATERAL (
          SELECT matched.name
            FROM (
              SELECT CASE
                       WHEN lower(COALESCE(variant.name, variant.payload->>'name', '')) LIKE lower(parent.name) || ' - %'
                         OR lower(COALESCE(variant.name, variant.payload->>'name', '')) LIKE lower(parent.name) || ' %'
                       THEN COALESCE(NULLIF(variant.payload->>'name', ''), variant.name)
                       ELSE concat_ws(' - ', parent.name, COALESCE(NULLIF(variant.payload->>'name', ''), variant.name))
                     END AS name, 0 AS priority
                FROM public.store_product_items variant
                JOIN public.store_product_items parent
                  ON parent.store_id = variant.store_id
                 AND lower(parent.id::text) = lower(variant.payload->>'parent_id')
               WHERE variant.store_id::text = event.store_id::text
                 AND lower(COALESCE(variant.product_type, variant.payload->>'type', '')) = 'variation'
                 AND (lower(variant.id::text) = lower(event.item_id)
                   OR lower(variant.sku) = lower(event.item_id)
                   OR lower(variant.payload->>'id') = lower(event.item_id))
              UNION ALL
              SELECT CASE
                       WHEN lower(COALESCE(item.product_type, item.payload->>'type', '')) = 'variable'
                         AND jsonb_typeof(item.payload->'variations') = 'array'
                       THEN concat_ws(' - ', item.name, COALESCE(variation->>'name', variation->>'variant_name', variation->>'variantName'))
                       ELSE item.name
                     END AS name, 1 AS priority
                FROM public.store_product_items item
                LEFT JOIN LATERAL jsonb_array_elements(
                  CASE WHEN jsonb_typeof(item.payload->'variations') = 'array' THEN item.payload->'variations' ELSE '[]'::jsonb END
                ) variation ON (lower(variation->>'id') = lower(event.item_id)
                              OR lower(variation->>'sku') = lower(event.item_id)
                              OR lower(variation->>'variation_id') = lower(event.item_id))
               WHERE item.store_id::text = event.store_id::text
                 AND (lower(item.id::text) = lower(event.item_id)
                   OR lower(item.sku) = lower(event.item_id)
                   OR lower(item.payload->>'id') = lower(event.item_id)
                   OR variation IS NOT NULL)
            ) matched
           WHERE NULLIF(matched.name, '') IS NOT NULL
           ORDER BY matched.priority LIMIT 1
        ) product ON true
       WHERE event.store_id::text = $1 AND lower(event.shift_id) = lower($2)
       ORDER BY event.event_timestamp ASC, event.created_at ASC, event.id ASC
    `, [storeId, shiftId]);
    return rows.map((row) => ({
      void_id: row.id,
      title: row.product_name ?? '',
      order_id: row.client_order_id,
      item_id: row.item_id,
      quantity: String(row.item_qty ?? ''),
      product_name: row.product_name ?? '',
      shift_id: shiftId,
      timestamp: formatTimestamp(row.event_timestamp),
      date: formatTimestamp(row.event_timestamp),
    }));
  }

  private async getShiftCancelledOrders(db: ReportQuery, shiftId: string): Promise<Array<Record<string, unknown>>> {
    return this.rows<Record<string, unknown>>(db, `
      SELECT order_row.order_id::text AS order_id,
             order_row.client_order_id,
             COALESCE(to_jsonb(order_row)->>'status', to_jsonb(order_row)->>'order_status',
                      to_jsonb(order_row)->'orderout_order_payload'->>'status',
                      to_jsonb(order_row)->'request_payload'->>'status') AS status,
             order_row.total::float8 AS total,
             order_row.customer_name,
             order_row.payment_method_title,
             order_row.line_items,
             order_row.fee_lines,
             order_row.created_at
        FROM public.store_orders order_row
        JOIN public.pos_shifts shift ON shift.id::text = $1
        LEFT JOIN LATERAL (
          SELECT COALESCE(
                   NULLIF(CASE WHEN lower(meta.meta_name) IN ('shift_number', 'shiftnumber') THEN meta.meta_value #>> '{}' END, ''),
                   meta.meta_value->>'shift_num',
                   meta.meta_value->>'shiftNumber',
                   meta.meta_value->>'shift_number'
                 ) AS shift_number
            FROM public.pos_shift_meta meta
           WHERE meta.shift_id = shift.id
             AND lower(meta.meta_name) IN ('shift_number', 'shiftnumber', 'shift_timing')
             AND meta.status = 'ACTIVE'
           ORDER BY CASE WHEN lower(meta.meta_name) = 'shift_timing' THEN 1 ELSE 0 END, meta.meta_name
           LIMIT 1
        ) legacy_shift ON true
       WHERE (
           order_row.shift_id::text = $1
           OR order_row.local_shift_id::text = $1
           OR order_row.shift_id::text = COALESCE(legacy_shift.shift_number, to_jsonb(shift)->>'shift_number', to_jsonb(shift)->>'shiftNumber')
           OR order_row.local_shift_id::text = COALESCE(legacy_shift.shift_number, to_jsonb(shift)->>'shift_number', to_jsonb(shift)->>'shiftNumber')
           OR EXISTS (
             SELECT 1
               FROM public.store_orders_meta order_meta
              WHERE order_meta.order_id = order_row.order_id
                AND lower(order_meta.meta_key) IN ('shift_id', 'local_shift_id', '_pos_shift_id')
                AND order_meta.meta_value #>> '{}' IN (
                  $1, COALESCE(legacy_shift.shift_number, to_jsonb(shift)->>'shift_number', to_jsonb(shift)->>'shiftNumber')
                )
           )
           OR EXISTS (
             SELECT 1
               FROM jsonb_array_elements(
                 CASE WHEN jsonb_typeof(to_jsonb(order_row)->'meta_data') = 'array'
                      THEN to_jsonb(order_row)->'meta_data' ELSE '[]'::jsonb END
               ) AS order_meta(value)
              WHERE order_meta.value->>'key' IN ('shift_id', 'local_shift_id', '_pos_shift_id')
                AND order_meta.value->>'value' IN (
                  $1, COALESCE(legacy_shift.shift_number, to_jsonb(shift)->>'shift_number', to_jsonb(shift)->>'shiftNumber')
                )
           )
         )
         AND (
           lower(replace(COALESCE(to_jsonb(order_row)->>'status', ''), 'wc-', '')) IN ('cancelled', 'canceled')
           OR lower(replace(COALESCE(to_jsonb(order_row)->>'order_status', ''), 'wc-', '')) IN ('cancelled', 'canceled')
           OR lower(replace(COALESCE(to_jsonb(order_row)->'orderout_order_payload'->>'status', ''), 'wc-', '')) IN ('cancelled', 'canceled')
           OR lower(replace(COALESCE(to_jsonb(order_row)->'request_payload'->>'status', ''), 'wc-', '')) IN ('cancelled', 'canceled')
         )
       ORDER BY order_row.created_at ASC, order_row.order_id ASC
    `, [shiftId]);
  }

  private async loadShift(db: ReportQuery, shiftId: string): Promise<ShiftRow | null> {
    const rows = await this.rows<ShiftRow>(db, `
      SELECT id, store_id, device_id, created_by, status, opening_balance, closing_balance,
             over_short, opened_at, closed_at
        FROM public.pos_shifts
       WHERE id = $1
       LIMIT 1
    `, [shiftId]);
    return rows[0] ?? null;
  }

  private async loadMeta(db: ReportQuery, shiftId: string): Promise<Map<string, unknown>> {
    const rows = await this.rows<{ meta_name: string; meta_value: unknown; status: string }>(db, `
      SELECT meta_name, meta_value, status
        FROM public.pos_shift_meta
       WHERE shift_id = $1
       ORDER BY CASE WHEN status = 'ACTIVE' THEN 1 ELSE 0 END, meta_name
    `, [shiftId]);
    const meta = new Map<string, unknown>();
    for (const row of rows) meta.set(row.meta_name, row.meta_value);
    return meta;
  }

  private async getShiftOrders(db: ReportQuery, shiftId: string): Promise<ReportOrder[]> {
    const rows = await this.rows<ReportOrder>(db, SHIFT_ORDERS_SQL, [shiftId]);
    return rows.map((row) => ({ ...row, refunded: 0, total: Number(row.total || 0), fee_lines: row.fee_lines ?? [] }));
  }

  private async getShiftPayments(db: ReportQuery, shiftId: string): Promise<ReportPayment[]> {
    const rows = await this.rows<ReportPayment>(db, `
      SELECT id::text AS id, order_id::text AS order_id, client_order_id,
             payment_type::text AS payment_type, payment_method, payment_method_title,
             amount::float8 AS amount, refund_amount::float8 AS refund_amount, metadata,
             payment_at, entry_type, is_void, status
        FROM public.store_pos_payments
       WHERE shift_id = $1 AND deleted_at IS NULL
       ORDER BY payment_at ASC, created_at ASC, id ASC
    `, [shiftId]);
    return rows.map((row) => ({
      ...row,
      amount: Number(row.amount || 0),
      refund_amount: Number(row.refund_amount || 0),
      is_void: row.is_void === true,
    }));
  }

  private async attachRefunds(db: ReportQuery, orders: ReportOrder[]): Promise<void> {
    const ids = orders.map((order) => order.order_id).filter((id) => /^[0-9a-f-]{36}$/i.test(id));
    if (!ids.length) return;
    const rows = await this.rows<{ order_id: string; refunded: number }>(db, `
      SELECT order_id::text AS order_id,
             (
               COALESCE(SUM(refund_amount) FILTER (WHERE entry_type = 'payment'), 0)
               + COALESCE(SUM(amount) FILTER (
                   WHERE entry_type = 'refund'
                     AND COALESCE(metadata->>'daily_refund_tracking', 'false') <> 'true'
                 ), 0)
             )::float8 AS refunded
        FROM public.store_pos_payments
       WHERE order_id = ANY($1::uuid[])
         AND deleted_at IS NULL
         AND is_void = false
       GROUP BY order_id
    `, [ids]);
    const refunded = new Map(rows.map((row) => [row.order_id, Number(row.refunded || 0)]));
    for (const order of orders) order.refunded = refunded.get(order.order_id) || 0;
  }

  private async getShiftDrawerTransactions(db: ReportQuery, shiftId: string): Promise<Array<{ id: string; transaction_type: string; total_sum: number; json_payload: Record<string, unknown> | null; status: string }>> {
    const rows = await this.rows<{ id: string; transaction_type: string; total_sum: number; json_payload: Record<string, unknown> | null; status: string }>(db, `
      SELECT id::text AS id, transaction_type, total_sum::float8 AS total_sum, json_payload, status
        FROM public.pos_shift_transactions
       WHERE shift_id = $1 AND status = 'ACTIVE'
       ORDER BY created_at ASC, id ASC
    `, [shiftId]);
    return rows.map((row) => ({ ...row, total_sum: Number(row.total_sum || 0) }));
  }

  private async getShiftSafeDrops(db: ReportQuery, shiftId: string): Promise<SafeDropRow[]> {
    const stored = await this.rows<{ id: string; safe_data: Record<string, unknown> | null; created_at: Date | string | null }>(db, `
      SELECT id::text AS id, safe_data, created_at
        FROM public.pos_safe_drop_transactions
       WHERE shift_id = $1
       ORDER BY created_at ASC, id ASC
    `, [shiftId]);
    const drops = stored.map((row) => this.safeDropFromRecord(row.id, row.safe_data, row.created_at));
    const seen = new Set(drops.map((drop) => drop.id));
    const transactions = await this.rows<{ id: string; total_sum: number; json_payload: Record<string, unknown> | null; created_at: Date | string | null }>(db, `
      SELECT id::text AS id, total_sum::float8 AS total_sum, json_payload, created_at
        FROM public.pos_shift_transactions
       WHERE shift_id = $1 AND status = 'ACTIVE' AND transaction_type = 'SAFE_DROP'
       ORDER BY created_at ASC, id ASC
    `, [shiftId]);
    for (const row of transactions) {
      const payload = row.json_payload || {};
      const linked = String(payload.safe_drop_id || '');
      if (linked && seen.has(linked)) continue;
      if (seen.has(row.id)) continue;
      drops.push(this.safeDropFromRecord(linked || row.id, { ...payload, total_cash: payload.total_cash ?? row.total_sum }, row.created_at));
    }
    return drops;
  }

  private safeDropFromRecord(id: string, data: Record<string, unknown> | null, time: Date | string | null): SafeDropRow {
    const payload = data || {};
    const total = Number(payload.total_cash ?? payload.total ?? 0);
    return {
      id,
      total: Number.isFinite(total) ? total : 0,
      denominations: payload.safe_drop_denom ?? payload.denominations ?? payload._safedrops_data ?? null,
      note: String(payload.note ?? payload.safe_drop_note ?? ''),
      time: formatTimestamp(time),
    };
  }

  private async getShiftVendorPayoutsTotal(db: ReportQuery, shiftId: string): Promise<VendorPayoutRow[]> {
    const payments = await this.rows<ReportPayment>(db, `
      SELECT id::text AS id, order_id::text AS order_id, client_order_id,
             payment_type::text AS payment_type, payment_method, payment_method_title,
             amount::float8 AS amount, metadata, payment_at
        FROM public.store_pos_payments
       WHERE shift_id = $1
         AND deleted_at IS NULL
         AND is_void = false
         AND payment_type::text = 'vendor_payment'
       ORDER BY payment_at ASC, id ASC
    `, [shiftId]);
    const rows = payments.map((payment) => this.vendorFromPayment(payment));
    if (!rows.length) {
      const transactions = await this.rows<{ id: string; total_sum: number; json_payload: Record<string, unknown> | null; created_at: Date | string | null }>(db, `
        SELECT id::text AS id, total_sum::float8 AS total_sum, json_payload, created_at
          FROM public.pos_shift_transactions
         WHERE shift_id = $1 AND status = 'ACTIVE' AND transaction_type = 'VENDOR_PAYMENT'
         ORDER BY created_at ASC, id ASC
      `, [shiftId]);
      for (const row of transactions) rows.push(this.vendorFromPayload(row.id, Number(row.total_sum || 0), row.json_payload, row.created_at));
    }
    const saved = await this.rows<{ id: string; amount: number; description: string; payment_mode: string; vendor_name: string; vendor_id: string; created_at: Date }>(db, `
      SELECT p.id::text AS id,p.amount::float8 AS amount,p.description,p.payment_mode,p.vendor_name,p.vendor_id::text AS vendor_id,p.created_at
      FROM public.store_vendor_payments p JOIN public.pos_shifts s ON s.id=p.shift_id
      WHERE p.shift_id=$1 AND p.store_id::text=s.store_id AND p.merchant_id::text=s.merchant_id
        AND p.is_deleted=false AND p.status='ACTIVE'
      ORDER BY p.created_at,p.id`, [shiftId]);
    for (const payment of saved) rows.push(this.vendorFromPayload(payment.id, payment.amount, {
      note: payment.description, payment_method: payment.payment_mode, vendor_name: payment.vendor_name, vendor_id: payment.vendor_id,
    }, payment.created_at));
    await this.attachVendorNames(db, rows);
    return rows;
  }

  private vendorFromPayment(payment: ReportPayment): VendorPayoutRow {
    const metadata = payment.metadata || {};
    const source = metadata.source_payload && typeof metadata.source_payload === 'object'
      ? metadata.source_payload as Record<string, unknown>
      : {};
    return this.vendorFromPayload(payment.id, Number(payment.amount || 0), { ...source, ...metadata, payment_method: payment.payment_method }, payment.payment_at);
  }

  private vendorFromPayload(id: string, amount: number, payload: Record<string, unknown> | null, time: Date | string | null): VendorPayoutRow {
    const data = payload || {};
    return {
      id,
      amount,
      note: String(data.note ?? data.notes ?? data._vendor_payment_notes ?? ''),
      payment_method: String(data.payment_method ?? data._vendor_payment_method ?? ''),
      time: formatTimestamp(time),
      vendor_name: String(data.vendor_name ?? data.vendor ?? ''),
      service_type: String(data.service_type ?? data._vendor_payment_service_type ?? ''),
      vendor_id: String(data.vendor_id ?? data._vendor_id ?? ''),
    };
  }

  private async attachVendorNames(db: ReportQuery, rows: VendorPayoutRow[]): Promise<void> {
    const ids = [...new Set(rows.map((row) => row.vendor_id).filter((id) => /^[0-9a-f-]{36}$/i.test(id)))];
    if (!ids.length) return;
    const names = await this.rows<{ id: string; vendor_name: string }>(db, `
      SELECT id::text AS id, vendor_name
        FROM public.vendors
       WHERE id::text = ANY($1::text[])
    `, [ids]);
    const byId = new Map(names.map((row) => [row.id, row.vendor_name]));
    for (const row of rows) {
      if (!row.vendor_name && byId.has(row.vendor_id)) row.vendor_name = byId.get(row.vendor_id) || '';
    }
  }

  private async loadCashbackSettings(db: ReportQuery, storeId: string): Promise<CashbackSettings | null> {
    const rows = await this.rows<{ configuration_value: CashbackSettings }>(db, `
      SELECT configuration_value
        FROM public.store_pos_configurations
       WHERE store_id::text = $1 AND configuration_name = 'cashback_settings'
       LIMIT 1
    `, [storeId]);
    return rows[0]?.configuration_value ?? null;
  }

  private async loadEmployee(db: ReportQuery, employeeId: string): Promise<EmployeeRow | null> {
    if (!employeeId) return null;
    const rows = await this.rows<EmployeeRow>(db, `
      SELECT id::text AS id, user_id::text AS user_id, first_name, last_name
        FROM public.employees
       WHERE id::text = $1 OR user_id::text = $1
       LIMIT 1
    `, [employeeId]);
    if (rows.length || await this.columnExists(db, 'employees', 'user_id')) return rows[0] ?? null;
    const fallback = await this.rows<EmployeeRow>(db, `
      SELECT id::text AS id, NULL::text AS user_id, first_name, last_name
        FROM public.employees
       WHERE id::text = $1
       LIMIT 1
    `, [employeeId]);
    return fallback[0] ?? null;
  }

  private async shiftBelongsToEmployee(db: ReportQuery, shift: ShiftRow, meta: Map<string, unknown>, employeeId: string): Promise<boolean> {
    const wanted = employeeId.toLowerCase();
    const owners = [shift.created_by, this.metaText(meta, 'user_id'), this.metaText(meta, 'assigned_staff')]
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);
    if (owners.includes(wanted)) return true;
    const employee = await this.loadEmployee(db, employeeId);
    if (!employee) return false;
    const identities = [employee.id, employee.user_id].map((value) => String(value || '').trim().toLowerCase()).filter(Boolean);
    return owners.some((owner) => identities.includes(owner));
  }

  private async saveTillAmount(db: DataSource, shiftId: string, tillAmount: number): Promise<void> {
    const rounded = Math.round((tillAmount + Number.EPSILON) * 100) / 100;
    await db.transaction(async (manager) => {
      // Some deployed databases have duplicate shift meta rows and therefore
      // lack the unique index required by ON CONFLICT (shift_id, meta_name).
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [shiftId]);
      const updated: Array<{ id: string }> = await manager.query(`
        UPDATE public.pos_shift_meta
           SET meta_value = to_jsonb($2::numeric), status = 'ACTIVE'
         WHERE shift_id = $1 AND meta_name = 'shift_post_till_amount_value'
         RETURNING id
      `, [shiftId, rounded]);
      if (updated.length) return;
      await manager.query(`
        INSERT INTO public.pos_shift_meta (id, shift_id, meta_name, meta_value, status)
        VALUES ($1, $2, 'shift_post_till_amount_value', to_jsonb($3::numeric), 'ACTIVE')
      `, [randomUUID(), shiftId, rounded]);
    });
  }

  private async columnExists(db: ReportQuery, table: string, column: string): Promise<boolean> {
    const rows = await this.rows<{ found: boolean }>(db, `
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2
      ) AS found
    `, [table, column]);
    return rows[0]?.found === true;
  }

  private async rows<T>(db: ReportQuery, sql: string, params: unknown[]): Promise<T[]> {
    try {
      return await db.query(sql, params);
    } catch (error) {
      const code = (error as QueryError).driverError?.code || (error as QueryError).code;
      if (code === '42P01' || code === '42703' || code === '22P02') return [];
      throw error;
    }
  }

  private metaText(meta: Map<string, unknown>, key: string): string {
    const value = meta.get(key);
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return '';
  }

  private metaNumber(meta: Map<string, unknown>, key: string, fallback = 0): number {
    if (!meta.has(key)) return fallback;
    const amount = Number(meta.get(key));
    return Number.isFinite(amount) ? amount : fallback;
  }

  private number(value: string | number | null | undefined): number {
    const amount = Number(value ?? 0);
    return Number.isFinite(amount) ? amount : 0;
  }

  private employeeName(employee: EmployeeRow | null): string {
    if (!employee) return '';
    return `${employee.first_name || ''} ${employee.last_name || ''}`.trim();
  }
}
