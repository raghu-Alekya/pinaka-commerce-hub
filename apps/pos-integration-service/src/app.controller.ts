import { shiftCloseVariance } from './shift.types';
import { StoreVendorPaymentEntity } from '../../merchant-service/src/entities/store-vendor-payment.entity';
import { Inject, Controller, Get, Post, Put, Delete, Body, Param, Query, Headers, NotFoundException, BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { PosRepository } from './pos.repository';
import { PosConfigRepository } from './pos-config.repository';
import { FastkeyItem } from './pos-config.entity';
import { MovementType } from './entities/cash-movement.entity';
import { describeUnmappedShiftKeys, normalizeShiftClose, normalizeShiftCreate, normalizeShiftUpdate } from './shift-request';
import { ShiftReportService } from './shift-report.service';
import { shiftDebug, shiftErrorDetails, summarizeShiftWrite } from './shift-debug.log';
import { type ShiftView, withStoreShiftFields } from './shift.types';
import { extractBearerToken, verifyAccessToken } from '@pch/auth';

const SHIFT_REQUEST_ALIASES = [
  ['merchant_id', 'merchantId'],
  ['store_id', 'storeId'],
  ['terminal_id', 'terminalId'],
  ['device_id', 'terminalId'],
  ['deviceId', 'terminalId'],
  ['shift_id', 'shiftId'],
  ['movement_type', 'movementType'],
  ['performed_by', 'performedBy'],
] as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Controller(['api/v1/store-vendor-payments', 'connector/api/v1/store-vendor-payments'])
export class PosVendorPaymentController {
  constructor(@Inject(PosRepository) private readonly shifts: PosRepository) {}

  @Get()
  async list(@Query('merchant_id') merchantId?: string, @Query('store_id') storeId?: string, @Query('shift_id') shiftId?: string, @Headers('authorization') authorization?: string) {
    const scope = this.authenticatedScope(authorization);
    this.assertRequestedScope(scope, merchantId, storeId);
    const payments = await StoreVendorPaymentEntity.listPayments(this.shifts.requireDataSource(), scope.merchantId, scope.storeId, shiftId);
    return { success: true, merchant_id: merchantId, store_id: storeId, shift_id: shiftId?.trim(), count: payments.length, payments };
  }

  @Get('by-store')
  async listByStore(@Query('merchant_id') merchantId?: string, @Query('store_id') storeId?: string) {
    const payments = await StoreVendorPaymentEntity.listStorePayments(this.shifts.requireDataSource(), merchantId, storeId);
    return { success: true, merchant_id: merchantId, store_id: storeId, count: payments.length, payments };
  }

  @Put(':id')
  async update(@Param('id') id: string, @Body() body: Record<string, unknown>, @Headers('authorization') authorization?: string) {
    const scope = this.authenticatedScope(authorization);
    return { success: true, message: 'Vendor payment updated',
      payment: await StoreVendorPaymentEntity.changePayment(this.shifts.requireDataSource(), id, body, false, scope) };
  }

  @Delete(':id')
  async remove(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const scope = this.authenticatedScope(authorization);
    return { success: true, message: 'Vendor payment soft-deleted',
      payment: await StoreVendorPaymentEntity.changePayment(this.shifts.requireDataSource(), id, {}, true, scope) };
  }

  @Post()
  async create(@Body() body: Record<string, unknown>, @Headers('authorization') authorization?: string) {
    const scope = this.authenticatedScope(authorization);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException('Provide a payment JSON object');
    if (typeof body.shift_id !== 'string' || !body.shift_id.trim()) throw new BadRequestException('shift_id is required');
    this.assertRequestedScope(scope, body.merchant_id, body.store_id);
    const db = this.shifts.requireDataSource();
    const [shift] = await db.query(
      'SELECT created_by,merchant_id,store_id FROM public.pos_shifts WHERE id=$1', [body.shift_id.trim()]);
    if (!shift) throw new NotFoundException('Shift not found');
    this.assertRequestedScope(scope, shift.merchant_id, shift.store_id);
    if (!UUID_PATTERN.test(String(shift.created_by ?? ''))) throw new BadRequestException('Shift must have a valid employee UUID in created_by');
    return { success: true, message: 'Vendor payment created', payment: await StoreVendorPaymentEntity.createPayment(db, body,
      { id: shift.created_by, merchantId: scope.merchantId, storeId: scope.storeId }) };
  }

  private authenticatedScope(authorization?: string): { merchantId: string; storeId: string } {
    const token = verifyAccessToken(extractBearerToken(authorization));
    const merchantId = String(token.merchantId || '').trim();
    const storeId = String(token.storeId || '').trim();
    if (!merchantId || !storeId) {
      throw new UnauthorizedException('Bearer token must include merchantId and storeId claims');
    }
    return { merchantId, storeId };
  }

  private assertRequestedScope(
    scope: { merchantId: string; storeId: string },
    merchantId: unknown,
    storeId: unknown,
  ): void {
    if (typeof merchantId !== 'string' || typeof storeId !== 'string') {
      throw new BadRequestException('merchant_id and store_id are required');
    }
    if (merchantId.trim().toLowerCase() !== scope.merchantId.toLowerCase() ||
        storeId.trim().toLowerCase() !== scope.storeId.toLowerCase()) {
      throw new ForbiddenException('Payment scope does not match the authenticated session');
    }
  }

}

function normalizeShiftRequest<T extends object>(input: T): T {
  const request = { ...input } as T & Record<string, unknown>;
  for (const [snakeName, camelName] of SHIFT_REQUEST_ALIASES) {
    if (!(snakeName in request)) continue;
    if (camelName in request && !Object.is(request[snakeName], request[camelName])) {
      throw new BadRequestException(`Conflicting values for ${snakeName} and ${camelName}`);
    }
    Object.assign(request, { [camelName]: request[snakeName] });
    delete request[snakeName];
  }
  return request;
}

@Controller('api/v1/pos')
export class AppController {
  constructor(
    @Inject(PosRepository) private readonly posRepository: PosRepository,
    @Inject(PosConfigRepository) private readonly posConfigRepository: PosConfigRepository,
    @Inject(ShiftReportService) private readonly shiftReport: ShiftReportService,
  ) {}

  @Get('health')
  health() {
    return {
      status: 'ok',
      service: 'pos-integration-service',
      version: '2.0.0 (PCH Module 5)',
      timestamp: new Date().toISOString(),
    };
  }

  @Get('stores/:storeId/fastkeys')
  async getFastkeys(@Param('storeId') storeId: string) {
    const config = await this.posConfigRepository.getStoreConfig(storeId);
    return {
      success: true,
      storeId,
      fastkeys: config.fastkeys || [],
      version: config.version,
    };
  }

  @Put('stores/:storeId/fastkeys')
  async saveFastkeys(
    @Param('storeId') storeId: string,
    @Body('fastkeys') fastkeys: FastkeyItem[],
  ) {
    if (!Array.isArray(fastkeys)) {
      throw new BadRequestException('fastkeys must be an array');
    }
    const config = await this.posConfigRepository.updateFastkeys(storeId, fastkeys);
    return {
      success: true,
      message: 'Fast Keys saved successfully',
      storeId,
      fastkeys: config.fastkeys,
      version: config.version,
    };
  }

  @Post('activate')
  async activateTerminal(@Body('activationPin') pin: string) {
    if (!pin || pin.trim().length !== 6) {
      throw new BadRequestException('A valid 6-digit terminal activation PIN is required');
    }
    return {
      success: true,
      message: 'Sunmi POS Terminal Paired Successfully!',
      sessionToken: `jwt_pos_${Date.now()}_${pin}`,
      store: {
        id: 'STR-5001',
        merchantId: 'MCH-1001',
        storeName: 'Fresh Mart - Downtown Branch',
        storeType: 'GROCERY',
        currency: 'USD',
        taxRate: 8.25,
      },
      entitlements: ['POS', 'BARCODE_SCANNING', 'UBER_EATS', 'DOORDASH', 'PAYROLL', 'LOYALTY'],
    };
  }

  @Post(['shifts', 'shifts/open'])
  async openShift(@Body() request: Record<string, unknown>, @Headers('authorization') authorization?: string) {
    const actor = verifyAccessToken(extractBearerToken(authorization));
    return this.traceShift('POST /shifts', request, async () => {
      const write = normalizeShiftCreate(request);
      const requestedStoreId = write.master.store_id || actor.storeId;
      const requestedMerchantId = write.master.merchant_id || actor.merchantId;
      this.assertShiftTokenScope(actor, requestedStoreId, requestedMerchantId);
      write.master.store_id = requestedStoreId;
      write.master.merchant_id = requestedMerchantId;
      shiftDebug('normalized', { action: 'POST /shifts', save: summarizeShiftWrite(write) });
      const shift = await this.posRepository.createShift(write, actor);
      return {
        success: true,
        message: 'Shift created and opened successfully',

        shift: this.shiftWriteResponse(shift),
      };
    });
  }

  @Post('shifts/update')
  async updateShift(@Body() request: Record<string, unknown>, @Headers('authorization') authorization?: string) {
    return this.traceShift('POST /shifts/update', request, async () => {
      const write = normalizeShiftUpdate(request);
      shiftDebug('normalized', { action: 'POST /shifts/update', save: summarizeShiftWrite(write) });
      const shift = await this.posRepository.updateShift(write.shiftId, write, undefined, () => verifyAccessToken(extractBearerToken(authorization)));
      if (!shift) throw new NotFoundException(`Shift '${write.shiftId}' not found`);
      return {
        success: true,
        message: 'Shift updated successfully',
        shift_id: shift.id,
        shift: this.shiftWriteResponse(shift),
      };
    });
  }

  @Put('shifts/:shift_id')
  async updateShiftById(
    @Param('shift_id') shiftId: string,
    @Body() request: Record<string, unknown>,
    @Headers('authorization') authorization?: string,
  ) {
    return this.traceShift('PUT /shifts/:shift_id', { shift_id: shiftId, ...(request ?? {}) }, async () => {
      const write = normalizeShiftUpdate(request ?? {}, shiftId);
      shiftDebug('normalized', { action: 'PUT /shifts/:shift_id', save: summarizeShiftWrite(write) });
      const shift = await this.posRepository.updateShift(write.shiftId, write, undefined, () => verifyAccessToken(extractBearerToken(authorization)));
      if (!shift) throw new NotFoundException(`Shift '${write.shiftId}' not found`);
      return {
        success: true,
        message: 'Shift updated successfully',
        shift_id: shift.id,
        shift: this.shiftWriteResponse(shift),
      };
    });
  }

  @Post('shifts/cash-movement')
  async recordCashMovement(@Body() request: {
    shiftId?: string;
    shift_id?: string;
    storeId?: string;
    store_id?: string;
    movementType?: MovementType;
    movement_type?: MovementType;
    amount: number;
    performedBy?: string;
    performed_by?: string;
    reason?: string;
  }) {
    return this.traceShift('POST /shifts/cash-movement', request, async () => {
      const body = normalizeShiftRequest(request);
      if (!body.shiftId || !body.storeId || !body.amount) {
        throw new BadRequestException('shiftId, storeId, and amount are required');
      }
      const movement = await this.posRepository.recordCashMovement(body.shiftId, body.storeId, body.movementType || MovementType.SAFE_DROP, body.amount, body.performedBy || 'Manager', body.reason);
      return {
        success: true,
        message: `Cash movement '${movement.movementType}' recorded successfully!`,
        cashMovement: movement,
      };
    });
  }

  @Post('shifts/close')
  async closeShift(@Body() request: Record<string, unknown>, @Headers('authorization') authorization?: string) {
    const actor = verifyAccessToken(extractBearerToken(authorization));
    return this.traceShift('POST /shifts/close', request, async () => {
      const write = normalizeShiftClose(request);
      const existing = await this.posRepository.getShiftView(write.shiftId);
      if (!existing) throw new NotFoundException(`Shift '${write.shiftId}' not found`);
      this.assertShiftTokenScope(actor, existing.store_id, existing.merchant_id);
      const shift = await this.posRepository.updateShift(write.shiftId, write, async () => {
        if (!write.fields.includes('closing_balance')) return;
        const preview = await this.shiftReport.previewClose(write.shiftId, Number(write.master.closing_balance));
        const submittedTube = write.meta.find((row) => row.meta_name === 'tube_total_amount');
        const tubeTotalAmount = submittedTube ? Number(submittedTube.meta_value) : preview.tubeTotalAmount;
        const submittedSafe = write.meta.find((row) => row.meta_name === 'opening_safe_cash');
        const safeCash = submittedSafe ? Number(submittedSafe.meta_value) : existing.opening_safe_cash;
        const declared = write.master.declared_cash;
        write.master.over_short = shiftCloseVariance(
          Number(write.master.closing_balance), existing.expected_cash_in_drawer, safeCash, tubeTotalAmount,
        );
        write.master.discrepancy = declared == null
          ? write.master.over_short
          : shiftCloseVariance(Number(declared), existing.expected_cash_in_drawer, safeCash, tubeTotalAmount);
        for (const field of ['over_short', 'discrepancy']) {
          if (!write.fields.includes(field)) write.fields.push(field);
        }
        shiftDebug('normalized', { action: 'POST /shifts/close', save: summarizeShiftWrite(write), database_updated: true });
      }, () => actor);
      if (!shift) throw new NotFoundException(`Shift '${write.shiftId}' not found`);
      return {
        success: true,
        message: 'Shift closed successfully! Z-Report generated for thermal printing.',
        shift_id: shift.id,
        shift: this.shiftWriteResponse(shift),
        reportType: 'Z_REPORT',
      };
    });
  }

  @Get('shifts/get-shift-by-id')
  async getShiftById(
    @Query('shiftId') shiftId?: string,
    @Query('shift_id') shift_id?: string,
    @Query('employeeId') employeeId?: string,
    @Query('employee_id') employee_id?: string,
    @Headers('authorization') authorization?: string,
  ) {
    const actor = verifyAccessToken(extractBearerToken(authorization));
    const query = { shiftId, shift_id, employeeId, employee_id };
    const id = shiftId || shift_id;
    const existing = id ? await this.posRepository.getShiftView(id) : null;
    if (!existing) throw new NotFoundException(`Shift '${id || ''}' not found`);
    this.assertShiftTokenScope(actor, existing.store_id, existing.merchant_id);
    return this.traceShift('GET /shifts/get-shift-by-id', query, () => this.shiftReport.getShiftById(shiftId || shift_id, employeeId || employee_id));
  }

  @Get('shifts/get-shift-by-store/:storeId/:shiftId')
  async getShiftByStoreAndId(
    @Param('storeId') storeId: string,
    @Param('shiftId') shiftId: string,
    @Headers('authorization') authorization?: string,
  ) {
    const actor = verifyAccessToken(extractBearerToken(authorization));
    const shift = await this.posRepository.getShiftView(shiftId, storeId);
    if (!shift) throw new NotFoundException(`Shift '${shiftId}' not found for store '${storeId}'`);
    this.assertShiftReportTokenAccess(actor, shift.store_id, shift.merchant_id);
    const [createdByName, updatedByName, closedByName] = await Promise.all([
      this.shiftReport.getEmployeeName(shift.created_by),
      this.shiftReport.getEmployeeName(shift.updated_by),
      this.shiftReport.getEmployeeName(shift.closed_by),
    ]);
    return this.traceShift(
      'GET /shifts/get-shift-by-store/:storeId/:shiftId',
      { storeId, shiftId },
      async () => ({
        ...(await this.shiftReport.getShiftById(shiftId)),
        created_by: shift.created_by,
        updated_by: shift.updated_by,
        closed_by: shift.closed_by,
        created_by_name: createdByName,
        updated_by_name: updatedByName,
        closed_by_name: closedByName,
        shift_emp: shift.shift_emp ?? [],
        shift_absent_emp: shift.shift_absent_emp ?? [],
      }),
    );
  }

  @Get('shifts/current-shift')
  getCurrentShift(
    @Query('store_id') storeId: string | undefined,
    @Headers('authorization') authorization?: string,
  ) {
    const actor = verifyAccessToken(extractBearerToken(authorization));
    if (!actor.merchantId || !actor.storeId || (storeId && storeId !== actor.storeId)) {
      throw new ForbiddenException('A POS token for the requested store is required');
    }
    return this.shiftReport.getCurrentShift(actor.merchantId, actor.storeId);
  }

  @Get('shifts/active')
  async getActiveShift(@Query() query: { storeId?: string; store_id?: string }) {
    return this.traceShift('GET /shifts/active', query, async () => {
      const { storeId } = normalizeShiftRequest(query);
      const shifts = await this.posRepository.getActiveShifts(storeId || 'STR-5001');
      return {
        success: true,
        storeId: storeId || 'STR-5001',
        count: shifts.length,
        shifts,
      };
    });
  }

  @Get('shifts/employee/:employeeId')
  async getShiftsByEmployee(
    @Param('employeeId') employeeId: string,
    @Query() query: { storeId?: string; store_id?: string },
  ) {
    return this.traceShift('GET /shifts/employee/:employeeId', { employeeId, ...query }, async () => {
      const id = employeeId.trim();
      if (!UUID_PATTERN.test(id)) {
        throw new BadRequestException('employeeId must be a valid UUID');
      }
      const { storeId } = normalizeShiftRequest(query);
      const shifts = await this.posRepository.getShiftsByEmployee(id, storeId?.trim() || undefined);
      return { success: true, employeeId: id, count: shifts.length, shifts };
    });
  }

  @Get(['stores/:store_id/shifts', 'shifts/get-all-shifts'])
  async getShiftsByStore(
    @Param('store_id') store_id?: string,
    @Query('storeId') queryStoreId?: string,
    @Query('store_id') queryStoreIdSnake?: string,
    @Headers('x-store-id') headerStoreId?: string,
  ) {
    return this.traceShift('GET /shifts/get-all-shifts', { store_id, queryStoreId, queryStoreIdSnake, headerStoreId }, async () => {
      const ids = [store_id, queryStoreId, queryStoreIdSnake, headerStoreId]
        .filter((id): id is string => Boolean(id?.trim()))
        .map((id) => id.trim());
      if (new Set(ids).size > 1) throw new BadRequestException('Conflicting store IDs');
      const storeId = ids[0] || '';
      if (!storeId) throw new BadRequestException('store_id is required');
      const shifts = (await this.posRepository.getShiftsByStore(storeId)).map(withStoreShiftFields);
      return { success: true, store_id: storeId, merchant_id: shifts[0]?.merchant_id ?? null, count: shifts.length, shifts };
    });
  }

  @Get(['stores/:store_id/shifts/by-date', 'shifts/shifts-by-date'])
  getShiftsByDate(@Query('date') date?: string, @Param('store_id') storeId?: string, @Query('store_id') queryStoreId?: string, @Headers('x-store-id') headerStoreId?: string) {
    const ids = [storeId, queryStoreId, headerStoreId].filter((id): id is string => Boolean(id?.trim())).map(id => id.trim());
    if (new Set(ids).size > 1) throw new BadRequestException('Conflicting store IDs');
    return this.shiftReport.getShiftsByDate(ids[0], date);
  }

  @Get(['stores/:store_id/shifts/daily-summary', 'shifts/get-daily-shift-summary'])
  getDailyShiftSummary(@Param('store_id') storeId?: string, @Query('store_id') queryStoreId?: string, @Headers('x-store-id') headerStoreId?: string) {
    const ids = [storeId, queryStoreId, headerStoreId].filter((id): id is string => Boolean(id?.trim())).map(id => id.trim());
    if (new Set(ids).size > 1) throw new BadRequestException('Conflicting store IDs');
    return this.shiftReport.getDailyShiftSummary(ids[0]);
  }

  @Get('stores/:store_id/shifts/:shift_id')
  async getShift(
    @Param('store_id') store_id: string,
    @Param('shift_id') shift_id: string,
  ) {
    return this.traceShift('GET /stores/:store_id/shifts/:shift_id', { store_id, shift_id }, async () => {
      const shift = await this.posRepository.getShiftWithSafeTransactions(shift_id, store_id);
      if (!shift) throw new NotFoundException('POS shift not found');
      return { success: true, shift: withStoreShiftFields(shift) };
    });
  }

  private shiftWriteResponse(shift: ShiftView) {
    const tube = shift.meta.find((row) => row.meta_name === 'tube_total_amount' && row.status === 'ACTIVE');
    const response: Partial<ShiftView> & { tube_total_amount: number } = {
      ...shift,
      tube_total_amount: Number(tube?.meta_value ?? 0) || 0,
    };
    if (shift.shift_emp == null) return response;
    delete response.opening_balance;
    delete response.expected_cash_in_drawer;
    return response;
  }

  private async traceShift<T>(action: string, request: unknown, work: () => Promise<T>): Promise<T> {
    const started = Date.now();
    shiftDebug('request', { action, ignored_keys: describeUnmappedShiftKeys(request), payload: request });
    try {
      const result = await work();
      shiftDebug('response', { action, ms: Date.now() - started, payload: result });
      return result;
    } catch (error) {
      shiftDebug('error', { action, ms: Date.now() - started, ...shiftErrorDetails(error) });
      throw error;
    }
  }

  private assertShiftTokenScope(
    actor: { storeId?: string; merchantId?: string },
    storeId?: string,
    merchantId?: string,
  ): void {
    const tokenStoreId = String(actor.storeId || '').trim();
    const tokenMerchantId = String(actor.merchantId || '').trim();
    if (!tokenStoreId || !tokenMerchantId) {
      throw new UnauthorizedException('Bearer token must include merchantId and storeId claims');
    }
    if (!storeId || tokenStoreId.toLowerCase() !== String(storeId).trim().toLowerCase()) {
      throw new ForbiddenException('Bearer token is not authorized for the requested store');
    }
    if (!merchantId || tokenMerchantId.toLowerCase() !== String(merchantId).trim().toLowerCase()) {
      throw new ForbiddenException('Bearer token is not authorized for the requested merchant and store');
    }
  }

  private assertShiftReportTokenAccess(
    actor: { storeId?: string; merchantId?: string; role?: string; roleCode?: string; roleName?: string },
    storeId: string,
    merchantId: string,
  ): void {
    const role = String(actor.role || actor.roleName || actor.roleCode || '').trim().toUpperCase();
    if (['OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(role)) return;

    const tokenStoreId = String(actor.storeId || '').trim();
    const tokenMerchantId = String(actor.merchantId || '').trim();
    if (!tokenStoreId && !tokenMerchantId) {
      throw new UnauthorizedException('Bearer token must include merchantId or storeId scope');
    }
    if (tokenStoreId && tokenStoreId.toLowerCase() !== storeId.trim().toLowerCase()) {
      throw new ForbiddenException('Bearer token is not authorized for the requested store');
    }
    if (tokenMerchantId && tokenMerchantId.toLowerCase() !== merchantId.trim().toLowerCase()) {
      throw new ForbiddenException('Bearer token is not authorized for the requested merchant and store');
    }
  }
}
